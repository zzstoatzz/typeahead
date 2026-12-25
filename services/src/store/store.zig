//! The writer handle: the only code that opens the zkv store for writing.
//!
//! Every change goes through a `Batch`. A batch stages each affected key,
//! and its commit appends one change-log entry per actor whose content it
//! altered, stores any cursor it carries, and lands as one zkv commit. So
//! the derived ranges always agree with the actor records, the change log
//! lists changed actors in commit order, and a cursor never moves apart
//! from the data it covers.
//!
//! All times are unix seconds passed in by the caller; the store reads no
//! clock for data. The stored `hidden` flag is as of the last write to its
//! actor: a label expiry takes effect when something next recomputes it.

const std = @import("std");
const change = @import("change.zig");
const engine = @import("engine.zig");
const keys = @import("keys.zig");
const maintain = @import("maintain.zig");
const moderation = @import("moderation.zig");
const read = @import("read.zig");
const record = @import("record.zig");
const scan = @import("scan.zig");
const time = @import("time.zig");
const Io = std.Io;
const Actor = record.Actor;
const Change = change.Change;
const Outcome = change.Outcome;

pub const format = 1;

pub const Options = struct {
    layout: engine.Layout = .{},
    /// The format actor records are written in; both are always read.
    actor_format: record.ActorFormat = .compact,
    maintenance: maintain.Policy = .steady,
    trace: ?maintain.Trace = null,
    /// The labeler whose labels are stored and can hide an actor.
    moderation_source: []const u8 = moderation.bsky_moderation,
    /// Whether a handle is hidden on sight. The Worker's rule is a set of
    /// Unicode regexes (src/moderation-regexes.json) that Zig cannot run, so
    /// the owner supplies the predicate; without one no handle is flagged.
    handle_flagged: ?*const fn (handle: []const u8) bool = null,
    /// Actors `Seen` remembers at most; 0 turns it off. An entry is 48
    /// bytes, and the slot heard from about 143,000 actors an hour on
    /// 2026-11-12.
    seen_limit: usize = 1 << 18,
    /// Actors `Sources` remembers at most; 0 turns it off. The default takes
    /// 3 MB when full. The PLC export reports an operation within a minute of the
    /// lookup its `#identity` caused, and a slot made 660 a minute on
    /// 2026-12-14.
    sources_limit: usize = 1 << 14,
};

pub const Error = error{
    /// A commit failed, so what landed is unknown. Close and reopen.
    StoreBroken,
    BatchOpen,
    UnsupportedStoreFormat,
    InconsistentStore,
    InvalidCursor,
};

/// The ranges keyed by time: the two queues and the tombstones.
pub const Timed = enum {
    identity,
    /// The refresh queue's front, where `Batch.requestRefresh` files actors
    /// no search can rank yet.
    refresh_front,
    refresh,
    tombstone,

    pub fn prefix(self: Timed) keys.Prefix {
        return switch (self) {
            .identity => .identity,
            .refresh_front, .refresh => .refresh,
            .tombstone => .tombstone,
        };
    }
};

/// An entry at the front of the refresh queue is due this long before it was
/// asked for, so the queue's own order puts it ahead of every other entry.
/// The front is the part of the range below `refresh_line`, which holds
/// while the clock reads less than 2,000,000,000 (2033). It has a floor of
/// its own: with one for both, each arrival at the front would send the next
/// lease over every dead key in between.
pub const refresh_head_start = 1_000_000_000;
pub const refresh_line = 1_000_000_000;

/// Per timed range, a time below which it holds no entry. An entry leaves a
/// queue by deletion, and the deleted key stays in the tables until a
/// compaction reaches it, so a scan from time 0 reads every key the queue
/// ever held: 20 MB a second on the owner's thread after ten hours of
/// leases, 2026-11-12. The writer is the only one that adds entries, so it
/// knows where the first one can be. Kept in memory: each is its range's start
/// after an open, which costs the first scan of the range the whole walk once.
pub const Floors = std.EnumArray(Timed, u64);

const range_starts: Floors = .init(.{ .identity = 0, .refresh_front = 0, .refresh = refresh_line, .tombstone = 0 });

/// See `Store.refreshDueSince`.
pub const RefreshBehind = struct {
    front: ?u64 = null,
    line: ?u64 = null,
};

/// Actors that entered and left the refresh queue since the store opened. A
/// lease or a new due time moves an entry without counting here, so the
/// difference is how far the queue grew or shrank, with no scan of it.
pub const RefreshFlow = struct {
    entered: u64 = 0,
    left: u64 = 0,
};

/// Known actors that a sighting cannot change yet, each with the last second
/// for which that holds.
///
/// `observe` on a known actor changes it only when its hourly activity
/// stamp is due, its profile is to be asked for (`Batch.settledUntil`) or
/// its `hidden` flag would come out different, and it had to read the record
/// to learn that none was: one point read for nearly every relay event.
/// `followed` changes it only for the second reason. `save` is the only
/// place an actor record is written, and it leaves an entry here for every
/// live actor and removes the entry of every other, so an entry says what
/// the record says. `quiet_until` is 0 when `hidden` depends on the time (a
/// label with an expiry). Everything is dropped when a batch aborts, because
/// its saves did not land, when the blocked domains change, because `hidden`
/// can then come out different, and when the map is full. In memory only:
/// empty after an open.
const Seen = struct {
    entries: std.AutoHashMapUnmanaged(Key, Entry) = .empty,

    const Entry = struct {
        /// Through this second `observe` changes nothing.
        quiet_until: u64 = 0,
        /// Through this second `followed` changes nothing.
        settled_until: u64 = 0,
    };

    /// A did:plc, which is every DID but a handful.
    const Key = [32]u8;

    fn key(did: []const u8) ?Key {
        return if (did.len == @sizeOf(Key)) did[0..@sizeOf(Key)].* else null;
    }

    fn get(self: *const Seen, did: []const u8) ?Entry {
        return self.entries.get(key(did) orelse return null);
    }

    fn clear(self: *Seen) void {
        self.entries.clearRetainingCapacity();
    }
};

/// The latest identity lease of each actor that has one unanswered, by ticket.
///
/// Two lookups of one actor overlap when a signal arrives during the first,
/// and the first may finish last with an older document. The queue entry
/// cannot tell: it is gone once the second has settled it, its generation
/// starts over with the next entry, and the times of two observations can be
/// equal. So a lease replaces the ticket of the one before it, and only the
/// answer that carries the actor's ticket is taken. An actor that stops being
/// live loses its ticket with its queue entry: what it is asked for when it
/// returns is a new question. In memory only: no lookup
/// outlives the process, and one that outlives a reopened store is dropped and
/// leased again when its lease lapses.
const Tickets = struct {
    latest: std.StringHashMapUnmanaged(u64) = .empty,

    /// Shared by every store of the process, so one reopened under running
    /// lookups never issues a ticket they hold.
    var issued: std.atomic.Value(u64) = .init(0);

    fn issue(self: *Tickets, gpa: std.mem.Allocator, did: []const u8) !u64 {
        const slot = try self.latest.getOrPut(gpa, did);
        if (!slot.found_existing) slot.key_ptr.* = gpa.dupe(u8, did) catch |err| {
            self.latest.removeByPtr(slot.key_ptr);
            return err;
        };
        slot.value_ptr.* = issued.fetchAdd(1, .monotonic) + 1;
        return slot.value_ptr.*;
    }

    fn holds(self: *const Tickets, did: []const u8, ticket: u64) bool {
        return self.latest.get(did) == ticket;
    }

    fn retire(self: *Tickets, gpa: std.mem.Allocator, did: []const u8, ticket: u64) void {
        if (self.holds(did, ticket)) self.drop(gpa, did);
    }

    fn drop(self: *Tickets, gpa: std.mem.Allocator, did: []const u8) void {
        if (self.latest.fetchRemove(did)) |removed| gpa.free(removed.key);
    }

    fn deinit(self: *Tickets, gpa: std.mem.Allocator) void {
        var it = self.latest.keyIterator();
        while (it.next()) |key| gpa.free(key.*);
        self.latest.deinit(gpa);
    }
};

/// The PLC operation each recently resolved actor's stored identity was read
/// from, by CID.
///
/// The relay and the PLC export report the same operation, and the first
/// report's lookup reads the document the second would ask for. The directory
/// names the operation a document was made by, so whether it is the same one
/// is settled by name. That no older document replaces it afterwards is for
/// `Tickets` to see to. `identityComplete` is the only place an entry
/// is made, and `save` removes it when what was read is replaced. Dropped
/// when a batch aborts and when the map is full, and empty after an open: a
/// missing entry costs one lookup.
const Sources = struct {
    entries: std.AutoHashMapUnmanaged(Seen.Key, Cid) = .empty,

    /// A CIDv1 of a SHA-256 in base32, the only form the directory uses.
    const Cid = [59]u8;

    fn is(self: *const Sources, did: []const u8, operation: []const u8) bool {
        if (operation.len == 0) return false;
        const held = self.entries.get(Seen.key(did) orelse return false) orelse return false;
        return std.mem.eql(u8, &held, operation);
    }

    fn set(self: *Sources, gpa: std.mem.Allocator, limit: usize, did: []const u8, operation: []const u8) void {
        if (limit == 0 or operation.len != @sizeOf(Cid)) return;
        const key = Seen.key(did) orelse return;
        if (self.entries.count() >= limit and !self.entries.contains(key)) self.clear();
        self.entries.put(gpa, key, operation[0..@sizeOf(Cid)].*) catch self.clear();
    }

    fn forget(self: *Sources, did: []const u8) void {
        if (Seen.key(did)) |key| _ = self.entries.remove(key);
    }

    fn clear(self: *Sources) void {
        self.entries.clearRetainingCapacity();
    }
};

pub const Store = struct {
    gpa: std.mem.Allocator,
    handle: *engine.Handle,
    options: Options,
    maintainer: maintain.Maintainer,
    domains: moderation.Domains = .empty,
    floors: Floors = range_starts,
    refresh_flow: RefreshFlow = .{},
    seen: Seen = .{},
    tickets: Tickets = .{},
    sources: Sources = .{},
    next_change: u64 = 1,
    broken: bool = false,
    batch_open: bool = false,
    batch: Batch = undefined,

    /// Open the store at `path` under `root` for writing, creating it when
    /// missing. Opening fences any earlier writer on the same directory: its
    /// next commit fails.
    pub fn open(gpa: std.mem.Allocator, io: Io, root: Io.Dir, path: []const u8, options: Options) !*Store {
        const handle = try engine.Handle.open(gpa, io, root, path, options.layout, .writer);
        errdefer handle.close();
        const self = try gpa.create(Store);
        errdefer gpa.destroy(self);
        self.* = .{
            .gpa = gpa,
            .handle = handle,
            .options = options,
            .maintainer = .{ .db = handle.db, .io = io, .policy = options.maintenance, .trace = options.trace },
        };
        errdefer self.clearDomains();
        var buf: keys.Buf = undefined;
        if (try read.counter(handle.db, .format)) |found| {
            if (found != format) return error.UnsupportedStoreFormat;
        } else {
            try handle.db.put(keys.cursor(&buf, .format), &record.encodeU64(format));
            try handle.db.commit();
        }
        self.next_change = try read.counter(handle.db, .next_change) orelse 1;
        try self.loadDomains();
        return self;
    }

    pub fn close(self: *Store) void {
        if (self.batch_open) self.batch.release();
        self.maintainer.deinit();
        self.clearDomains();
        self.seen.entries.deinit(self.gpa);
        self.tickets.deinit(self.gpa);
        self.sources.entries.deinit(self.gpa);
        self.handle.close();
        self.gpa.destroy(self);
    }

    fn clearDomains(self: *Store) void {
        var it = self.domains.keyIterator();
        while (it.next()) |name| self.gpa.free(name.*);
        self.domains.deinit(self.gpa);
        self.domains = .empty;
    }

    fn loadDomains(self: *Store) !void {
        self.clearDomains();
        var arena: std.heap.ArenaAllocator = .init(self.gpa);
        defer arena.deinit();
        for (try read.blockedDomains(self.handle.db, arena.allocator())) |policy| {
            const name = try self.gpa.dupe(u8, policy.subject);
            errdefer self.gpa.free(name);
            try self.domains.put(self.gpa, name, {});
        }
    }

    pub fn db(self: *Store) *engine.Db {
        return self.handle.db;
    }

    /// Start a batch at time `now`. One batch at a time; end it with
    /// `commit` or `abort`.
    pub fn begin(self: *Store, now: u64) Error!*Batch {
        if (self.broken) return error.StoreBroken;
        if (self.batch_open) return error.BatchOpen;
        self.batch = .{ .store = self, .now = now, .arena = .init(self.gpa), .scratch = .init(self.gpa), .floors = self.floors, .refresh_flow = self.refresh_flow };
        self.batch_open = true;
        return &self.batch;
    }

    /// One change, with the cursor it covers, in one commit.
    pub fn apply(self: *Store, now: u64, one: Change, cursor: ?change.CursorUpdate) !Outcome {
        const batch = try self.begin(now);
        errdefer batch.abort();
        const outcome = try batch.apply(one);
        if (cursor) |update| try batch.setCursor(update);
        try batch.commit();
        return outcome;
    }

    /// Move a cursor with no data, as the index bridge does after it has
    /// applied a stretch of the change log.
    pub fn setCursor(self: *Store, update: change.CursorUpdate) !void {
        const batch = try self.begin(0);
        errdefer batch.abort();
        try batch.setCursor(update);
        try batch.commit();
    }

    pub const Sweep = struct {
        position: scan.Position = .{},
        started: bool = false,
        scanned: u64 = 0,
        changed: u64 = 0,

        pub fn done(self: *const Sweep) bool {
            return self.started and self.position.done;
        }

        pub fn deinit(self: *Sweep, gpa: std.mem.Allocator) void {
            self.position.deinit(gpa);
        }
    };

    /// Bring stored `hidden` flags in line after a domain was blocked or
    /// unblocked. Blocking records the policy at once, and every later write
    /// to a matching actor honours it; actors already stored are found here,
    /// by walking the handle range `scan_limit` keys per call, one commit
    /// each. Call until `sweep.done()`, with other commits free to run in
    /// between.
    ///
    /// The step that reaches the end of the range also removes the mark
    /// `Batch.oweSweep` left for `domain`, in the same commit. A sweep is
    /// good only for the policy that stood when it began: if `domain`'s
    /// block changes while one is under way, start again from an empty
    /// `Sweep`, or the earlier part of the range is left as the old policy
    /// had it.
    pub fn sweepDomain(self: *Store, sweep: *Sweep, domain: []const u8, now: u64, scan_limit: usize) !void {
        const bounds = keys.Prefix.handle.bounds();
        if (!sweep.started) {
            try sweep.position.reset(self.gpa, &bounds[0]);
            sweep.started = true;
        }
        const batch = try self.begin(now);
        errdefer batch.abort();
        var matched: Matched = .{ .arena = batch.arena.allocator(), .domain = domain };
        const scanned = try scan.run(self.gpa, self.db(), &sweep.position, &bounds[1], .{ .limit = scan_limit }, &matched);
        sweep.scanned += scanned.entries;
        for (matched.dids.items) |did| {
            const outcome = try batch.apply(.{ .hidden_refreshed = did });
            sweep.changed += outcome.changed;
        }
        if (sweep.position.done) {
            var buf: keys.Buf = undefined;
            try self.db().del(try keys.owedSweep(&buf, domain));
        }
        try batch.commit();
    }

    /// Domains marked by `Batch.oweSweep` whose sweep has not finished.
    pub fn owedSweeps(self: *Store, arena: std.mem.Allocator) ![]const []const u8 {
        return read.owedSweeps(self.db(), arena);
    }

    const Matched = struct {
        arena: std.mem.Allocator,
        domain: []const u8,
        dids: std.ArrayList([]const u8) = .empty,

        pub fn entry(self: *Matched, key: []const u8, _: []const u8) !void {
            const parsed = try keys.parseHandle(key);
            if (moderation.matchesDomain(parsed.handle, self.domain)) try self.dids.append(self.arena, try self.arena.dupe(u8, parsed.did));
        }
    };

    pub const Trimmed = struct { removed: u64, floor: u64, more: bool };

    /// Drop change-log entries below `below`, the lowest position any
    /// consumer still needs, at most `limit` per call. Afterwards a consumer
    /// asking for a position under the floor is told the log was trimmed.
    pub fn trimChanges(self: *Store, below: u64, limit: usize) !Trimmed {
        const batch = try self.begin(0);
        errdefer batch.abort();
        const arena = batch.scratch.allocator();
        const target = @min(below, self.next_change);
        const old_floor = try read.counter(self.db(), .change_floor) orelse 0;
        var start_buf: keys.Buf = undefined;
        var end_buf: keys.Buf = undefined;
        var found: Keys = .{ .arena = arena };
        // Nothing is left below the floor but the deletions of earlier
        // trims, and a scan from 0 walks every one of them to reach the
        // first entry: 52 s for 11.5 million on a cold start, 2026-11-11.
        _ = try scan.all(arena, self.db(), keys.change(&start_buf, @min(old_floor, target)), keys.change(&end_buf, target), .{ .limit = limit }, &found);
        var floor = @max(old_floor, target);
        const more = found.keys.items.len == limit and limit > 0 and target > 0;
        if (more) floor = @max(old_floor, 1 + try keys.parseChange(found.keys.items[found.keys.items.len - 1]));
        for (found.keys.items) |key| try self.db().del(key);
        if (floor != old_floor) try self.db().put(keys.cursor(&start_buf, .change_floor), &record.encodeU64(floor));
        try batch.commit();
        return .{ .removed = found.keys.items.len, .floor = floor, .more = more };
    }

    /// Call between commits: one maintenance round, then relief if level 0
    /// has built up. The result says whether the writer should slow down.
    pub fn maintainStep(self: *Store) !maintain.Pressure {
        if (self.broken) return error.StoreBroken;
        _ = try self.maintainer.step();
        return self.maintainer.relieve();
    }

    pub fn stats(self: *Store) maintain.Stats {
        return self.maintainer.stats();
    }

    /// The first key of a timed range that can hold an entry, as of the last
    /// commit: where a count of the range may start.
    pub fn timedStart(self: *const Store, buf: *keys.Buf, range: Timed) []const u8 {
        return keys.timedBound(buf, range.prefix(), self.floors.get(range));
    }

    /// When the oldest entry still due can have been asked for, as of the
    /// last commit: how far behind each part of the refresh queue is. Null
    /// when nothing is due at `now`, and after an open until the first lease
    /// finds where the part begins.
    pub fn refreshDueSince(self: *const Store, now: u64) RefreshBehind {
        const front = self.floors.get(.refresh_front);
        const line = self.floors.get(.refresh);
        return .{
            .front = if (front == 0 or front >= refresh_line) null else front + refresh_head_start,
            .line = if (line == refresh_line or line > now) null else line,
        };
    }

    /// Identity queue entries due by `until`, oldest first, at most `limit`,
    /// read from the range's floor as of the last commit.
    pub fn identityDue(self: *Store, arena: std.mem.Allocator, until: u64, limit: usize) ![]const read.Timed {
        return read.timedFrom(self.db(), arena, Timed.identity.prefix(), self.floors.get(.identity), until, limit);
    }

    pub fn diskUsage(self: *Store) !maintain.Disk {
        return maintain.disk(self.gpa, self.handle.io, self.handle.dir);
    }

    pub fn actor(self: *Store, arena: std.mem.Allocator, did: []const u8) !?Actor {
        return read.actor(self.db(), arena, did);
    }

    pub fn actors(self: *Store, arena: std.mem.Allocator, dids: []const []const u8) ![]?Actor {
        return read.actors(self.db(), arena, dids);
    }

    pub fn walk(self: *Store, arena: std.mem.Allocator, after_did: []const u8, limit: usize) ![]const []const u8 {
        return read.walk(self.db(), arena, after_did, limit);
    }

    pub fn byHandle(self: *Store, arena: std.mem.Allocator, handle: []const u8, limit: usize) ![]const []const u8 {
        return read.byHandle(self.db(), arena, handle, limit);
    }

    pub fn timed(self: *Store, arena: std.mem.Allocator, prefix: keys.Prefix, after: ?read.Timed, until: u64, limit: usize) ![]const read.Timed {
        return read.timed(self.db(), arena, prefix, after, until, limit);
    }

    pub fn quality(self: *Store, arena: std.mem.Allocator, after: ?read.Quality, limit: usize) ![]const read.Quality {
        return read.quality(self.db(), arena, after, limit);
    }

    pub fn changes(self: *Store, arena: std.mem.Allocator, from: u64, limit: usize) !read.Changes {
        return read.changes(self.db(), arena, from, limit);
    }

    pub fn cursors(self: *Store, arena: std.mem.Allocator) !read.Cursors {
        return read.cursors(self.db(), arena);
    }

    pub fn counts(self: *Store) !read.Counts {
        return read.counts(self.gpa, self.db(), .{});
    }
};

const Keys = struct {
    arena: std.mem.Allocator,
    keys: std.ArrayList([]const u8) = .empty,

    pub fn entry(self: *Keys, key: []const u8, _: []const u8) !void {
        try self.keys.append(self.arena, try self.arena.dupe(u8, key));
    }
};

const derived = [_]keys.Prefix{ .handle, .quality, .refresh, .tombstone };

fn derivedKey(buf: *keys.Buf, prefix: keys.Prefix, did: []const u8, actor: ?Actor) !?[]const u8 {
    const a = actor orelse return null;
    return switch (prefix) {
        .handle => if (a.live() and a.handle.len > 0) try keys.handle(buf, a.handle, did) else null,
        .quality => if (a.ranked()) try keys.quality(buf, a.quality_score, did) else null,
        .refresh => if (a.live() and a.refresh_due != 0) try keys.timed(buf, .refresh, a.refresh_due, did) else null,
        .tombstone => if (!a.live()) try keys.timed(buf, .tombstone, a.deleted_at, did) else null,
        else => unreachable,
    };
}

pub const Batch = struct {
    store: *Store,
    now: u64,
    /// Lives until the batch ends: changed DIDs and leased jobs.
    arena: std.heap.ArenaAllocator,
    /// Reset before every change.
    scratch: std.heap.ArenaAllocator,
    changed: std.ArrayList([]const u8) = .empty,
    changed_set: std.StringHashMapUnmanaged(void) = .empty,
    jobs: std.ArrayList(change.Job) = .empty,
    refresh_jobs: std.ArrayList(change.RefreshJob) = .empty,
    /// Leases this batch answers. Their tickets are retired when it commits,
    /// so after an abort the same answers can be given again.
    answered: std.ArrayList(struct { did: []const u8, ticket: u64 }) = .empty,
    domains_dirty: bool = false,
    encoded: std.ArrayList(u8) = .empty,
    /// The store's floors as this batch leaves them. They replace the
    /// store's when the batch commits and are dropped when it aborts, so a
    /// floor never rests on a scan of changes that did not land.
    floors: Floors,
    refresh_flow: RefreshFlow,

    fn release(self: *Batch) void {
        self.arena.deinit();
        self.scratch.deinit();
        self.store.batch_open = false;
    }

    /// Drop everything staged. The store is as it was before `begin`.
    pub fn abort(self: *Batch) void {
        const store = self.store;
        if (!store.batch_open) return;
        store.db().discard() catch {
            store.broken = true;
        };
        if (self.domains_dirty) store.loadDomains() catch {
            store.broken = true;
        };
        store.seen.clear();
        store.sources.clear();
        self.release();
    }

    /// Identity jobs leased by this batch, valid until it ends.
    pub fn leased(self: *const Batch) []const change.Job {
        return self.jobs.items;
    }

    /// Refreshes leased by this batch, valid until it ends.
    pub fn refreshLeased(self: *const Batch) []const change.RefreshJob {
        return self.refresh_jobs.items;
    }

    /// Mark, in this batch's commit, that `domain`'s block changed and the
    /// actors already stored have yet to be brought in line. The mark
    /// outlives the process, so whoever opens the store next knows the
    /// sweep is owed; `Store.sweepDomain` removes it when it finishes.
    pub fn oweSweep(self: *Batch, domain: []const u8) !void {
        var buf: keys.Buf = undefined;
        try self.store.db().put(try keys.owedSweep(&buf, domain), "");
    }

    /// Carry a cursor in this batch's commit.
    pub fn setCursor(self: *Batch, update: change.CursorUpdate) !void {
        var buf: keys.Buf = undefined;
        const engine_db = self.store.db();
        switch (update) {
            .relay => |value| try engine_db.put(keys.cursor(&buf, .relay), &record.encodeU64(value)),
            .bridge => |value| try engine_db.put(keys.cursor(&buf, .bridge), &record.encodeU64(value)),
            .labeler => |value| {
                const key = keys.cursor(&buf, .labeler);
                const stored = try read.counter(engine_db, .labeler) orelse 0;
                if (value > stored) try engine_db.put(key, &record.encodeU64(value));
            },
            .control_policy => |position| try controlPosition(engine_db, .control_policy, position),
            .control_requests => |position| try controlPosition(engine_db, .control_requests, position),
            .rescore => |position| {
                if (position.next.len > keys.max_key) return error.InvalidCursor;
                if (position.next.len == 0) {
                    try engine_db.put(keys.cursor(&buf, .score_version), &record.encodeU64(position.version));
                    try engine_db.del(keys.cursor(&buf, .rescore_next));
                } else try engine_db.put(keys.cursor(&buf, .rescore_next), position.next);
            },
            .actor_format => |value| try engine_db.put(keys.cursor(&buf, .actor_format), &record.encodeU64(value)),
            .plc => |value| {
                if (value.len == 0 or value.len > change.max_cursor_bytes) return error.InvalidCursor;
                const key = keys.cursor(&buf, .plc);
                if (try engine_db.get(key)) |stored| if (std.mem.order(u8, value, stored) != .gt) return;
                try engine_db.put(key, value);
            },
        }
    }

    /// Store a control position: see `change.ControlPosition`.
    fn controlPosition(engine_db: *engine.Db, which: keys.Cursor, position: change.ControlPosition) !void {
        var buf: keys.Buf = undefined;
        const held = try read.counter(engine_db, .control_generation);
        if (held == null or held.? != position.generation) {
            try engine_db.put(keys.cursor(&buf, .control_generation), &record.encodeU64(position.generation));
            try engine_db.del(keys.cursor(&buf, .control_policy));
            try engine_db.del(keys.cursor(&buf, .control_requests));
        } else if (try read.counter(engine_db, which)) |stored| {
            if (position.at <= stored) return;
        }
        try engine_db.put(keys.cursor(&buf, which), &record.encodeU64(position.at));
    }

    /// Land the batch as one commit. A failed commit leaves the store
    /// broken: zkv cannot say whether the log segment landed, so the handle
    /// must be closed and reopened to learn the truth.
    pub fn commit(self: *Batch) !void {
        const store = self.store;
        const engine_db = store.db();
        var buf: keys.Buf = undefined;
        var next = store.next_change;
        for (self.changed.items) |did| {
            try engine_db.put(keys.change(&buf, next), did);
            next += 1;
        }
        if (next != store.next_change) try engine_db.put(keys.cursor(&buf, .next_change), &record.encodeU64(next));
        if (engine_db.stagedBytes() > 0) {
            engine_db.commit() catch |err| {
                store.broken = true;
                self.release();
                return err;
            };
        }
        store.next_change = next;
        store.floors = self.floors;
        store.refresh_flow = self.refresh_flow;
        for (self.answered.items) |one| store.tickets.retire(store.gpa, one.did, one.ticket);
        self.release();
    }

    fn lower(self: *Batch, range: Timed, at: u64) void {
        const floor = self.floors.getPtr(range);
        floor.* = @min(floor.*, at);
    }

    /// Up to `limit` entries of a timed range at or before `until`, oldest
    /// first, read from the range's floor. The floor moves up to the first
    /// entry found, or past `until` when there is none.
    fn oldest(self: *Batch, arena: std.mem.Allocator, range: Timed, until: u64, limit: usize) ![]const read.Timed {
        const floor = self.floors.getPtr(range);
        const found = try read.timedFrom(self.store.db(), arena, range.prefix(), floor.*, until, limit);
        if (found.len > 0) floor.* = found[0].at else if (limit > 0) floor.* = @max(floor.*, until +| 1);
        return found;
    }

    /// Stage one change. A change that fails validation stages nothing and
    /// leaves the batch usable; after any other error the batch must be
    /// aborted, because part of the change may be staged.
    pub fn apply(self: *Batch, one: Change) !Outcome {
        try change.validate(one);
        _ = self.scratch.reset(.retain_capacity);
        self.encoded = .empty;
        return switch (one) {
            .observe => |c| self.observe(c),
            .followed => |did| self.followed(did),
            .profile => |c| self.profile(c),
            .identity_resolved => |c| self.identityResolved(c),
            .gone => |c| self.gone(c),
            .reactivated => |did| self.reactivated(did),
            .label => |c| self.label(c),
            .labels_reconciled => |c| self.labelsReconciled(c),
            .override_set => |c| self.overrideSet(c),
            .override_cleared => |did| self.overrideCleared(did),
            .domain_blocked => |c| self.domainBlocked(c),
            .domain_unblocked => |name| self.domainUnblocked(name),
            .enrichment => |c| self.enrichment(c),
            .identity_enqueue => |c| self.identityEnqueue(c),
            .identity_lease => |c| self.identityLease(c),
            .identity_complete => |c| self.identityComplete(c),
            .refresh_enqueue => |c| self.refreshEnqueue(c),
            .refresh_complete => |c| self.refreshComplete(c),
            .refresh_lease => |c| self.refreshLease(c),
            .refresh_retry => |c| self.refreshRetry(c),
            .hidden_refreshed => |did| self.hiddenRefreshed(did),
            .quality_set => |c| self.qualitySet(c),
            .tombstones_pruned => |c| self.tombstonesPruned(c),
            .forgotten => |did| self.forgotten(did),
        };
    }

    fn tmp(self: *Batch) std.mem.Allocator {
        return self.scratch.allocator();
    }

    fn load(self: *Batch, did: []const u8) !?Actor {
        return read.actor(self.store.db(), self.tmp(), did);
    }

    fn fresh(self: *Batch, did: []const u8) !Actor {
        var actor: Actor = .{};
        if (try read.override(self.store.db(), self.tmp(), did)) |policy| actor.override = policy.action;
        return actor;
    }

    fn markChanged(self: *Batch, did: []const u8) !void {
        if (self.changed_set.contains(did)) return;
        const owned = try self.arena.allocator().dupe(u8, did);
        try self.changed_set.put(self.arena.allocator(), owned, {});
        try self.changed.append(self.arena.allocator(), owned);
    }

    fn hidden(self: *Batch, actor: Actor) bool {
        const options = &self.store.options;
        return moderation.resolveHidden(.{
            .labels = actor.labels,
            .handle = actor.handle,
            .override = actor.override,
            .handle_flagged = if (options.handle_flagged) |flagged| actor.handle.len > 0 and flagged(actor.handle) else false,
            .domain_blocked = moderation.domainBlocked(actor.handle, &self.store.domains),
            .source = options.moderation_source,
            .now = self.now,
            .elsewhere = .of(actor),
        });
    }

    /// Write `wanted` for `did`: recompute `hidden`, stamp `updated_at` when
    /// the content changed, move every derived key whose inputs moved, and
    /// note the actor for the change log. `queue` is the identity queue
    /// state to store when the actor is, or stays, queued under a new due
    /// time or state.
    fn save(self: *Batch, did: []const u8, old: ?Actor, wanted: Actor, queue: ?record.QueueState) !Outcome {
        const engine_db = self.store.db();
        var new = wanted;
        if (!new.live()) {
            new.identity_due = 0;
            new.refresh_due = 0;
        } else new.deleted_at = 0;
        new.hidden = self.hidden(new);
        const content_changed = if (old) |o| !o.contentEql(new) else true;
        if (content_changed) new.updated_at = @max(self.now, if (old) |o| o.updated_at else 0);

        var old_buf: keys.Buf = undefined;
        var new_buf: keys.Buf = undefined;
        for (derived) |prefix| {
            const was = try derivedKey(&old_buf, prefix, did, old);
            const is = try derivedKey(&new_buf, prefix, did, new);
            if (was == null and is == null) continue;
            if (was != null and is != null and std.mem.eql(u8, was.?, is.?)) continue;
            if (was) |key| try engine_db.del(key);
            if (is) |key| try engine_db.put(key, "");
            if (prefix == .refresh) {
                self.refresh_flow.entered += @intFromBool(was == null);
                self.refresh_flow.left += @intFromBool(is == null);
            }
            if (is != null) switch (prefix) {
                .refresh => self.lower(if (new.refresh_due < refresh_line) .refresh_front else .refresh, new.refresh_due),
                .tombstone => self.lower(.tombstone, new.deleted_at),
                else => {},
            };
        }

        const was_due = if (old) |o| o.identity_due else 0;
        if (was_due != 0 and (was_due != new.identity_due or queue != null)) try engine_db.del(try keys.timed(&old_buf, .identity, was_due, did));
        if (new.identity_due != 0 and (was_due != new.identity_due or queue != null)) {
            const state = queue orelse return error.InconsistentStore;
            var value: std.ArrayList(u8) = .empty;
            try state.encode(self.tmp(), &value);
            try engine_db.put(try keys.timed(&new_buf, .identity, new.identity_due, did), value.items);
            self.lower(.identity, new.identity_due);
        }

        if (old == null or !old.?.eql(new)) {
            try new.encode(self.store.options.actor_format, self.tmp(), &self.encoded);
            try engine_db.put(try keys.actor(&new_buf, did), self.encoded.items);
        }
        if (content_changed) try self.markChanged(did);
        self.remember(did, new);
        if (!new.live()) self.store.tickets.drop(self.store.gpa, did);
        const same_identity = if (old) |o| new.live() and new.identity_resolved_at == o.identity_resolved_at and std.mem.eql(u8, new.handle, o.handle) and std.mem.eql(u8, new.pds, o.pds) else false;
        if (!same_identity) self.store.sources.forget(did);
        return .{ .applied = true, .changed = @intFromBool(content_changed), .created = old == null };
    }

    pub const Reencoded = struct { examined: u64 = 0, rewritten: u64 = 0, unreadable: u64 = 0 };

    /// Write the next `limit` actor records from `position` again when they
    /// are in an older format than the store writes. The actors stay as they
    /// are, so nothing is logged for the index. A record that does not decode
    /// is counted and left alone. Call it on a batch that holds no other
    /// change: it reads what is committed.
    pub fn reencode(self: *Batch, position: *scan.Position, limit: usize) !Reencoded {
        const Older = struct {
            batch: *Batch,
            target: record.ActorFormat,
            examined: u64 = 0,
            unreadable: u64 = 0,
            keys: std.ArrayList([]const u8) = .empty,
            values: std.ArrayList([]const u8) = .empty,

            pub fn entry(older: *@This(), key: []const u8, value: []const u8) !void {
                older.examined += 1;
                if (value.len > 0 and value[0] >= @backingInt(older.target)) return;
                const arena = older.batch.tmp();
                const actor = Actor.decode(arena, value) catch |err| switch (err) {
                    error.CorruptRecord, error.UnsupportedRecordFormat => {
                        older.unreadable += 1;
                        return;
                    },
                    else => return err,
                };
                var out: std.ArrayList(u8) = .empty;
                try actor.encode(older.target, arena, &out);
                try older.keys.append(arena, try arena.dupe(u8, key));
                try older.values.append(arena, out.items);
            }
        };
        const engine_db = self.store.db();
        std.debug.assert(engine_db.stagedBytes() == 0);
        const end = keys.Prefix.actor.bounds()[1];
        var older: Older = .{ .batch = self, .target = self.store.options.actor_format };
        _ = try scan.run(self.store.gpa, engine_db, position, &end, .{ .limit = limit }, &older);
        for (older.keys.items, older.values.items) |key, value| try engine_db.put(key, value);
        return .{ .examined = older.examined, .rewritten = older.keys.items.len, .unreadable = older.unreadable };
    }

    /// Bring `Seen` in line with the record `save` just left for `did`.
    fn remember(self: *Batch, did: []const u8, actor: Actor) void {
        const seen = &self.store.seen;
        if (!actor.live()) {
            if (Seen.key(did)) |key| _ = seen.entries.remove(key);
            return;
        }
        const timeless = for (actor.labels) |one| {
            if (one.expires.len > 0) break false;
        } else true;
        const settled = settledUntil(actor);
        self.note(did, .{
            .quiet_until = if (timeless) @min(actor.last_activity_at + change.activity_interval, settled) else 0,
            .settled_until = settled,
        });
    }

    fn note(self: *Batch, did: []const u8, entry: Seen.Entry) void {
        const store = self.store;
        const key = Seen.key(did) orelse return;
        const limit = store.options.seen_limit;
        if (limit == 0) return;
        if (store.seen.entries.count() >= limit and !store.seen.entries.contains(key)) store.seen.clear();
        store.seen.entries.put(store.gpa, key, entry) catch store.seen.clear();
    }

    /// Whether `Seen` knows a sighting of `did` now would write nothing.
    fn quiet(self: *Batch, did: []const u8) bool {
        const entry = self.store.seen.get(did) orelse return false;
        return self.now <= entry.quiet_until;
    }

    fn queueState(self: *Batch, did: []const u8, actor: Actor) !?record.QueueState {
        if (actor.identity_due == 0) return null;
        return try read.queueState(self.store.db(), self.tmp(), .{ .at = actor.identity_due, .did = did }) orelse error.InconsistentStore;
    }

    fn stampActivity(self: *Batch, actor: *Actor) void {
        if (actor.last_activity_at + change.activity_interval < self.now) actor.last_activity_at = self.now;
    }

    /// Whether no fetch has settled for `actor` within its interval.
    fn stale(self: *const Batch, actor: Actor) bool {
        return actor.profile_checked_at +| refreshInterval(actor) < self.now;
    }

    /// Whether Bluesky last answered that nobody follows `actor`.
    fn uncounted(actor: Actor) bool {
        return actor.profile_source == .bsky and actor.followers_count == 0;
    }

    fn refreshInterval(actor: Actor) u64 {
        return if (uncounted(actor)) change.uncounted_interval else change.refresh_interval;
    }

    /// Queue `actor` for a profile fetch. One with no score goes to the
    /// front, unless a fetch in the last `refresh_interval` already found it
    /// has none: until it has one, no search ranks it. So does one that was
    /// just followed and is stored without followers, since that is now known
    /// to be wrong, and the fetch that corrects it ends this.
    fn requestRefresh(self: *Batch, actor: *Actor, was_followed: bool) void {
        if (actor.handle.len == 0) return;
        const unscored = actor.quality_score == 0 and actor.profile_checked_at +| change.refresh_interval < self.now;
        const ahead = unscored or (was_followed and uncounted(actor.*) and self.stale(actor.*));
        const due = if (ahead) @max(1, self.now -| refresh_head_start) else self.now;
        actor.refresh_due = if (actor.refresh_due == 0) due else @min(actor.refresh_due, due);
    }

    /// The last second for which `stirred` would leave `actor` as it is.
    fn settledUntil(actor: Actor) u64 {
        const never = std.math.maxInt(u64);
        if (actor.handle.len == 0) return never;
        if (actor.refresh_due == 0) return actor.profile_checked_at +| refreshInterval(actor);
        if (actor.refresh_due < refresh_line) return never;
        if (actor.quality_score != 0 and !uncounted(actor)) return never;
        // in the line, and due to move to the front
        return @max(actor.profile_checked_at +| refreshInterval(actor), actor.refresh_due - 1);
    }

    /// The account did something or was followed. Ask for its profile when the stored one is
    /// stale, and leave an entry a fetch holds, or is to retry, alone.
    fn stirred(self: *Batch, actor: *Actor, was_followed: bool) void {
        if (self.stale(actor.*) and actor.refresh_due <= self.now) self.requestRefresh(actor, was_followed);
    }

    fn discovered(self: *Batch, enqueue: bool, actor: *Actor) ?record.QueueState {
        if (!enqueue) return null;
        actor.identity_due = self.now;
        return .{ .reason = .discovered, .enqueued_at = self.now };
    }

    fn keep(stored: []const u8, incoming: []const u8) []const u8 {
        return if (incoming.len > 0) incoming else stored;
    }

    fn observe(self: *Batch, c: change.Observe) !Outcome {
        if (self.quiet(c.did)) return .{ .applied = true };
        const old = try self.load(c.did);
        var new = old orelse try self.fresh(c.did);
        if (!new.live()) return .{};
        self.stampActivity(&new);
        self.stirred(&new, false);
        const queue = if (old == null) self.discovered(c.enqueue_identity, &new) else null;
        return self.save(c.did, old, new, queue);
    }

    fn followed(self: *Batch, did: []const u8) !Outcome {
        const held = self.store.seen.get(did);
        if (held) |entry| if (self.now <= entry.settled_until) return .{};
        const old = try self.load(did) orelse return .{};
        if (!old.live()) return .{};
        var new = old;
        self.stirred(&new, true);
        if (new.refresh_due != old.refresh_due) return self.save(did, old, new, null);
        self.note(did, .{ .quiet_until = if (held) |entry| entry.quiet_until else 0, .settled_until = settledUntil(old) });
        return .{};
    }

    fn profile(self: *Batch, c: change.Profile) !Outcome {
        const old = try self.load(c.did);
        if (old == null and c.known_only) return .{};
        var new = old orelse try self.fresh(c.did);
        if (!new.live()) return .{};
        new.handle = keep(new.handle, c.handle);
        new.display_name = c.display_name orelse new.display_name;
        new.avatar = c.avatar orelse new.avatar;
        new.pds = keep(new.pds, c.pds);
        new.description = c.description orelse new.description;
        new.banner = c.banner orelse new.banner;
        self.stampActivity(&new);
        self.requestRefresh(&new, false);
        const queue = if (old == null) self.discovered(c.enqueue_identity, &new) else null;
        return self.save(c.did, old, new, queue);
    }

    /// Take in what a resolution found. It asks for the profile only when the
    /// handle changed, the account left Bluesky's hosts or no fetch has settled yet: most resolutions confirm
    /// what is stored, and a DID document says nothing of a profile.
    fn resolve(self: *Batch, actor: *Actor, observed_at: u64, handle: []const u8, pds: []const u8) bool {
        if (actor.identity_resolved_at > observed_at) return false;
        const renamed = handle.len > 0 and !std.mem.eql(u8, handle, actor.handle);
        // a takedown means something else off Bluesky, and one may be missing
        const left = moderation.offBluesky(pds) and !moderation.offBluesky(actor.pds);
        actor.handle = keep(actor.handle, handle);
        actor.pds = keep(actor.pds, pds);
        actor.identity_resolved_at = observed_at;
        if (renamed or left or (actor.profile_checked_at == 0 and actor.refresh_due == 0)) self.requestRefresh(actor, false);
        return true;
    }

    fn identityResolved(self: *Batch, c: change.IdentityResolved) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (!old.live()) return .{};
        var new = old;
        if (!self.resolve(&new, c.observed_at, c.handle, c.pds)) return .{};
        return self.save(c.did, old, new, null);
    }

    fn gone(self: *Batch, c: change.Gone) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        var new = old;
        new.status = switch (c.status) {
            .deactivated => .deactivated,
            .deleted => .deleted,
        };
        new.deleted_at = self.now;
        return self.save(c.did, old, new, null);
    }

    fn reactivated(self: *Batch, did: []const u8) !Outcome {
        const old = try self.load(did);
        var new = old orelse try self.fresh(did);
        if (old != null and new.live()) return .{};
        new.status = .live;
        self.stampActivity(&new);
        self.requestRefresh(&new, false);
        return self.save(did, old, new, null);
    }

    /// Rebuild the actor's served label list: every label from another
    /// source as stored, then the moderation service's from the label range.
    fn project(self: *Batch, did: []const u8, actor: *Actor, others: ?[]const record.Label) !void {
        const source = self.store.options.moderation_source;
        var list: std.ArrayList(record.Label) = .empty;
        for (others orelse actor.labels) |one| {
            if (!std.mem.eql(u8, one.source, source)) try list.append(self.tmp(), one);
        }
        for (try read.labels(self.store.db(), self.tmp(), did)) |row| {
            if (row.stored.negated) continue;
            try list.append(self.tmp(), .{
                .source = row.source,
                .uri = try change.subjectUri(self.tmp(), did, row.subject),
                .value = row.value,
                .created = row.stored.created,
                .cid = row.stored.cid,
                .expires = row.stored.expires,
            });
        }
        actor.labels = list.items;
    }

    fn putLabel(self: *Batch, key: []const u8, stored: record.StoredLabel) !void {
        var value: std.ArrayList(u8) = .empty;
        try stored.encode(self.tmp(), &value);
        try self.store.db().put(key, value.items);
    }

    fn label(self: *Batch, c: change.LabelEvent) !Outcome {
        if (!std.mem.eql(u8, c.source, self.store.options.moderation_source)) return .{};
        const old = try self.load(c.did) orelse return .{};
        if (!old.live()) return .{};
        var buf: keys.Buf = undefined;
        const key = try keys.label(&buf, c.did, c.source, c.value, c.subject);
        if (try self.store.db().get(key)) |borrowed| {
            if (c.sequence < (try record.StoredLabel.decode(borrowed)).sequence) return .{};
        }
        try self.putLabel(key, .{ .sequence = c.sequence, .negated = c.negated, .created = c.created, .cid = c.cid, .expires = c.expires });
        var new = old;
        try self.project(c.did, &new, null);
        // whether it hides an account off Bluesky depends on what Blacksky
        // answers once it has settled
        if (!c.negated and moderation.takesDown(c.value) and new.override != .hide and moderation.offBluesky(new.pds)) {
            const due = @max(self.now, moderation.settlesAt(c.created, self.now) orelse self.now);
            new.refresh_due = if (new.refresh_due == 0) due else @min(new.refresh_due, due);
        }
        return self.save(c.did, old, new, null);
    }

    /// Replace what an earlier answer stored for `did` with `current`, and
    /// keep every entry the stream delivered.
    fn reconcile(self: *Batch, did: []const u8, current: []const record.Label) !void {
        const engine_db = self.store.db();
        const source = self.store.options.moderation_source;
        var buf: keys.Buf = undefined;
        const rows = try read.labels(engine_db, self.tmp(), did);
        for (rows) |row| {
            if (row.stored.sequence == 0) try engine_db.del(try keys.label(&buf, did, row.source, row.value, row.subject));
        }
        for (current, 0..) |one, index| {
            if (!std.mem.eql(u8, one.source, source)) continue;
            const subject = change.subjectOf(did, one.uri) orelse continue;
            if (one.value.len == 0 or one.value.len > keys.max_label_value) continue;
            if (!isCurrent(current, index)) continue;
            const streamed = for (rows) |row| {
                if (row.stored.sequence > 0 and row.subject == subject and std.mem.eql(u8, row.value, one.value) and std.mem.eql(u8, row.source, one.source)) break true;
            } else false;
            if (streamed) continue;
            try self.putLabel(try keys.label(&buf, did, one.source, one.value, subject), .{ .sequence = 0, .negated = one.negated, .created = one.created, .cid = one.cid, .expires = one.expires });
        }
    }

    fn labelsReconciled(self: *Batch, c: change.LabelsReconciled) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (!old.live()) return .{};
        try self.reconcile(c.did, c.labels);
        var new = old;
        try self.project(c.did, &new, null);
        return self.save(c.did, old, new, null);
    }

    fn overrideSet(self: *Batch, c: change.OverrideSet) !Outcome {
        var buf: keys.Buf = undefined;
        const action: record.Override = switch (c.action) {
            .show => .show,
            .hide => .hide,
        };
        var value: std.ArrayList(u8) = .empty;
        try (record.PolicyEntry{ .action = action, .created_at = self.now, .reason = c.reason }).encode(self.tmp(), &value);
        try self.store.db().put(try keys.override(&buf, c.did), value.items);
        const old = try self.load(c.did) orelse return .{ .applied = true };
        var new = old;
        new.override = action;
        return self.save(c.did, old, new, null);
    }

    fn overrideCleared(self: *Batch, did: []const u8) !Outcome {
        var buf: keys.Buf = undefined;
        try self.store.db().del(try keys.override(&buf, did));
        const old = try self.load(did) orelse return .{ .applied = true };
        var new = old;
        new.override = .none;
        // Blacksky is not asked about an account an override hides
        if (old.live() and moderation.takenDown(new, self.store.options.moderation_source, self.now)) self.requestRefresh(&new, false);
        const outcome = try self.save(did, old, new, null);
        // the index was sent the labels as they stood when it was last
        // told, and the override may have covered a waiver since
        try self.markChanged(did);
        return outcome;
    }

    fn domainBlocked(self: *Batch, c: change.DomainBlocked) !Outcome {
        const store = self.store;
        var buf: keys.Buf = undefined;
        const key = try keys.domain(&buf, c.domain);
        var value: std.ArrayList(u8) = .empty;
        try (record.PolicyEntry{ .created_at = self.now, .reason = c.reason }).encode(self.tmp(), &value);
        try store.db().put(key, value.items);
        const name = try keys.parseDomain(key);
        store.seen.clear();
        if (!store.domains.contains(name)) {
            self.domains_dirty = true;
            const owned = try store.gpa.dupe(u8, name);
            errdefer store.gpa.free(owned);
            try store.domains.put(store.gpa, owned, {});
        }
        return .{ .applied = true };
    }

    fn domainUnblocked(self: *Batch, domain: []const u8) !Outcome {
        const store = self.store;
        var buf: keys.Buf = undefined;
        const key = try keys.domain(&buf, domain);
        try store.db().del(key);
        store.seen.clear();
        if (store.domains.fetchRemove(try keys.parseDomain(key))) |removed| {
            self.domains_dirty = true;
            store.gpa.free(removed.key);
        }
        return .{ .applied = true };
    }

    fn keepCount(stored: u64, incoming: u64) u64 {
        return if (incoming != 0) incoming else stored;
    }

    /// Identity queue entries due now, counted up to `limit`. The count
    /// includes what this batch has staged.
    pub fn identityBacklog(self: *Batch, limit: usize) !usize {
        var start: keys.Buf = undefined;
        var end: keys.Buf = undefined;
        var count: scan.Count = .{};
        _ = try scan.all(self.tmp(), self.store.db(), keys.timedBound(&start, .identity, self.floors.get(.identity)), keys.timedBound(&end, .identity, self.now + 1), .{ .limit = limit }, &count);
        return count.entries;
    }

    /// Profile refreshes due now behind the front, counted up to `limit`. The
    /// count includes what this batch has staged. Committing the batch keeps
    /// the floor this finds, so the next count walks no deleted entries.
    pub fn refreshBacklog(self: *Batch, limit: usize) !usize {
        return (try self.oldest(self.tmp(), .refresh, self.now, limit)).len;
    }

    fn handleVerdict(self: *Batch, old: Actor, c: change.Enrichment) !change.HandleVerdict {
        const check = c.handle_check orelse return .none;
        if (c.handle.len == 0 or std.ascii.eqlIgnoreCase(c.handle, old.handle)) return .none;
        if (old.identity_due != 0) return .pending;
        if (old.identity_resolved_at +| check.settle_seconds > self.now) return .settled;
        if (try self.identityBacklog(check.backlog_limit) >= check.backlog_limit) return .deferred;
        return .queued;
    }

    fn enrichment(self: *Batch, c: change.Enrichment) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (!old.live()) return .{};
        var new = old;
        const verdict = try self.handleVerdict(old, c);
        var queue: ?record.QueueState = null;
        if (verdict == .queued) {
            new.identity_due = self.now;
            queue = .{ .reason = .identity, .enqueued_at = self.now };
        }
        new.display_name = c.display_name orelse new.display_name;
        new.avatar = c.avatar orelse new.avatar;
        new.description = c.description orelse new.description;
        new.banner = c.banner orelse new.banner;
        new.created_at = keep(new.created_at, c.created_at);
        if (c.associated.len > 0 and !std.mem.eql(u8, c.associated, "{}")) new.associated = c.associated;
        new.followers_count = keepCount(new.followers_count, c.followers_count);
        new.follows_count = keepCount(new.follows_count, c.follows_count);
        new.posts_count = keepCount(new.posts_count, c.posts_count);
        if (c.quality_score != 0) new.quality_score = c.quality_score;
        new.profile_source = c.source;
        new.profile_checked_at = self.now;
        if (c.labels) |list| {
            try self.reconcile(c.did, list);
            try self.project(c.did, &new, list);
        }
        if (settles(old, c.lease)) new.refresh_due = c.next_refresh orelse self.recheckAt(new);
        var outcome = try self.save(c.did, old, new, queue);
        outcome.handle = verdict;
        return outcome;
    }

    fn identityEnqueue(self: *Batch, c: change.IdentityEnqueue) !Outcome {
        const old = try self.load(c.did);
        if (old == null and (c.known_only or c.reason == .plc)) return .{};
        if (old != null and c.reason == .discovered) return .{};
        var new = old orelse try self.fresh(c.did);
        if (!new.live()) return .{};
        if (new.identity_due == 0 and self.store.sources.is(c.did, c.operation)) return .{};
        var state: record.QueueState = .{ .reason = c.reason, .enqueued_at = self.now };
        if (try self.queueState(c.did, new)) |queued| {
            state = queued;
            state.generation += 1;
            state.attempts = 0;
            state.reason = c.reason;
            new.identity_due = @min(new.identity_due, self.now);
        } else new.identity_due = self.now;
        return self.save(c.did, old, new, state);
    }

    fn identityLease(self: *Batch, c: change.IdentityLease) !Outcome {
        const due = try self.oldest(self.arena.allocator(), .identity, self.now, c.limit);
        for (due) |entry| {
            _ = self.scratch.reset(.retain_capacity);
            self.encoded = .empty;
            const old = try self.load(entry.did) orelse return error.InconsistentStore;
            if (!old.live() or old.identity_due != entry.at) return error.InconsistentStore;
            var state = (try self.queueState(entry.did, old)).?;
            state.attempts += 1;
            var new = old;
            new.identity_due = self.now + c.lease_seconds;
            _ = try self.save(entry.did, old, new, state);
            try self.jobs.append(self.arena.allocator(), .{ .did = entry.did, .generation = state.generation, .attempts = state.attempts, .reason = state.reason, .ticket = try self.store.tickets.issue(self.store.gpa, entry.did) });
        }
        return .{ .applied = due.len > 0 };
    }

    fn identityComplete(self: *Batch, c: change.IdentityResult) !Outcome {
        if (c.ticket) |ticket| {
            if (!self.store.tickets.holds(c.did, ticket)) return .{};
            try self.answered.append(self.arena.allocator(), .{ .did = try self.arena.allocator().dupe(u8, c.did), .ticket = ticket });
        }
        const old = try self.load(c.did) orelse return .{};
        if (!old.live()) return .{};
        var new = old;
        var applied = false;
        var state = try self.queueState(c.did, old);
        const current = if (state) |queued| queued.generation == c.generation else false;
        switch (c.outcome) {
            .resolved => |resolved| {
                applied = self.resolve(&new, c.observed_at, resolved.handle, c.pds);
                if (current) new.identity_due = 0;
            },
            .retry => |retry| {
                if (c.pds.len > 0) applied = self.resolve(&new, c.observed_at, "", c.pds);
                if (current) {
                    if (retry.attempts >= change.max_attempts) {
                        new.identity_due = 0;
                    } else {
                        new.identity_due = self.now + change.retryDelay(retry.delay_seconds);
                        state.?.last_error = retry.reason;
                    }
                }
            },
        }
        var outcome = try self.save(c.did, old, new, if (current and new.identity_due != 0) state else null);
        outcome.applied = applied or current;
        if (applied) self.store.sources.set(self.store.gpa, self.store.options.sources_limit, c.did, c.operation);
        return outcome;
    }

    fn refreshEnqueue(self: *Batch, c: change.RefreshEnqueue) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (!old.live() or c.due == 0) return .{};
        var new = old;
        new.refresh_due = if (old.refresh_due == 0) c.due else @min(old.refresh_due, c.due);
        return self.save(c.did, old, new, null);
    }

    fn refreshComplete(self: *Batch, c: change.RefreshComplete) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (!old.live()) return .{};
        var new = old;
        new.profile_checked_at = self.now;
        if (new.profile_source == .blacksky) new.profile_source = .none;
        if (settles(old, c.lease)) new.refresh_due = c.next_due orelse self.recheckAt(new);
        return self.save(c.did, old, new, null);
    }

    fn recheckAt(self: *const Batch, actor: Actor) u64 {
        return moderation.recheckAt(actor, self.store.options.moderation_source, self.now);
    }

    fn settles(old: Actor, lease: ?u64) bool {
        return if (lease) |held| old.refresh_due == held else true;
    }

    fn refreshLease(self: *Batch, c: change.RefreshLease) !Outcome {
        const a = self.arena.allocator();
        const front = try self.oldest(a, .refresh_front, refresh_line - 1, c.limit);
        const line = try self.oldest(a, .refresh, self.now, c.limit - front.len);
        const due = try std.mem.concat(a, read.Timed, &.{ front, line });
        for (due) |entry| {
            _ = self.scratch.reset(.retain_capacity);
            self.encoded = .empty;
            const old = try self.load(entry.did) orelse return error.InconsistentStore;
            if (!old.live() or old.refresh_due != entry.at) return error.InconsistentStore;
            var new = old;
            new.refresh_due = self.now + c.lease_seconds;
            _ = try self.save(entry.did, old, new, null);
            try self.refresh_jobs.append(a, .{
                .did = entry.did,
                .lease = new.refresh_due,
                .handle = try a.dupe(u8, old.handle),
                .pds = try a.dupe(u8, old.pds),
                .override = old.override,
            });
        }
        return .{ .applied = due.len > 0 };
    }

    fn refreshRetry(self: *Batch, c: change.RefreshRetry) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (!old.live() or c.due == 0 or old.refresh_due != c.lease) return .{};
        var new = old;
        new.refresh_due = c.due;
        return self.save(c.did, old, new, null);
    }

    fn qualitySet(self: *Batch, c: change.QualitySet) !Outcome {
        const old = try self.load(c.did) orelse return .{};
        if (@as(u32, @bitCast(old.quality_score)) == @as(u32, @bitCast(c.quality_score))) return .{};
        var new = old;
        new.quality_score = c.quality_score;
        return self.save(c.did, old, new, null);
    }

    fn hiddenRefreshed(self: *Batch, did: []const u8) !Outcome {
        const old = try self.load(did) orelse return .{};
        return self.save(did, old, old, null);
    }

    /// `save` moves the actor's derived keys and queue entry to a tombstone's,
    /// and the rest is what `tombstonesPruned` does for one.
    fn forgotten(self: *Batch, did: []const u8) !Outcome {
        const old = try self.load(did) orelse return .{};
        if (!old.live() or old.override != .none) return .{};
        var dead = old;
        dead.status = .deactivated;
        dead.deleted_at = self.now;
        _ = try self.save(did, old, dead, null);
        const engine_db = self.store.db();
        var buf: keys.Buf = undefined;
        for (try read.labels(engine_db, self.tmp(), did)) |row| {
            try engine_db.del(try keys.label(&buf, did, row.source, row.value, row.subject));
        }
        try engine_db.del(try keys.timed(&buf, .tombstone, self.now, did));
        try engine_db.del(try keys.actor(&buf, did));
        try self.markChanged(did);
        return .{ .applied = true, .changed = 1 };
    }

    fn tombstonesPruned(self: *Batch, c: change.TombstonesPruned) !Outcome {
        if (c.before == 0) return .{};
        const engine_db = self.store.db();
        const due = try self.oldest(self.arena.allocator(), .tombstone, c.before - 1, c.limit);
        var buf: keys.Buf = undefined;
        for (due) |entry| {
            _ = self.scratch.reset(.retain_capacity);
            const old = try self.load(entry.did) orelse return error.InconsistentStore;
            if (old.live() or old.deleted_at != entry.at) return error.InconsistentStore;
            for (try read.labels(engine_db, self.tmp(), entry.did)) |row| {
                try engine_db.del(try keys.label(&buf, entry.did, row.source, row.value, row.subject));
            }
            try engine_db.del(try keys.timed(&buf, .tombstone, entry.at, entry.did));
            try engine_db.del(try keys.actor(&buf, entry.did));
            try self.markChanged(entry.did);
        }
        return .{ .applied = due.len > 0, .changed = due.len };
    }
};

fn sameLabel(a: record.Label, b: record.Label) bool {
    return std.mem.eql(u8, a.uri, b.uri) and std.mem.eql(u8, a.value, b.value) and std.mem.eql(u8, a.source, b.source);
}

fn atLeast(a: []const u8, b: []const u8) bool {
    const x = time.parseMs(a) orelse return false;
    const y = time.parseMs(b) orelse return false;
    return x >= y;
}

/// A labeler's answer can hold a label's whole history, negations included.
/// The current entry per subject and value is the first listed, replaced by
/// each later one created at the same time or after it.
fn isCurrent(list: []const record.Label, index: usize) bool {
    var winner: ?usize = null;
    for (list, 0..) |other, at| {
        if (!sameLabel(other, list[index])) continue;
        if (winner == null or atLeast(other.created, list[winner.?].created)) winner = at;
    }
    return winner.? == index;
}
