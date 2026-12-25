//! Profile enrichment against the store's refresh queue. One loop on its own
//! thread; it never touches the store, and hands every lease and result to
//! the owner as a submission.
//!
//! One step:
//!
//! 1. Lease up to 25 due entries. Nothing here fills the queue: the store
//!    files an actor when its handle changes, when it is new, and when it
//!    does something or is followed and its profile is stale
//!    (`change.refresh_interval`, or `change.uncounted_interval` for one last
//!    answered with no followers). So the work follows what the network
//!    does, and an account nobody touches costs nothing.
//! 2. Ask the appview's `getProfiles` for the leased DIDs.
//! 3. A profile that came back becomes an `enrichment` from Bluesky, with
//!    the response's labels as the labeler's answer. It is the whole
//!    profile: a display name, description, avatar or banner it lacks is
//!    cleared. Zero counts are not written.
//! 4. A DID that did not come back is handled as `refreshModeration` in
//!    `src/cron.ts` handles it. With a PDS on record and no `hide` override,
//!    the appview's `getProfile` is asked why; `AccountTakedown`, or a `show`
//!    override without asking, sends the DID to Blacksky's appview and then
//!    to the profile record on its PDS (`app.bsky.actor.profile`, then
//!    `sh.tangled.actor.profile`). Either becomes an `enrichment` from that
//!    source, which adds the fields it carries and clears none, except that
//!    a readable Bluesky record clears a display name or avatar it lacks.
//!    Anything else (deactivated,
//!    suspended, never indexed) changes nothing and is stamped as checked.
//!    Nothing is deleted here: account removal arrives on the relay.
//!
//!    Whether Blacksky serves an account hosted off Bluesky decides if a
//!    Bluesky takedown hides it (`store/moderation.zig`). So for those that
//!    did not come back the labeler is asked first, all in one request, and
//!    its answer is stored: the label stream only reaches accounts the store
//!    already held. One it has taken down goes straight to Blacksky. When
//!    either cannot answer, the account keeps what is stored and is asked
//!    about again in `unanswered_seconds`. The host that did not answer is
//!    left alone for a while and the loop goes on.
//! 5. The results are one submission. A request that taught nothing (429,
//!    5xx, no connection, a body without `profiles`) reschedules its entries
//!    and backs the whole loop off.
//!
//! No source's handle is ever written. The cron copied the appview's handle
//! over the stored one, and the appview is often wrong about handles: it
//! answers `handle.invalid` for handles that resolve, and an old handle
//! after a PLC handle change. Here a handle from Bluesky or Blacksky that
//! differs from the stored one sends the actor back through this role's own
//! identity resolution, which alone writes handles. `Options.handle_check`
//! bounds that: an actor resolved in the last day is left alone, and nothing
//! is queued while a hundred identity entries are due. A PDS record carries
//! no handle.
//!
//! Three more things differ from the cron on purpose. Only a profile from
//! Bluesky replaces the stored labels. A PDS record carries none, and
//! Blacksky's answer leaves out Bluesky's; the cron wrote an empty list and
//! so unhid a taken-down account. A failed takedown probe retries
//! the DID; the cron read it as "not taken down". And a 400 for a batch is
//! split until the DID the appview refuses is alone, so one bad DID cannot
//! hold twenty-four others back.
//!
//! Pacing is one clock for every request this loop makes: no two closer
//! than `1 / requests_per_second`, each gap stretched by up to `jitter`.
//! Failures double a pause from `backoff_seconds` to `backoff_max_seconds`
//! and honour `Retry-After`. The arithmetic is in `config.zig`.

const std = @import("std");
const zat = @import("zat");
const plc_tail = @import("../plc_tail.zig");
const store_mod = @import("../store/root.zig");
const authority = @import("authority_score.zig");
const owner_mod = @import("owner.zig");
const profile = @import("profile.zig");
const Allocator = std.mem.Allocator;
const Change = store_mod.Change;
const Owner = owner_mod.Owner;
const Submission = owner_mod.Submission;
const RefreshJob = store_mod.change.RefreshJob;
const Value = std.json.Value;

const log = std.log.scoped(.enrich);

pub const get_profiles_max = 25;
/// Labels the labeler gives at once, and how many such pages are read for one
/// batch. An account rarely holds more than a handful.
pub const labels_page = 250;
const labels_pages_max = 8;
pub const Options = struct {
    appview_url: []const u8 = "https://public.api.bsky.app",
    blacksky_url: []const u8 = "https://api.blacksky.community",
    labeler_url: []const u8 = "https://mod.bsky.app",
    /// The ceiling on requests from this process, to any host.
    requests_per_second: f64 = 0.5,
    /// Each gap between requests is stretched by up to this fraction.
    jitter: f64 = 0.2,
    lease_seconds: u64 = 300,
    backoff_seconds: u64 = 30,
    backoff_max_seconds: u64 = 900,
    /// How long an account waits when the labeler or Blacksky could not be
    /// asked about it.
    unanswered_seconds: u64 = 3600,
    /// How long the loop waits when nothing is due.
    idle_seconds: u64 = 5,
    /// When a reported handle that differs from the stored one sends its
    /// actor to identity resolution.
    handle_check: store_mod.change.HandleCheck = .{},
};

pub const Response = struct {
    /// 0 when no response arrived.
    status: u16 = 0,
    body: []const u8 = "",
    retry_after_seconds: ?u64 = null,
};

pub const Transport = struct {
    context: *anyopaque,
    get: *const fn (context: *anyopaque, arena: Allocator, url: []const u8) Response,
};

/// Wall time in milliseconds, and a sleep. Tests supply a clock they move.
pub const Timer = struct {
    context: *anyopaque,
    now_ms: *const fn (context: *anyopaque) i64,
    /// False when the sleep was cut short because the process is stopping.
    sleep_ms: *const fn (context: *anyopaque, ms: u64) bool,
};

pub const Stats = struct {
    leased: std.atomic.Value(u64) = .init(0),
    /// Entries settled with a profile, by where it came from.
    enriched: std.atomic.Value(u64) = .init(0),
    from_blacksky: std.atomic.Value(u64) = .init(0),
    from_pds: std.atomic.Value(u64) = .init(0),
    /// Entries settled with no profile anywhere.
    not_found: std.atomic.Value(u64) = .init(0),
    /// Entries whose stored content the result changed.
    changed: std.atomic.Value(u64) = .init(0),
    /// Reported handles that differed from the stored one: the actor was
    /// queued for identity resolution,
    handle_queued: std.atomic.Value(u64) = .init(0),
    /// or already had a queue entry,
    handle_pending: std.atomic.Value(u64) = .init(0),
    /// or was resolved within `handle_check.settle_seconds`,
    handle_settled: std.atomic.Value(u64) = .init(0),
    /// or was passed over because `handle_check.backlog_limit` were due.
    handle_deferred: std.atomic.Value(u64) = .init(0),
    /// Entries rescheduled because the labeler or Blacksky did not answer.
    unanswered: std.atomic.Value(u64) = .init(0),
    /// Accounts the labeler was asked about and answered for.
    labels_asked: std.atomic.Value(u64) = .init(0),
    /// Entries rescheduled because a request taught nothing.
    retried: std.atomic.Value(u64) = .init(0),
    requests: std.atomic.Value(u64) = .init(0),
    /// Requests that got no usable answer, 429s included.
    failed: std.atomic.Value(u64) = .init(0),
    rate_limited: std.atomic.Value(u64) = .init(0),
    /// Batches split after a 400.
    split: std.atomic.Value(u64) = .init(0),
    commit_failed: std.atomic.Value(u64) = .init(0),
    /// Unix seconds.
    last_success_at: std.atomic.Value(u64) = .init(0),
    last_request_at: std.atomic.Value(u64) = .init(0),
    backoff_until: std.atomic.Value(u64) = .init(0),
    consecutive_failures: std.atomic.Value(u64) = .init(0),
    /// The last lease came back full: more is due than one step takes.
    backed_up: std.atomic.Value(bool) = .init(false),
};

const hex = "0123456789ABCDEF";

/// `encodeURIComponent`.
fn encoded(arena: Allocator, text: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    for (text) |c| {
        if (std.ascii.isAlphanumeric(c) or std.mem.findScalar(u8, "-_.!~*'()", c) != null) {
            try out.append(arena, c);
        } else try out.appendSlice(arena, &.{ '%', hex[c >> 4], hex[c & 15] });
    }
    return out.items;
}

/// `pdsOrigin` in `src/utils.ts`: the https origin of an actor-controlled
/// PDS value, or null when it carries credentials, a path, a query, a
/// fragment or a single-label host.
pub fn pdsOrigin(arena: Allocator, pds: []const u8) !?[]const u8 {
    const uri = std.Uri.parse(pds) catch return null;
    if (!std.ascii.eqlIgnoreCase(uri.scheme, "https")) return null;
    if (uri.user != null or uri.password != null or uri.query != null or uri.fragment != null) return null;
    const path = try uri.path.toRawMaybeAlloc(arena);
    if (path.len != 0 and !std.mem.eql(u8, path, "/")) return null;
    const host = try (uri.host orelse return null).toRawMaybeAlloc(arena);
    if (std.mem.findScalar(u8, host, '.') == null) return null;
    const lower = try std.ascii.allocLowerString(arena, host);
    if (uri.port) |port| if (port != 443) return try arena.print("https://{s}:{d}", .{ lower, port });
    return try arena.print("https://{s}", .{lower});
}

fn member(value: Value, name: []const u8) ?Value {
    return switch (value) {
        .object => |object| object.get(name),
        else => null,
    };
}

fn string(value: ?Value) []const u8 {
    return switch (value orelse return "") {
        .string => |s| s,
        else => "",
    };
}

fn parsed(arena: Allocator, body: []const u8) ?Value {
    return std.json.parseFromSliceLeaky(Value, arena, body, .{}) catch null;
}

const Found = struct {
    fields: profile.Fields,
    source: store_mod.record.ProfileSource,
    /// The source's display name and avatar are the account's own, so an
    /// empty one clears the stored value.
    names: bool = false,
    /// The same for its description and banner.
    about: bool = false,
};

/// A host this loop can do without for a while. After a request it did not
/// answer it is left alone, twice as long each time, or for as long as it asks.
const Host = struct {
    blocked_until_ms: i64 = 0,
    failures: u32 = 0,
};

const Verdict = union(enum) {
    found: Found,
    /// No profile anywhere: settle the entry as checked.
    absent,
    /// The appview could not be asked: leave the entry for a later attempt.
    unknown,
    /// The labeler or Blacksky could not be asked: the same, later still.
    unanswered,
};

const Served = union(enum) {
    profile: Value,
    no,
    unanswered,
};

pub const Step = enum { idle, worked };

pub const Enricher = struct {
    gpa: Allocator,
    owner: *Owner,
    transport: Transport,
    timer: Timer,
    options: Options = .{},
    stats: Stats = .{},
    prng: std.Random.DefaultPrng = .init(0x7e11_0c1a),
    stopping: std.atomic.Value(bool) = .init(false),
    next_request_ms: i64 = 0,
    blocked_until_ms: i64 = 0,
    failures: u32 = 0,
    blacksky_host: Host = .{},
    labeler_host: Host = .{},

    fn now(self: *Enricher) i64 {
        return self.timer.now_ms(self.timer.context);
    }

    fn stretch(self: *Enricher, ms: f64) i64 {
        return @intFromFloat(@ceil(ms * (1 + self.options.jitter * self.prng.random().float(f64))));
    }

    /// One request, no sooner than the pace and any pause allow.
    fn request(self: *Enricher, arena: Allocator, url: []const u8) Response {
        const due = @max(self.next_request_ms, self.blocked_until_ms);
        const at = self.now();
        if (at < due and !self.timer.sleep_ms(self.timer.context, @intCast(due - at))) return .{};
        const started = self.now();
        self.next_request_ms = started + self.stretch(1000 / self.options.requests_per_second);
        _ = self.stats.requests.fetchAdd(1, .monotonic);
        self.stats.last_request_at.store(@intCast(@divFloor(started, 1000)), .monotonic);
        return self.transport.get(self.transport.context, arena, url);
    }

    fn taughtNothing(status: u16) bool {
        return status == 0 or status == 429 or status >= 500;
    }

    fn pauseSeconds(self: *const Enricher, failures: u32, response: Response) u64 {
        const doubled = std.math.shl(u64, self.options.backoff_seconds, failures - 1);
        const seconds = @min(self.options.backoff_max_seconds, @max(self.options.backoff_seconds, doubled));
        return if (response.retry_after_seconds) |asked| @min(self.options.backoff_max_seconds, @max(seconds, asked)) else seconds;
    }

    /// `host` did not answer. The loop goes on without it.
    fn unanswered(self: *Enricher, host: *Host, name: []const u8, response: Response) void {
        _ = self.stats.failed.fetchAdd(1, .monotonic);
        if (response.status == 429) _ = self.stats.rate_limited.fetchAdd(1, .monotonic);
        host.failures +|= 1;
        const seconds = self.pauseSeconds(host.failures, response);
        host.blocked_until_ms = self.now() + self.stretch(@floatFromInt(seconds * 1000));
        log.warn("{s} did not answer (HTTP {d}), leaving it alone for {d} s (failure {d})", .{ name, response.status, seconds, host.failures });
    }

    fn failed(self: *Enricher, response: Response) void {
        _ = self.stats.failed.fetchAdd(1, .monotonic);
        if (response.status == 429) _ = self.stats.rate_limited.fetchAdd(1, .monotonic);
        self.failures +|= 1;
        const seconds = self.pauseSeconds(self.failures, response);
        self.blocked_until_ms = self.now() + self.stretch(@floatFromInt(seconds * 1000));
        self.stats.backoff_until.store(@intCast(@divFloor(self.blocked_until_ms, 1000)), .monotonic);
        self.stats.consecutive_failures.store(self.failures, .monotonic);
        log.warn("appview request failed (HTTP {d}), pausing {d} s (failure {d})", .{ response.status, seconds, self.failures });
    }

    fn succeeded(self: *Enricher) void {
        self.failures = 0;
        self.stats.consecutive_failures.store(0, .monotonic);
        self.stats.last_success_at.store(@intCast(@divFloor(self.now(), 1000)), .monotonic);
    }

    /// The appview's profiles for `dids`, into `out`. False when a request
    /// taught nothing, so nothing may be concluded about a DID not in `out`.
    fn profiles(self: *Enricher, arena: Allocator, dids: []const []const u8, out: *std.StringHashMapUnmanaged(Value)) !bool {
        var url: std.ArrayList(u8) = .empty;
        try url.print(arena, "{s}/xrpc/app.bsky.actor.getProfiles?", .{self.options.appview_url});
        for (dids, 0..) |did, index| try url.print(arena, "{s}actors={s}", .{ if (index == 0) "" else "&", try encoded(arena, did) });
        const response = self.request(arena, url.items);
        if (taughtNothing(response.status)) {
            self.failed(response);
            return false;
        }
        if (response.status != 200) {
            self.succeeded();
            if (dids.len == 1) return true;
            _ = self.stats.split.fetchAdd(1, .monotonic);
            const half = dids.len / 2;
            return try self.profiles(arena, dids[0..half], out) and try self.profiles(arena, dids[half..], out);
        }
        const list = switch (member(parsed(arena, response.body) orelse .null, "profiles") orelse .null) {
            .array => |array| array.items,
            else => {
                self.failed(.{ .status = 0 });
                return false;
            },
        };
        self.succeeded();
        for (list) |one| {
            const did = string(member(one, "did"));
            if (did.len > 0) try out.put(arena, did, one);
        }
        return true;
    }

    /// Only an answer that names an error means Blacksky does not serve the
    /// account. An outage or a proxy's refusal says nothing about it.
    fn blacksky(self: *Enricher, arena: Allocator, did: []const u8) !Served {
        if (self.now() < self.blacksky_host.blocked_until_ms) return .unanswered;
        const url = try arena.print("{s}/xrpc/app.bsky.actor.getProfile?actor={s}", .{ self.options.blacksky_url, try encoded(arena, did) });
        const response = self.request(arena, url);
        const body = parsed(arena, response.body) orelse .null;
        const about = string(member(body, "did"));
        const refused = (response.status == 400 or response.status == 404) and string(member(body, "error")).len > 0;
        if (!refused and (response.status != 200 or about.len == 0)) {
            self.unanswered(&self.blacksky_host, "Blacksky", response);
            return .unanswered;
        }
        self.blacksky_host = .{};
        return if (!refused and std.mem.eql(u8, about, did)) .{ .profile = body } else .no;
    }

    /// The labeler's current labels on `dids`, accounts and profile records,
    /// or null when it did not give all of them.
    fn labeled(self: *Enricher, arena: Allocator, dids: []const []const u8) !?[]const store_mod.record.Label {
        if (self.now() < self.labeler_host.blocked_until_ms) return null;
        var query: std.ArrayList(u8) = .empty;
        try query.print(arena, "{s}/xrpc/com.atproto.label.queryLabels?limit={d}", .{ self.options.labeler_url, labels_page });
        for (dids) |did| {
            for ([_]store_mod.keys.Subject{ .account, .profile }) |subject| {
                try query.print(arena, "&uriPatterns={s}", .{try encoded(arena, try store_mod.change.subjectUri(arena, did, subject))});
            }
        }
        var out: std.ArrayList(store_mod.record.Label) = .empty;
        var url: []const u8 = query.items;
        for (0..labels_pages_max) |_| {
            const response = self.request(arena, url);
            const body = parsed(arena, response.body) orelse .null;
            const list = member(body, "labels") orelse .null;
            if (response.status != 200 or list != .array) {
                self.unanswered(&self.labeler_host, "the labeler", response);
                return null;
            }
            self.labeler_host = .{};
            try out.appendSlice(arena, try profile.labels(arena, body));
            const cursor = string(member(body, "cursor"));
            if (list.array.items.len < labels_page or cursor.len == 0) {
                _ = self.stats.labels_asked.fetchAdd(dids.len, .monotonic);
                return out.items;
            }
            url = try arena.print("{s}&cursor={s}", .{ query.items, try encoded(arena, cursor) });
        }
        return null;
    }

    /// `fetchProfileFromPds`: the object the Worker builds from a profile
    /// record, the Bluesky collection first. `whole` when it is the Bluesky
    /// record and both fields it gives were readable, so an empty display
    /// name or avatar is the account's own.
    fn record(self: *Enricher, arena: Allocator, did: []const u8, pds: []const u8) !?struct { profile: Value, whole: bool } {
        const origin = try pdsOrigin(arena, pds) orelse return null;
        for ([_][]const u8{ "app.bsky.actor.profile", "sh.tangled.actor.profile" }, 0..) |collection, index| {
            const url = try arena.print("{s}/xrpc/com.atproto.repo.getRecord?repo={s}&collection={s}&rkey=self", .{ origin, try encoded(arena, did), collection });
            const response = self.request(arena, url);
            if (response.status != 200) continue;
            const value = member(parsed(arena, response.body) orelse continue, "value") orelse continue;
            if (value != .object) continue;
            var object: std.json.ObjectMap = .empty;
            try object.put(arena, "did", .{ .string = did });
            try object.put(arena, "handle", .{ .string = "" });
            const avatar = string(member(member(member(value, "avatar") orelse .null, "ref") orelse .null, "$link"));
            try object.put(arena, "displayName", .{ .string = string(member(value, "displayName")) });
            try object.put(arena, "avatar", .{ .string = avatar });
            try object.put(arena, "createdAt", .{ .string = string(member(value, "createdAt")) });
            const name_read = switch (member(value, "displayName") orelse .null) {
                .null, .string => true,
                else => false,
            };
            const avatar_read = avatar.len > 0 or (member(value, "avatar") orelse .null) == .null;
            return .{ .profile = .{ .object = object }, .whole = index == 0 and name_read and avatar_read };
        }
        return null;
    }

    /// Whether the labeler decides anything about a DID `getProfiles` left out.
    fn asksLabeler(job: RefreshJob) bool {
        return job.override != .hide and store_mod.moderation.offBluesky(job.pds);
    }

    /// What to do about a DID `getProfiles` left out. `taken_down` when the
    /// labeler just said why.
    fn fallback(self: *Enricher, arena: Allocator, job: RefreshJob, now_ms: i64, taken_down: bool) !Verdict {
        if (job.pds.len == 0 or job.override == .hide) return .absent;
        if (job.override != .show and !taken_down) {
            const url = try arena.print("{s}/xrpc/app.bsky.actor.getProfile?actor={s}", .{ self.options.appview_url, try encoded(arena, job.did) });
            const response = self.request(arena, url);
            if (taughtNothing(response.status)) {
                self.failed(response);
                return .unknown;
            }
            self.succeeded();
            if (response.status == 200) return .absent;
            const reason = string(member(parsed(arena, response.body) orelse .null, "error"));
            if (!std.mem.eql(u8, reason, "AccountTakedown")) return .absent;
        }
        switch (try self.blacksky(arena, job.did)) {
            .profile => |found| return .{ .found = .{ .fields = try profile.extract(arena, found, now_ms), .source = .blacksky } },
            .no => {},
            .unanswered => return .unanswered,
        }
        if (try self.record(arena, job.did, job.pds)) |found| return .{ .found = .{ .fields = try profile.extract(arena, found.profile, now_ms), .source = .pds, .names = found.whole } };
        return .absent;
    }

    fn enrichment(self: *const Enricher, job: RefreshJob, found: Found) Change {
        const f = found.fields;
        const handle = if (f.handle.len <= store_mod.keys.max_handle and std.mem.findScalar(u8, f.handle, 0) == null) f.handle else "";
        return .{ .enrichment = .{
            .did = job.did,
            .source = found.source,
            .handle = handle,
            .handle_check = self.options.handle_check,
            .display_name = said(found.names, f.display_name),
            .avatar = said(found.names, f.avatar),
            .description = said(found.about, f.description),
            .banner = said(found.about, f.banner),
            .created_at = f.created_at,
            .associated = f.associated,
            .followers_count = f.followers_count,
            .follows_count = f.follows_count,
            .posts_count = f.posts_count,
            .quality_score = authority.stored(f.quality_score),
            .labels = if (found.source == .bsky) f.labels else null,
            .lease = job.lease,
        } };
    }

    /// The labels in `all` that are on `did` itself or its profile record.
    fn labelsOf(arena: Allocator, all: []const store_mod.record.Label, did: []const u8) ![]const store_mod.record.Label {
        var out: std.ArrayList(store_mod.record.Label) = .empty;
        for (all) |label| if (store_mod.change.subjectOf(did, label.uri) != null) try out.append(arena, label);
        return out.items;
    }

    fn said(whole: bool, field: []const u8) ?[]const u8 {
        return if (whole or field.len > 0) field else null;
    }

    /// Lease, fetch and report once.
    pub fn step(self: *Enricher) !Step {
        const leasing = try Submission.create(self.gpa);
        defer leasing.destroy();
        const arena = leasing.arena.allocator();
        leasing.changes = &.{.{ .refresh_lease = .{ .limit = get_profiles_max, .lease_seconds = self.options.lease_seconds } }};
        try self.owner.call(leasing);
        const jobs = leasing.refresh_jobs;
        self.stats.backed_up.store(jobs.len == get_profiles_max, .monotonic);
        if (jobs.len == 0) return .idle;
        _ = self.stats.leased.fetchAdd(jobs.len, .monotonic);

        const dids = try arena.alloc([]const u8, jobs.len);
        for (dids, jobs) |*did, job| did.* = job.did;
        var returned: std.StringHashMapUnmanaged(Value) = .empty;
        const answered = try self.profiles(arena, dids, &returned);
        const now_ms = self.now();

        const report = try Submission.create(self.gpa);
        defer report.destroy();
        const out = report.arena.allocator();
        var changes: std.ArrayList(Change) = try .initCapacity(out, 2 * jobs.len);

        var asked: std.ArrayList([]const u8) = .empty;
        if (answered) for (jobs) |job| {
            if (!returned.contains(job.did) and asksLabeler(job)) try asked.append(arena, job.did);
        };
        const labels = if (asked.items.len > 0) try self.labeled(arena, asked.items) else null;

        var tally: struct { enriched: u64 = 0, blacksky: u64 = 0, pds: u64 = 0, absent: u64 = 0, retried: u64 = 0, unanswered: u64 = 0 } = .{};
        for (jobs) |job| {
            var taken_down = false;
            var own: ?[]const store_mod.record.Label = null;
            const wants_labels = answered and !returned.contains(job.did) and asksLabeler(job);
            if (wants_labels) if (labels) |all| {
                own = try labelsOf(out, all, job.did);
                for (own.?) |label| taken_down = taken_down or (!label.negated and std.mem.eql(u8, label.uri, job.did) and store_mod.moderation.takesDown(label.value));
            };
            const verdict: Verdict = if (returned.get(job.did)) |found|
                .{ .found = .{ .fields = try profile.extract(arena, found, now_ms), .source = .bsky, .names = true, .about = true } }
            else if (!answered)
                .unknown
            else if (wants_labels and labels == null)
                .unanswered
            else
                try self.fallback(arena, job, now_ms, taken_down);
            // a takedown is not taken in before Blacksky has answered for it
            if (verdict != .unanswered) if (own) |list| changes.appendAssumeCapacity(.{ .labels_reconciled = .{ .did = job.did, .labels = list } });
            changes.appendAssumeCapacity(switch (verdict) {
                .found => |found| blk: {
                    switch (found.source) {
                        .blacksky => tally.blacksky += 1,
                        .pds => tally.pds += 1,
                        else => tally.enriched += 1,
                    }
                    break :blk self.enrichment(job, found);
                },
                .absent => blk: {
                    tally.absent += 1;
                    break :blk .{ .refresh_complete = .{ .did = job.did, .lease = job.lease } };
                },
                .unknown => blk: {
                    tally.retried += 1;
                    const wait_ms = @max(self.blocked_until_ms - now_ms, @as(i64, @intCast(self.options.backoff_seconds * 1000)));
                    break :blk .{ .refresh_retry = .{ .did = job.did, .lease = job.lease, .due = @intCast(@divFloor(now_ms + wait_ms, 1000) + 1) } };
                },
                .unanswered => blk: {
                    tally.unanswered += 1;
                    break :blk .{ .refresh_retry = .{ .did = job.did, .lease = job.lease, .due = @as(u64, @intCast(@divFloor(now_ms, 1000))) + self.options.unanswered_seconds } };
                },
            });
        }
        report.changes = changes.items;
        self.owner.call(report) catch |err| {
            _ = self.stats.commit_failed.fetchAdd(1, .monotonic);
            return err;
        };
        _ = self.stats.enriched.fetchAdd(tally.enriched, .monotonic);
        _ = self.stats.from_blacksky.fetchAdd(tally.blacksky, .monotonic);
        _ = self.stats.from_pds.fetchAdd(tally.pds, .monotonic);
        _ = self.stats.not_found.fetchAdd(tally.absent, .monotonic);
        _ = self.stats.retried.fetchAdd(tally.retried, .monotonic);
        _ = self.stats.unanswered.fetchAdd(tally.unanswered, .monotonic);
        _ = self.stats.changed.fetchAdd(report.summary.changed, .monotonic);
        const handles = report.summary.handles;
        _ = self.stats.handle_queued.fetchAdd(handles.get(.queued), .monotonic);
        _ = self.stats.handle_pending.fetchAdd(handles.get(.pending), .monotonic);
        _ = self.stats.handle_settled.fetchAdd(handles.get(.settled), .monotonic);
        _ = self.stats.handle_deferred.fetchAdd(handles.get(.deferred), .monotonic);
        return .worked;
    }

    pub fn stop(self: *Enricher) void {
        self.stopping.store(true, .release);
    }

    pub fn run(self: *Enricher) void {
        log.info("enriching at up to {d} requests/s", .{self.options.requests_per_second});
        while (!self.stopping.load(.acquire)) {
            const outcome = self.step() catch |err| blk: {
                switch (err) {
                    error.OwnerStopped => return,
                    else => {},
                }
                log.warn("enrichment step failed: {s}", .{@errorName(err)});
                break :blk .idle;
            };
            if (outcome == .idle and !self.timer.sleep_ms(self.timer.context, self.options.idle_seconds * 1000)) return;
        }
    }
};

/// The transport the role runs with: one keep-alive client, every request
/// bounded in time and size.
pub const Http = struct {
    client: zat.HttpTransport,

    const deadline_ns = 15 * std.time.ns_per_s;
    const max_body = 4 << 20;

    pub fn init(io: std.Io, gpa: Allocator) Http {
        var client = zat.HttpTransport.init(io, gpa);
        client.keep_alive = true;
        client.user_agent = plc_tail.USER_AGENT;
        return .{ .client = client };
    }

    pub fn deinit(self: *Http) void {
        self.client.deinit();
    }

    pub fn transport(self: *Http) Transport {
        return .{ .context = self, .get = get };
    }

    fn get(context: *anyopaque, arena: Allocator, url: []const u8) Response {
        const self: *Http = @ptrCast(@alignCast(context));
        var result = self.client.fetch(.{ .url = url, .deadline_ns = deadline_ns, .max_response_size = max_body, .capture_headers = &.{"retry-after"} }) catch |err| {
            log.debug("request failed: {s}", .{@errorName(err)});
            return .{};
        };
        defer result.deinit(self.client.allocator);
        var response: Response = .{ .status = @backingInt(result.status), .body = arena.dupe(u8, result.body) catch return .{} };
        for (result.headers.entries) |header| response.retry_after_seconds = std.fmt.parseInt(u64, std.mem.trim(u8, header.value, " "), 10) catch null;
        return response;
    }
};

pub const WallTimer = struct {
    io: std.Io,

    pub fn timer(self: *WallTimer) Timer {
        return .{ .context = self, .now_ms = nowMs, .sleep_ms = sleepMs };
    }

    fn nowMs(context: *anyopaque) i64 {
        const self: *WallTimer = @ptrCast(@alignCast(context));
        return @intCast(@divFloor(std.Io.Timestamp.now(self.io, .real).nanoseconds, std.time.ns_per_ms));
    }

    fn sleepMs(context: *anyopaque, ms: u64) bool {
        const self: *WallTimer = @ptrCast(@alignCast(context));
        self.io.sleep(std.Io.Duration.fromMilliseconds(@intCast(ms)), .awake) catch return false;
        return true;
    }
};
