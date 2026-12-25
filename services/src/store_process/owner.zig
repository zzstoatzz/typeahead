//! The owner of the store's writer handle.
//!
//! Concurrency model:
//!
//! - One thread, running `run`, is the only one that writes. It takes
//!   submissions from a bounded FIFO queue, applies every one it took as a
//!   single store commit (each submission's cursor in the same commit as its
//!   changes, and a mark for every domain whose block they change, so the
//!   sweep that brings stored actors in line is owed until it has finished,
//!   across restarts), and between commits does the store's housekeeping:
//!   stepped maintenance, domain sweeps, tombstone pruning, the label-expiry
//!   pass, change-log trimming and the health snapshot. For
//!   `startup_seconds` after it opens the store it leaves out everything in
//!   that list that scans a range, which is all of it but the maintenance
//!   and the sweeps.
//! - Producers (the relay intake, the identity resolvers, the PLC tail, the
//!   label tail, the enrichment loop) run on their own threads and never
//!   touch the store. They
//!   build a `Submission` and hand it over with `post` (the owner frees it
//!   after the commit) or `call` (the producer waits for the commit and reads
//!   the result). Submissions from one producer commit in the order it handed
//!   them over, so a cursor never moves ahead of an earlier batch.
//! - The queue is bounded by queued changes. A producer that finds it full
//!   blocks in `post`, which is the only backpressure there is (the index
//!   bridge alone uses `offer`, which never waits): the relay
//!   intake stops reading its socket and the relay holds the rest. While the
//!   store's maintainer reports a stall the owner takes nothing from the
//!   queue and only works level 0 down, so the queue fills and intake pauses
//!   until the stall clears.
//! - Readers on other threads (the HTTP surface, the index bridge) take
//!   `store_lock` through `acquire`. The owner holds that lock for a whole
//!   commit and for each housekeeping step, so a reader sees whole commits
//!   only. The lock is not fair, so before each turn the owner gives
//!   waiting readers a few milliseconds to take it (`yieldToReaders`).
//! - A commit that fails leaves the store handle unusable. The owner closes
//!   and reopens it and applies the same submissions again, which is safe
//!   because every change is idempotent to replay (an identity answer is
//!   dropped, and its work leased again when the lease lapses); after
//!   `max_consecutive_failures` it gives up through `on_fatal`.
//!
//! Lock order: `store_lock` before `queue_lock`; the other locks are leaves.

const std = @import("std");
const store_mod = @import("../store/root.zig");
const log_route = @import("../log_route.zig");
const handle_policy = @import("handle_policy.zig");
const authority = @import("authority_score.zig");
const profile = @import("profile.zig");
const Io = std.Io;
const Store = store_mod.Store;
const Change = store_mod.Change;
const change = store_mod.change;
const keys = store_mod.keys;
const maintain = store_mod.maintain;
const scan = store_mod.scan;

const log = std.log.scoped(.store_owner);
const progress = std.log.scoped(log_route.flush_scope);

/// How many milliseconds one turn waits for readers at most, so a steady
/// stream of them cannot stop the owner.
const max_yields = 5;

pub const Clock = struct {
    context: ?*anyopaque = null,
    seconds: *const fn (context: ?*anyopaque, io: Io) u64 = wall,

    fn wall(_: ?*anyopaque, io: Io) u64 {
        return @intCast(@divFloor(Io.Timestamp.now(io, .real).nanoseconds, std.time.ns_per_s));
    }
};

/// The store's own maintenance step, replaceable so a test can report a stall.
pub const Maintenance = struct {
    context: ?*anyopaque = null,
    step: *const fn (context: ?*anyopaque, store: *Store) anyerror!maintain.Pressure = storeStep,

    fn storeStep(_: ?*anyopaque, store: *Store) anyerror!maintain.Pressure {
        return store.maintainStep();
    }
};

pub const Stage = enum { commit, housekeeping };

pub const DormantState = enum { off, running, done };

/// The dormant sweep's rule: a live account with no override that shows no
/// sign of ever doing anything (no profile field, no posts, follows or
/// followers) and was last stamped active within `[from, to]`, in seconds.
/// An empty record says nothing about an account whose profile was never
/// fetched, so a match also needs a fetch that settled after that activity.
/// The store created such accounts from `#identity` events alone until
/// 2026-12-03; `from` and `to` bound when that happened. With `apply` false
/// the sweep only counts.
pub const Dormant = struct {
    /// When both slots had stopped stamping activity from `#identity`. Any
    /// later stamp is something the account did, so no window may pass it.
    pub const latest_to = 1_796_332_800;

    from: u64,
    to: u64,
    apply: bool = false,
    /// Actor records one step examines, and how far the index bridge may
    /// fall behind before a removing sweep waits for it.
    scan: usize = 2000,
    max_lag: u64 = 200_000,

    pub fn matches(self: Dormant, actor: store_mod.Actor) bool {
        return actor.live() and actor.override == .none and !actor.holdsProfile() and
            actor.posts_count == 0 and actor.follows_count == 0 and actor.followers_count == 0 and
            actor.last_activity_at >= self.from and actor.last_activity_at <= self.to and fetchedSince(actor);
    }

    /// Whether the counts and profile fields come from a fetch that followed
    /// everything the account is known to have done. A stamp stands for up to
    /// `activity_interval` of activity. A PDS holds no counts, so its answer
    /// does not show that there are none.
    fn fetchedSince(actor: store_mod.Actor) bool {
        return actor.profile_source != .pds and
            actor.profile_checked_at > actor.last_activity_at +| store_mod.change.activity_interval;
    }
};

/// The reverify sweep's rule: a live account holding a handle other than
/// `handle.invalid` whose identity this store has not resolved since
/// `before` (seconds) and is not already queued. The stores were loaded from
/// the old system's handles, which came from PLC `alsoKnownAs` unverified; an
/// account that never acts again is never resolved, so a spam DID keeps a
/// handle it claimed and does not own. Unless `all`, only an account with no
/// profile field matches, which is where those rows are. With `apply` false
/// the sweep only counts.
pub const Reverify = struct {
    before: u64,
    all: bool = false,
    apply: bool = false,
    /// Actor records one step examines, and how many identity entries may
    /// be due before a queueing sweep waits for the resolver.
    scan: usize = 2000,
    max_backlog: usize = 1000,

    pub fn matches(self: Reverify, actor: store_mod.Actor) bool {
        return actor.live() and actor.handle.len > 0 and !std.ascii.eqlIgnoreCase(actor.handle, handle_policy.invalid_handle) and
            actor.identity_due == 0 and actor.identity_resolved_at < self.before and
            (self.all or !actor.holdsProfile());
    }
};

/// The refetch sweep's rule: a live account that `pick` picks, whose profile
/// was last checked before `before` (seconds) and which is not already queued
/// for a refresh. A match is fetched again, never changed here. A fetch moves
/// the check time, so a second walk passes over what the first one settled.
/// With `apply` false the sweep only counts.
pub const Refetch = struct {
    pick: Pick,
    before: u64,
    apply: bool = false,
    /// Actor records one step examines, and how many refreshes may be due
    /// before a queueing sweep waits. An active account's refresh waits
    /// behind what is due, so this is kept small.
    scan: usize = 2000,
    max_backlog: usize = 200,

    pub const Pick = enum {
        /// Its display name is its handle. Bluesky's app writes a new
        /// account's handle as its display name and blanks it when signup
        /// finishes; until 2026-11-20 the store kept the handle. Some
        /// accounts do use their handle as their name.
        handle_names,
        /// It is hosted off Bluesky and no override hides it. The label
        /// stream was followed from 2026-11-01, and a label for an account
        /// the store did not hold yet was dropped, so a takedown can be
        /// missing. The refresh asks the labeler (`enrich.zig`).
        off_bluesky,
    };

    pub fn matches(self: Refetch, actor: store_mod.Actor) bool {
        if (!actor.live() or actor.refresh_due != 0 or actor.profile_checked_at >= self.before) return false;
        return switch (self.pick) {
            .handle_names => actor.display_name.len > 0 and std.ascii.eqlIgnoreCase(actor.display_name, actor.handle),
            .off_bluesky => actor.override != .hide and store_mod.moderation.offBluesky(actor.pds),
        };
    }
};

/// Called around every commit and housekeeping pass, for tests that need to
/// know what a process was doing when it died.
pub const Trace = struct {
    context: ?*anyopaque = null,
    call: *const fn (context: ?*anyopaque, stage: Stage, edge: maintain.Edge) void,
};

pub const Options = struct {
    store: store_mod.Options = .{},
    clock: Clock = .{},
    maintenance: Maintenance = .{},
    trace: ?Trace = null,
    /// Called when the store cannot be made to commit. Production logs the
    /// error and exits for a restart; the owner stops if this returns.
    on_fatal: *const fn () void = noFatal,
    /// Called once a `health_seconds`, after the snapshot is refreshed.
    on_heartbeat: ?*const fn (owner: *Owner) void = null,

    /// Queued changes above which `post` blocks.
    max_queued_changes: usize = 4000,
    /// Changes one commit may carry. At least one submission is always taken.
    max_commit_changes: usize = 2000,
    /// How long an idle owner waits for a submission before housekeeping.
    idle_wait_ms: u64 = 200,
    max_consecutive_failures: u32 = 5,

    /// Run the dormant sweep with this rule. Null is off.
    dormant: ?Dormant = null,
    /// Run the reverify sweep with this rule. Null is off.
    reverify: ?Reverify = null,
    /// Run the refetch sweep with this rule. Null is off.
    refetch: ?Refetch = null,
    /// Tombstones older than this are pruned; the Worker's cron keeps 7 days.
    tombstone_retention_seconds: u64 = 7 * 86_400,
    prune_seconds: u64 = 60,
    prune_limit: usize = 500,
    /// Label keys examined by one step of the expiry pass.
    expiry_seconds: u64 = 10,
    expiry_scan: usize = 2000,
    /// Handle keys examined by one step of a domain sweep.
    sweep_scan: usize = 5000,
    /// Actor records one step of the rescore pass examines, and how far the
    /// change log may run ahead of the index bridge before the pass waits
    /// for it: a pass changes nearly every actor, faster than the index
    /// takes them.
    rescore_scan: usize = 2000,
    rescore_max_lag: u64 = 200_000,
    /// Run the rescore pass when the stored scores are behind. Off unless
    /// the role turns it on, so a test's seeded scores stay as written.
    rescore: bool = false,
    /// Run the pass that brings older actor records to the format the store
    /// writes, `reencode_scan` records a step. Off unless asked for, as above.
    reencode: bool = false,
    reencode_scan: usize = 1000,
    trim_seconds: u64 = 60,
    trim_limit: usize = 10_000,
    /// Change-log entries kept when no consumer has reported a position.
    retain_without_consumer: u64 = 1_000_000,
    /// Entries kept at most: a consumer further behind is told to resync.
    retain_at_most: u64 = 20_000_000,
    health_seconds: u64 = 60,
    /// How long after it opens the store the owner only commits and
    /// maintains: pruning, the expiry pass, trimming and health refresh all wait this long, so a restart reaches its first
    /// commits without a range scan in front of them. 0, the default,
    /// starts them on the first turn: the role sets it.
    startup_seconds: u64 = 0,
    fn noFatal() void {}
};

pub const Summary = struct {
    applied: u32 = 0,
    changed: u32 = 0,
    created: u32 = 0,
    /// Changes the key layout could not hold; they were skipped.
    rejected: u32 = 0,
    /// What the enrichments did about handles their sources reported.
    handles: std.EnumArray(change.HandleVerdict, u32) = .initFill(0),
};

pub const Error = error{OwnerStopped};

/// A batch of changes from one producer, with the cursor that covers it.
pub const Submission = struct {
    gpa: std.mem.Allocator,
    /// Owns the changes and, after the commit, `jobs`.
    arena: std.heap.ArenaAllocator,
    changes: []const Change = &.{},
    cursor: ?change.CursorUpdate = null,
    /// Identity jobs an `identity_lease` change in this submission leased.
    jobs: []const change.Job = &.{},
    /// Refreshes a `refresh_lease` change in this submission leased.
    refresh_jobs: []const change.RefreshJob = &.{},
    summary: Summary = .{},
    waited: bool = false,
    failed: bool = false,
    done: Io.Event = .unset,

    pub fn create(gpa: std.mem.Allocator) !*Submission {
        const self = try gpa.create(Submission);
        self.* = .{ .gpa = gpa, .arena = .init(gpa) };
        return self;
    }

    pub fn destroy(self: *Submission) void {
        const gpa = self.gpa;
        self.arena.deinit();
        gpa.destroy(self);
    }
};

pub const Counters = struct {
    commits: std.atomic.Value(u64) = .init(0),
    submissions: std.atomic.Value(u64) = .init(0),
    changes_applied: std.atomic.Value(u64) = .init(0),
    changes_rejected: std.atomic.Value(u64) = .init(0),
    actors_changed: std.atomic.Value(u64) = .init(0),
    /// New actor records since this process started.
    actors_created: std.atomic.Value(u64) = .init(0),
    /// Live actors that became deleted or deactivated.
    actors_gone: std.atomic.Value(u64) = .init(0),
    /// Gone actors that became live again.
    actors_reactivated: std.atomic.Value(u64) = .init(0),
    tombstones_pruned: std.atomic.Value(u64) = .init(0),
    hidden_refreshed: std.atomic.Value(u64) = .init(0),
    /// Actors the rescore pass examined, and those whose score it changed.
    rescore_examined: std.atomic.Value(u64) = .init(0),
    rescore_changed: std.atomic.Value(u64) = .init(0),
    /// Actor records the rewrite pass read since this process started, and
    /// those it wrote again.
    reencode_examined: std.atomic.Value(u64) = .init(0),
    reencode_rewritten: std.atomic.Value(u64) = .init(0),
    /// Those that did not decode, which the pass leaves alone.
    reencode_unreadable: std.atomic.Value(u64) = .init(0),
    /// Actors the dormant sweep examined, those its rule matched and those
    /// it removed.
    dormant_examined: std.atomic.Value(u64) = .init(0),
    dormant_matched: std.atomic.Value(u64) = .init(0),
    dormant_removed: std.atomic.Value(u64) = .init(0),
    /// Actors the reverify sweep examined, those its rule matched, how many
    /// of those hold no profile field, and those it queued for resolution.
    reverify_examined: std.atomic.Value(u64) = .init(0),
    reverify_matched: std.atomic.Value(u64) = .init(0),
    reverify_no_profile: std.atomic.Value(u64) = .init(0),
    reverify_queued: std.atomic.Value(u64) = .init(0),
    /// Actors the refetch sweep examined, those its rule matched and those it
    /// queued for a profile refresh.
    refetch_examined: std.atomic.Value(u64) = .init(0),
    refetch_matched: std.atomic.Value(u64) = .init(0),
    refetch_queued: std.atomic.Value(u64) = .init(0),
    expiry_passes: std.atomic.Value(u64) = .init(0),
    domain_sweeps: std.atomic.Value(u64) = .init(0),
    changes_trimmed: std.atomic.Value(u64) = .init(0),
    reopens: std.atomic.Value(u64) = .init(0),
    /// Turns the owner spent relieving a stall instead of committing.
    stall_turns: std.atomic.Value(u64) = .init(0),
    stalled: std.atomic.Value(bool) = .init(false),
    /// Times a producer found the queue full, and how long it waited.
    posts_blocked: std.atomic.Value(u64) = .init(0),
    posts_blocked_ms: std.atomic.Value(u64) = .init(0),
    queued_changes: std.atomic.Value(usize) = .init(0),
    last_commit_at: std.atomic.Value(u64) = .init(0),
    /// Unix seconds of the owner's last completed turn.
    last_turn_at: std.atomic.Value(u64) = .init(0),
};

pub const Consumer = struct {
    name: []const u8,
    position: u64,
    seen_at: u64,
};

/// What `/health` and the heartbeat report about the store, as of `taken_at`.
/// Refreshed by the owner, so reading it never waits on the store.
pub const Health = struct {
    /// 0 until the first refresh. Queue and filesystem totals remain unknown;
    /// health reads cursors and maintained storage metadata.
    taken_at: u64 = 0,
    cursors: store_mod.read.Cursors = .{},
    plc_cursor: [change.max_cursor_bytes]u8 = undefined,
    plc_cursor_len: usize = 0,
    identity_pending: ?u64 = null,
    identity_due: ?u64 = null,
    refresh_pending: ?u64 = null,
    /// Refresh entries due now; the rest of `refresh_pending` is leased.
    refresh_due: ?u64 = null,
    /// `Store.refreshDueSince` and `Store.refresh_flow`.
    refresh_due_since: store_mod.RefreshBehind = .{},
    refresh_flow: store_mod.RefreshFlow = .{},
    /// A rescore pass is under way; `cursors.score_version` is the version
    /// every stored score follows.
    rescore_running: bool = false,
    /// The same for the rewrite pass and `cursors.actor_format`.
    reencode_running: bool = false,
    dormant: DormantState = .off,
    reverify: DormantState = .off,
    refetch: DormantState = .off,
    tombstones: ?u64 = null,
    /// Legacy field; observational queue enumeration is disabled.
    counts_capped: bool = false,
    maintenance: ?maintain.Stats = null,
    disk: ?maintain.Disk = null,

    pub fn plc(self: *const Health) ?[]const u8 {
        return if (self.plc_cursor_len == 0) null else self.plc_cursor[0..self.plc_cursor_len];
    }
};

const max_consumers = 8;
const max_consumer_name = 32;

const ConsumerSlot = struct {
    name: [max_consumer_name]u8 = undefined,
    len: usize = 0,
    position: u64 = 0,
    seen_at: u64 = 0,
};

const SweepJob = struct {
    domain: []const u8,
    sweep: Store.Sweep = .{},
};

pub const Owner = struct {
    gpa: std.mem.Allocator,
    io: Io,
    root: Io.Dir,
    path: []const u8,
    options: Options,

    /// Shared by the writer and by every reader opened with this owner's
    /// layout, which close first.
    tables: store_mod.engine.Tables,
    store_lock: Io.Mutex = .init,
    store: *Store,
    opened: bool = true,
    /// Readers in `acquire` without the lock yet.
    readers_waiting: std.atomic.Value(u32) = .init(0),

    queue_lock: Io.Mutex = .init,
    queue_changed: Io.Condition = .init,
    queue: std.ArrayList(*Submission) = .empty,
    queued_changes: usize = 0,
    stopped: bool = false,

    counters: Counters = .{},
    failures: u32 = 0,
    group: std.ArrayList(*Submission) = .empty,
    scratch: std.heap.ArenaAllocator,
    sweeps: std.ArrayList(SweepJob) = .empty,
    noted_domains: std.ArrayList([]const u8) = .empty,
    expiry: scan.Position = .{},
    /// The rescore pass: unknown until the first step reads the store's
    /// score version, then running until it reaches the end of the actors.
    rescore: enum { unknown, running, done } = .unknown,
    rescore_position: scan.Position = .{},
    /// The rewrite pass, in the same way.
    reencode: enum { unknown, running, done } = .unknown,
    reencode_position: scan.Position = .{},
    reencode_logged: u64 = 0,
    dormant: DormantState = .off,
    dormant_position: scan.Position = .{},
    dormant_logged: u64 = 0,
    reverify: DormantState = .off,
    reverify_position: scan.Position = .{},
    reverify_logged: u64 = 0,
    refetch: DormantState = .off,
    refetch_position: scan.Position = .{},
    refetch_logged: u64 = 0,
    next_prune: u64 = 0,
    next_expiry: u64 = 0,
    next_trim: u64 = 0,
    next_health: u64 = 0,

    health_lock: Io.Mutex = .init,
    health_snapshot: Health = .{},
    consumers: [max_consumers]ConsumerSlot = @splat(.{}),
    consumer_count: usize = 0,

    pub fn open(gpa: std.mem.Allocator, io: Io, root: Io.Dir, path: []const u8, options: Options) !*Owner {
        const self = try gpa.create(Owner);
        errdefer gpa.destroy(self);
        self.* = .{ .gpa = gpa, .io = io, .root = root, .path = path, .options = options, .tables = .init(gpa, io), .store = undefined, .scratch = .init(gpa) };
        errdefer self.tables.deinit();
        self.options.store.layout.tables = &self.tables;
        const store = try Store.open(gpa, io, root, path, self.options.store);
        errdefer store.close();
        self.store = store;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        if ((try store.cursors(arena.allocator())).bridge) |position| self.noteConsumer("bridge", position);
        const at = self.now();
        const first = at + options.startup_seconds;
        self.next_prune = first;
        self.next_expiry = first;
        self.next_trim = first;
        self.next_health = first;
        errdefer {
            self.dropSweeps();
            self.sweeps.deinit(gpa);
        }
        try self.resumeSweeps();
        var opened: Health = .{};
        try self.readState(&opened);
        self.health_snapshot = opened;
        self.counters.last_turn_at.store(at, .monotonic);
        return self;
    }

    /// Stop first, and join whatever runs `run`.
    pub fn close(self: *Owner) void {
        self.failQueued();
        if (self.opened) self.store.close();
        self.tables.deinit();
        self.dropSweeps();
        self.sweeps.deinit(self.gpa);
        for (self.noted_domains.items) |domain| self.gpa.free(domain);
        self.noted_domains.deinit(self.gpa);
        self.expiry.deinit(self.gpa);
        self.rescore_position.deinit(self.gpa);
        self.reencode_position.deinit(self.gpa);
        self.dormant_position.deinit(self.gpa);
        self.reverify_position.deinit(self.gpa);
        self.refetch_position.deinit(self.gpa);
        self.queue.deinit(self.gpa);
        self.group.deinit(self.gpa);
        self.scratch.deinit();
        self.gpa.destroy(self);
    }

    pub fn now(self: *const Owner) u64 {
        return self.options.clock.seconds(self.options.clock.context, self.io);
    }

    // -- producers --

    /// Hand a submission to the owner, which frees it after its commit.
    /// Blocks while the queue is full, setting `blocked` before it waits;
    /// the caller clears it. On error the caller still owns the submission.
    pub fn post(self: *Owner, submission: *Submission, blocked: ?*std.atomic.Value(bool)) Error!void {
        self.queue_lock.lockUncancelable(self.io);
        defer self.queue_lock.unlock(self.io);
        if (self.queued_changes >= self.options.max_queued_changes and !self.stopped) {
            const started = Io.Timestamp.now(self.io, .awake);
            _ = self.counters.posts_blocked.fetchAdd(1, .monotonic);
            if (blocked) |flag| flag.store(true, .monotonic);
            while (self.queued_changes >= self.options.max_queued_changes and !self.stopped) {
                self.queue_changed.waitUncancelable(self.io, &self.queue_lock);
            }
            const waited = Io.Timestamp.now(self.io, .awake).nanoseconds - started.nanoseconds;
            _ = self.counters.posts_blocked_ms.fetchAdd(@intCast(@divFloor(@max(waited, 0), std.time.ns_per_ms)), .monotonic);
        }
        if (self.stopped) return error.OwnerStopped;
        self.queue.append(self.gpa, submission) catch return error.OwnerStopped;
        self.queued_changes += @max(submission.changes.len, 1);
        self.counters.queued_changes.store(self.queued_changes, .monotonic);
        self.queue_changed.broadcast(self.io);
    }

    /// `post` for a producer that must not wait: false when the queue is
    /// full, and the caller still owns the submission.
    pub fn offer(self: *Owner, submission: *Submission) Error!bool {
        self.queue_lock.lockUncancelable(self.io);
        defer self.queue_lock.unlock(self.io);
        if (self.stopped) return error.OwnerStopped;
        if (self.queued_changes >= self.options.max_queued_changes) return false;
        self.queue.append(self.gpa, submission) catch return error.OwnerStopped;
        self.queued_changes += @max(submission.changes.len, 1);
        self.counters.queued_changes.store(self.queued_changes, .monotonic);
        self.queue_changed.broadcast(self.io);
        return true;
    }

    /// Hand a submission over and wait for its commit. The caller keeps the
    /// submission and reads `summary` and `jobs` from it.
    pub fn call(self: *Owner, submission: *Submission) Error!void {
        submission.waited = true;
        submission.done.reset();
        try self.post(submission, null);
        submission.done.waitUncancelable(self.io);
        if (submission.failed) return error.OwnerStopped;
    }

    // -- readers --

    /// The store, for reading only, until `release`. Blocks the owner, so
    /// read and let go. `error.StoreBroken` while the store is reopened.
    pub fn acquire(self: *Owner) !*Store {
        _ = self.readers_waiting.fetchAdd(1, .monotonic);
        self.store_lock.lockUncancelable(self.io);
        _ = self.readers_waiting.fetchSub(1, .monotonic);
        if (!self.opened) {
            self.store_lock.unlock(self.io);
            return error.StoreBroken;
        }
        return self.store;
    }

    pub fn release(self: *Owner) void {
        self.store_lock.unlock(self.io);
    }

    pub fn health(self: *Owner) Health {
        self.health_lock.lockUncancelable(self.io);
        defer self.health_lock.unlock(self.io);
        return self.health_snapshot;
    }

    /// Record how far a change-log consumer has read. The log is trimmed
    /// below the lowest position reported.
    pub fn noteConsumer(self: *Owner, name: []const u8, position: u64) void {
        self.health_lock.lockUncancelable(self.io);
        defer self.health_lock.unlock(self.io);
        const short = name[0..@min(name.len, max_consumer_name)];
        const slot = for (self.consumers[0..self.consumer_count]) |*slot| {
            if (std.mem.eql(u8, slot.name[0..slot.len], short)) break slot;
        } else blk: {
            if (self.consumer_count == max_consumers) return;
            const slot = &self.consumers[self.consumer_count];
            self.consumer_count += 1;
            @memcpy(slot.name[0..short.len], short);
            slot.len = short.len;
            break :blk slot;
        };
        slot.position = position;
        slot.seen_at = self.now();
    }

    /// Consumers in `out`, borrowed names valid while the owner lives.
    pub fn consumerList(self: *Owner, out: *[max_consumers]Consumer) []const Consumer {
        self.health_lock.lockUncancelable(self.io);
        defer self.health_lock.unlock(self.io);
        for (self.consumers[0..self.consumer_count], out[0..self.consumer_count]) |*slot, *one| {
            one.* = .{ .name = slot.name[0..slot.len], .position = slot.position, .seen_at = slot.seen_at };
        }
        return out[0..self.consumer_count];
    }

    // -- the owner's thread --

    pub fn run(self: *Owner) void {
        while (!self.isStopped()) _ = self.turn(self.options.idle_wait_ms);
    }

    pub fn stop(self: *Owner) void {
        self.queue_lock.lockUncancelable(self.io);
        self.stopped = true;
        self.queue_lock.unlock(self.io);
        self.queue_changed.broadcast(self.io);
    }

    pub fn isStopped(self: *Owner) bool {
        self.queue_lock.lockUncancelable(self.io);
        defer self.queue_lock.unlock(self.io);
        return self.stopped;
    }

    /// Called without `store_lock`, before the owner takes it. The lock is
    /// not fair, and an owner with work queued wants it back at once, so a
    /// reader woken by the last unlock would lose it turn after turn.
    fn yieldToReaders(self: *Owner) void {
        for (0..max_yields) |_| {
            if (self.readers_waiting.load(.monotonic) == 0) return;
            self.io.sleep(.fromMilliseconds(1), .awake) catch return;
        }
    }

    /// One turn: commit what is queued, unless the store is stalled, then
    /// housekeeping. Returns how many submissions were committed.
    pub fn turn(self: *Owner, wait_ms: u64) usize {
        const stalled = self.counters.stalled.load(.monotonic);
        if (stalled) {
            _ = self.counters.stall_turns.fetchAdd(1, .monotonic);
        } else self.take(wait_ms);

        self.yieldToReaders();
        self.store_lock.lockUncancelable(self.io);
        defer self.store_lock.unlock(self.io);
        const taken = self.group.items.len;
        while (true) {
            self.work(stalled) catch |err| {
                if (!self.recover(err)) return 0;
                continue;
            };
            break;
        }
        self.counters.last_turn_at.store(self.now(), .monotonic);
        return taken;
    }

    fn take(self: *Owner, wait_ms: u64) void {
        self.queue_lock.lockUncancelable(self.io);
        defer self.queue_lock.unlock(self.io);
        if (self.queue.items.len == 0 and wait_ms > 0 and !self.stopped) {
            self.queue_changed.waitTimeout(self.io, &self.queue_lock, .{ .duration = .{ .raw = .fromMilliseconds(@intCast(wait_ms)), .clock = .awake } }) catch {};
        }
        var changes: usize = 0;
        var count: usize = 0;
        for (self.queue.items) |submission| {
            const size = @max(submission.changes.len, 1);
            if (count > 0 and changes + size > self.options.max_commit_changes) break;
            changes += size;
            count += 1;
        }
        if (count == 0) return;
        self.group.appendSlice(self.gpa, self.queue.items[0..count]) catch return;
        self.queue.replaceRangeAssumeCapacity(0, count, &.{});
        self.queued_changes -= changes;
        self.counters.queued_changes.store(self.queued_changes, .monotonic);
        self.queue_changed.broadcast(self.io);
    }

    fn work(self: *Owner, stalled: bool) !void {
        if (!self.opened) try self.reopen();
        if (self.group.items.len > 0) {
            try self.commitGroup();
            self.settleGroup(false);
        }
        self.mark(.housekeeping, .begin);
        defer self.mark(.housekeeping, .end);
        const pressure = try self.options.maintenance.step(self.options.maintenance.context, self.store);
        self.counters.stalled.store(pressure == .stalled, .monotonic);
        self.failures = 0;
        if (pressure == .stalled or stalled) return;
        const at = self.now();
        if (self.sweeps.items.len > 0) try self.sweepStep(at);
        if (self.options.rescore and self.rescore != .done) try self.rescoreStep(at);
        if (self.options.reencode and self.reencode != .done) try self.reencodeStep(at);
        if (self.options.dormant) |rule| if (self.dormant != .done) try self.dormantStep(at, rule);
        if (self.options.reverify) |rule| if (self.reverify != .done) try self.reverifyStep(at, rule);
        if (self.options.refetch) |rule| if (self.refetch != .done) try self.refetchStep(at, rule);
        if (at >= self.next_prune) {
            try self.prune(at);
            self.next_prune = at + self.options.prune_seconds;
        }
        if (at >= self.next_expiry) {
            try self.expiryStep(at);
            self.next_expiry = at + self.options.expiry_seconds;
        }
        if (at >= self.next_trim) {
            try self.trim();
            self.next_trim = at + self.options.trim_seconds;
        }
        if (at >= self.next_health) {
            try self.refreshHealth(at);
            self.next_health = at + self.options.health_seconds;
            if (self.options.on_heartbeat) |beat| beat(self);
        }
    }

    fn mark(self: *Owner, stage: Stage, edge: maintain.Edge) void {
        if (self.options.trace) |trace| trace.call(trace.context, stage, edge);
    }

    fn commitGroup(self: *Owner) !void {
        const store = self.store;
        const at = self.now();
        _ = self.scratch.reset(.retain_capacity);
        for (self.noted_domains.items) |domain| self.gpa.free(domain);
        self.noted_domains.clearRetainingCapacity();

        var total: Summary = .{};
        var gone: u64 = 0;
        var reactivated: u64 = 0;
        var pruned: u64 = 0;
        var refreshed: u64 = 0;

        const batch = try store.begin(at);
        errdefer batch.abort();
        for (self.group.items) |submission| {
            submission.summary = .{};
            submission.jobs = &.{};
            submission.refresh_jobs = &.{};
            const jobs_before = batch.leased().len;
            const refresh_before = batch.refreshLeased().len;
            for (submission.changes) |one| {
                const was_live = switch (one) {
                    .gone => |c| if (store.actor(self.scratch.allocator(), c.did) catch null) |actor| actor.live() else false,
                    else => false,
                };
                const outcome = batch.apply(one) catch |err| switch (err) {
                    error.InvalidChange => {
                        submission.summary.rejected += 1;
                        log.warn("a {t} change was refused by the key layout", .{one});
                        continue;
                    },
                    else => return err,
                };
                submission.summary.applied += @intFromBool(outcome.applied);
                submission.summary.changed += @intCast(outcome.changed);
                submission.summary.created += @intFromBool(outcome.created);
                submission.summary.handles.getPtr(outcome.handle).* += 1;
                switch (one) {
                    .gone => gone += @intFromBool(was_live and outcome.changed > 0),
                    .reactivated => reactivated += @intFromBool(!outcome.created and outcome.changed > 0),
                    .tombstones_pruned => pruned += outcome.changed,
                    .hidden_refreshed => refreshed += outcome.changed,
                    .domain_blocked => |c| try self.noteDomain(batch, c.domain),
                    .domain_unblocked => |name| try self.noteDomain(batch, name),
                    else => {},
                }
            }
            if (submission.cursor) |update| try batch.setCursor(update);
            const leased = batch.leased()[jobs_before..];
            if (leased.len > 0) {
                const arena = submission.arena.allocator();
                const jobs = try arena.alloc(change.Job, leased.len);
                for (jobs, leased) |*job, source| {
                    job.* = source;
                    job.did = try arena.dupe(u8, source.did);
                }
                submission.jobs = jobs;
            }
            const refreshes = batch.refreshLeased()[refresh_before..];
            if (refreshes.len > 0) {
                const arena = submission.arena.allocator();
                const jobs = try arena.alloc(change.RefreshJob, refreshes.len);
                for (jobs, refreshes) |*job, source| {
                    job.* = source;
                    job.did = try arena.dupe(u8, source.did);
                    job.handle = try arena.dupe(u8, source.handle);
                    job.pds = try arena.dupe(u8, source.pds);
                }
                submission.refresh_jobs = jobs;
            }
            total.applied += submission.summary.applied;
            total.changed += submission.summary.changed;
            total.created += submission.summary.created;
            total.rejected += submission.summary.rejected;
        }
        self.mark(.commit, .begin);
        try batch.commit();
        self.mark(.commit, .end);

        const c = &self.counters;
        _ = c.commits.fetchAdd(1, .monotonic);
        _ = c.submissions.fetchAdd(self.group.items.len, .monotonic);
        _ = c.changes_applied.fetchAdd(total.applied, .monotonic);
        _ = c.changes_rejected.fetchAdd(total.rejected, .monotonic);
        _ = c.actors_changed.fetchAdd(total.changed, .monotonic);
        _ = c.actors_created.fetchAdd(total.created, .monotonic);
        _ = c.actors_gone.fetchAdd(gone, .monotonic);
        _ = c.actors_reactivated.fetchAdd(reactivated, .monotonic);
        _ = c.tombstones_pruned.fetchAdd(pruned, .monotonic);
        _ = c.hidden_refreshed.fetchAdd(refreshed, .monotonic);
        c.last_commit_at.store(at, .monotonic);
        if (total.applied > 0) progress.info("+{d} changes in {d} batches: {d} actors changed, {d} new, {d} refused; {d} queued", .{
            total.applied, self.group.items.len, total.changed, total.created, total.rejected, self.counters.queued_changes.load(.monotonic),
        });

        for (self.noted_domains.items) |domain| {
            defer self.gpa.free(domain);
            self.sweepFromStart(domain) catch |err| log.warn("the sweep of {s} could not be queued ({s}); it stays owed and starts with the next open", .{ domain, @errorName(err) });
        }
        self.noted_domains.clearRetainingCapacity();
    }

    /// A domain whose block this commit changes: mark its sweep as owed in
    /// the commit, and remember to start it once the commit has landed.
    fn noteDomain(self: *Owner, batch: *store_mod.Batch, domain: []const u8) !void {
        try batch.oweSweep(domain);
        const owned = try std.ascii.allocLowerString(self.gpa, domain);
        errdefer self.gpa.free(owned);
        try self.noted_domains.append(self.gpa, owned);
    }

    /// Sweep `domain` from the top of the handle range. A sweep already
    /// queued or under way for it starts over: what it has passed was
    /// brought in line with a policy that has since changed.
    fn sweepFromStart(self: *Owner, domain: []const u8) !void {
        for (self.sweeps.items) |*job| {
            if (!std.mem.eql(u8, job.domain, domain)) continue;
            job.sweep.deinit(self.gpa);
            job.sweep = .{};
            return;
        }
        const owned = try self.gpa.dupe(u8, domain);
        errdefer self.gpa.free(owned);
        try self.sweeps.append(self.gpa, .{ .domain = owned });
    }

    fn dropSweeps(self: *Owner) void {
        for (self.sweeps.items) |*job| {
            job.sweep.deinit(self.gpa);
            self.gpa.free(job.domain);
        }
        self.sweeps.clearRetainingCapacity();
    }

    /// Queue, from the top, the sweep of every domain the store says is
    /// owed: after an open, the ones an earlier process did not finish;
    /// after a reopen, also the ones in memory, whose positions may be
    /// past what the failed commit left durable.
    fn resumeSweeps(self: *Owner) !void {
        self.dropSweeps();
        var arena: std.heap.ArenaAllocator = .init(self.gpa);
        defer arena.deinit();
        for (try self.store.owedSweeps(arena.allocator())) |domain| try self.sweepFromStart(domain);
        if (self.sweeps.items.len > 0) log.info("{d} domain sweeps are owed and start again from the top", .{self.sweeps.items.len});
    }

    /// Wake or free every submission of the group just committed or abandoned.
    fn settleGroup(self: *Owner, failed: bool) void {
        for (self.group.items) |submission| {
            if (submission.waited) {
                submission.failed = failed;
                submission.done.set(self.io);
            } else submission.destroy();
        }
        self.group.clearRetainingCapacity();
    }

    /// After a failed commit or step: reopen the store so the next attempt
    /// starts from what is durable. False when the owner has given up.
    fn recover(self: *Owner, err: anyerror) bool {
        self.failures += 1;
        _ = self.counters.reopens.fetchAdd(1, .monotonic);
        log.warn("store write failed ({s}), reopening (failure {d} of {d})", .{ @errorName(err), self.failures, self.options.max_consecutive_failures });
        if (self.failures < self.options.max_consecutive_failures) {
            if (self.reopen()) |_| return true else |reopen_err| return self.recover(reopen_err);
        }
        self.options.on_fatal();
        self.settleGroup(true);
        self.stop();
        self.failQueued();
        return false;
    }

    fn reopen(self: *Owner) !void {
        if (self.opened) {
            self.store.close();
            self.opened = false;
        }
        self.store = try self.openUnlocked();
        self.opened = true;
        try self.resumeSweeps();
    }

    /// Opening reads every table's metadata, so the lock is let go for it:
    /// readers find `opened` false and are refused instead of held.
    fn openUnlocked(self: *Owner) !*Store {
        self.store_lock.unlock(self.io);
        defer self.store_lock.lockUncancelable(self.io);
        self.yieldToReaders();
        return Store.open(self.gpa, self.io, self.root, self.path, self.options.store);
    }

    fn failQueued(self: *Owner) void {
        self.queue_lock.lockUncancelable(self.io);
        defer self.queue_lock.unlock(self.io);
        self.stopped = true;
        for (self.queue.items) |submission| {
            if (submission.waited) {
                submission.failed = true;
                submission.done.set(self.io);
            } else submission.destroy();
        }
        self.queue.clearRetainingCapacity();
        self.queued_changes = 0;
        self.counters.queued_changes.store(0, .monotonic);
        self.queue_changed.broadcast(self.io);
    }

    // -- housekeeping, on the owner's thread with `store_lock` held --

    fn sweepStep(self: *Owner, at: u64) !void {
        const job = &self.sweeps.items[0];
        try self.store.sweepDomain(&job.sweep, job.domain, at, self.options.sweep_scan);
        if (!job.sweep.done()) return;
        _ = self.counters.domain_sweeps.fetchAdd(1, .monotonic);
        _ = self.counters.hidden_refreshed.fetchAdd(job.sweep.changed, .monotonic);
        log.info("domain sweep of {s} done: {d} handles, {d} actors changed", .{ job.domain, job.sweep.scanned, job.sweep.changed });
        job.sweep.deinit(self.gpa);
        self.gpa.free(job.domain);
        _ = self.sweeps.orderedRemove(0);
    }

    fn prune(self: *Owner, at: u64) !void {
        if (at <= self.options.tombstone_retention_seconds) return;
        const outcome = try self.store.apply(at, .{ .tombstones_pruned = .{
            .before = at - self.options.tombstone_retention_seconds,
            .limit = self.options.prune_limit,
        } }, null);
        _ = self.counters.tombstones_pruned.fetchAdd(outcome.changed, .monotonic);
    }

    const Expired = struct {
        arena: std.mem.Allocator,
        now_ms: i128,
        dids: std.ArrayList([]const u8) = .empty,

        pub fn entry(self: *Expired, key: []const u8, value: []const u8) !void {
            const stored = try store_mod.record.StoredLabel.decode(value);
            if (stored.negated or stored.expires.len == 0) return;
            const at = store_mod.time.parseMs(stored.expires) orelse return;
            if (at > self.now_ms) return;
            const did = (try keys.parseLabel(key)).did;
            if (self.dids.items.len > 0 and std.mem.eql(u8, self.dids.items[self.dids.items.len - 1], did)) return;
            try self.dids.append(self.arena, try self.arena.dupe(u8, did));
        }
    };

    const Rescored = struct {
        arena: std.mem.Allocator,
        now_ms: i64,
        examined: u64 = 0,
        changed: std.ArrayList(change.QualitySet) = .empty,

        pub fn entry(self: *Rescored, key: []const u8, value: []const u8) !void {
            self.examined += 1;
            const actor = try store_mod.record.Actor.decode(self.arena, value);
            // 0 is the score of an actor no profile source has answered for
            if (actor.quality_score == 0) return;
            const score = authority.stored(authority.score(.{
                .followers = @floatFromInt(actor.followers_count),
                .follows = @floatFromInt(actor.follows_count),
                .created_ms = profile.dateMs(actor.created_at),
                .now_ms = self.now_ms,
            }));
            if (@as(u32, @bitCast(score)) == @as(u32, @bitCast(actor.quality_score))) return;
            const did = try self.arena.dupe(u8, try keys.parseActor(key));
            try self.changed.append(self.arena, .{ .did = did, .quality_score = score });
        }
    };

    /// One step of the pass that recomputes every stored quality score from
    /// the counts the actor holds, once, when the store's scores follow an
    /// older formula than `authority.version`. It walks the actor range
    /// `rescore_scan` records a step, writes only the scores that change,
    /// and stores its position in the same commit, so a restart resumes it.
    /// It waits while the index bridge is `rescore_max_lag` changes behind.
    fn rescoreStep(self: *Owner, at: u64) !void {
        _ = self.scratch.reset(.retain_capacity);
        const cursors = try self.store.cursors(self.scratch.allocator());
        const bounds = keys.Prefix.actor.bounds();
        if (self.rescore == .unknown) {
            if ((cursors.score_version orelse 1) >= authority.version) {
                self.rescore = .done;
                return;
            }
            try self.rescore_position.reset(self.gpa, cursors.rescore_next orelse &bounds[0]);
            self.rescore = .running;
            log.info("rescore pass to score version {d} {s}", .{ authority.version, if (cursors.rescore_next == null) "starts" else "resumes" });
        }
        if (cursors.bridge) |bridge| {
            if (cursors.next_change -| bridge > self.options.rescore_max_lag) return;
        }
        const batch = try self.store.begin(at);
        errdefer batch.abort();
        var found: Rescored = .{ .arena = self.scratch.allocator(), .now_ms = @intCast(at * 1000) };
        _ = try scan.run(self.gpa, self.store.db(), &self.rescore_position, &bounds[1], .{ .limit = self.options.rescore_scan }, &found);
        var changed: u64 = 0;
        for (found.changed.items) |c| changed += (try batch.apply(.{ .quality_set = c })).changed;
        try batch.setCursor(.{ .rescore = .{
            .version = authority.version,
            .next = if (self.rescore_position.done) "" else self.rescore_position.next.items,
        } });
        try batch.commit();
        _ = self.counters.rescore_examined.fetchAdd(found.examined, .monotonic);
        _ = self.counters.rescore_changed.fetchAdd(changed, .monotonic);
        if (self.rescore_position.done) {
            self.rescore = .done;
            log.info("rescore pass to score version {d} done", .{authority.version});
        }
    }

    /// One step of the pass that writes every actor record older than the
    /// store's format again, once. What each account holds stays the same, so
    /// the index hears nothing. It keeps no position: a restart walks again,
    /// past the records already written.
    fn reencodeStep(self: *Owner, at: u64) !void {
        const bounds = keys.Prefix.actor.bounds();
        const target: u64 = @backingInt(self.options.store.actor_format);
        if (self.reencode == .unknown) {
            _ = self.scratch.reset(.retain_capacity);
            if (((try self.store.cursors(self.scratch.allocator())).actor_format orelse 1) >= target) {
                self.reencode = .done;
                return;
            }
            try self.reencode_position.reset(self.gpa, &bounds[0]);
            self.reencode = .running;
            log.info("rewrite pass to record format {d} starts", .{target});
        }
        // a step that fails is walked again from the start of the range
        errdefer self.reencode = .unknown;
        const batch = try self.store.begin(at);
        errdefer batch.abort();
        const step = try batch.reencode(&self.reencode_position, self.options.reencode_scan);
        if (self.reencode_position.done) try batch.setCursor(.{ .actor_format = target });
        try batch.commit();
        const examined = self.counters.reencode_examined.fetchAdd(step.examined, .monotonic) + step.examined;
        const rewritten = self.counters.reencode_rewritten.fetchAdd(step.rewritten, .monotonic) + step.rewritten;
        const unreadable = self.counters.reencode_unreadable.fetchAdd(step.unreadable, .monotonic) + step.unreadable;
        if (self.reencode_position.done) {
            self.reencode = .done;
            log.info("rewrite pass to record format {d} done: {d} examined, {d} rewritten, {d} unreadable", .{ target, examined, rewritten, unreadable });
        } else if (examined - self.reencode_logged >= 500_000) {
            self.reencode_logged = examined;
            log.info("rewrite pass: {d} examined, {d} rewritten", .{ examined, rewritten });
        }
    }

    const DormantFound = struct {
        arena: std.mem.Allocator,
        rule: Dormant,
        examined: u64 = 0,
        dids: std.ArrayList([]const u8) = .empty,

        pub fn entry(self: *DormantFound, key: []const u8, value: []const u8) !void {
            self.examined += 1;
            const actor = try store_mod.record.Actor.decode(self.arena, value);
            if (!self.rule.matches(actor)) return;
            try self.dids.append(self.arena, try self.arena.dupe(u8, try keys.parseActor(key)));
        }
    };

    /// One step of the sweep that removes the accounts `rule` matches. It
    /// walks the actor range `rule.scan` records a step and forgets each
    /// match, so the account's next activity creates it again. Its position
    /// is not stored: after a restart it walks from the start, past what it
    /// already removed. A removing sweep waits while the index bridge is
    /// `rule.max_lag` changes behind.
    fn dormantStep(self: *Owner, at: u64, rule: Dormant) !void {
        _ = self.scratch.reset(.retain_capacity);
        const bounds = keys.Prefix.actor.bounds();
        if (self.dormant == .off) {
            try self.dormant_position.reset(self.gpa, &bounds[0]);
            self.dormant = .running;
            log.info("dormant sweep starts: last active {d} to {d}, {s}", .{ rule.from, rule.to, if (rule.apply) "removing" else "counting only" });
        }
        if (rule.apply) {
            const cursors = try self.store.cursors(self.scratch.allocator());
            if (cursors.bridge) |bridge| {
                if (cursors.next_change -| bridge > rule.max_lag) return;
            }
        }
        const batch = try self.store.begin(at);
        errdefer batch.abort();
        var found: DormantFound = .{ .arena = self.scratch.allocator(), .rule = rule };
        _ = try scan.run(self.gpa, self.store.db(), &self.dormant_position, &bounds[1], .{ .limit = rule.scan }, &found);
        var removed: u64 = 0;
        if (rule.apply) {
            for (found.dids.items) |did| removed += (try batch.apply(.{ .forgotten = did })).changed;
            try batch.commit();
        } else batch.abort();
        const c = &self.counters;
        const examined = c.dormant_examined.fetchAdd(found.examined, .monotonic) + found.examined;
        const matched = c.dormant_matched.fetchAdd(found.dids.items.len, .monotonic) + found.dids.items.len;
        const gone = c.dormant_removed.fetchAdd(removed, .monotonic) + removed;
        if (self.dormant_position.done) {
            self.dormant = .done;
            log.info("dormant sweep done: {d} examined, {d} matched, {d} removed", .{ examined, matched, gone });
        } else if (examined - self.dormant_logged >= 500_000) {
            self.dormant_logged = examined;
            log.info("dormant sweep: {d} examined, {d} matched, {d} removed", .{ examined, matched, gone });
        }
    }

    const ReverifyFound = struct {
        arena: std.mem.Allocator,
        rule: Reverify,
        examined: u64 = 0,
        no_profile: u64 = 0,
        dids: std.ArrayList([]const u8) = .empty,

        pub fn entry(self: *ReverifyFound, key: []const u8, value: []const u8) !void {
            self.examined += 1;
            const actor = try store_mod.record.Actor.decode(self.arena, value);
            if (!self.rule.matches(actor)) return;
            if (!actor.holdsProfile()) self.no_profile += 1;
            try self.dids.append(self.arena, try self.arena.dupe(u8, try keys.parseActor(key)));
        }
    };

    /// One step of the sweep that sends the accounts `rule` matches back
    /// through identity resolution, which alone writes handles: one that
    /// does not verify becomes `handle.invalid` and leaves search. It walks
    /// the actor range `rule.scan` records a step and keeps no position, so a
    /// restart walks again past what is already queued or resolved. A
    /// queueing sweep waits while `rule.max_backlog` identity entries are due.
    fn reverifyStep(self: *Owner, at: u64, rule: Reverify) !void {
        _ = self.scratch.reset(.retain_capacity);
        const bounds = keys.Prefix.actor.bounds();
        if (self.reverify == .off) {
            try self.reverify_position.reset(self.gpa, &bounds[0]);
            self.reverify = .running;
            log.info("reverify sweep starts: resolved before {d}, {s}, {s}", .{ rule.before, if (rule.all) "every account" else "accounts with no profile", if (rule.apply) "queueing" else "counting only" });
        }
        const batch = try self.store.begin(at);
        errdefer batch.abort();
        if (rule.apply and try batch.identityBacklog(rule.max_backlog) >= rule.max_backlog) {
            batch.abort();
            return;
        }
        var found: ReverifyFound = .{ .arena = self.scratch.allocator(), .rule = rule };
        _ = try scan.run(self.gpa, self.store.db(), &self.reverify_position, &bounds[1], .{ .limit = rule.scan }, &found);
        var queued: u64 = 0;
        if (rule.apply) {
            for (found.dids.items) |did| {
                if ((try batch.apply(.{ .identity_enqueue = .{ .did = did, .reason = .identity, .known_only = true } })).applied) queued += 1;
            }
            try batch.commit();
        } else batch.abort();
        const c = &self.counters;
        const examined = c.reverify_examined.fetchAdd(found.examined, .monotonic) + found.examined;
        const matched = c.reverify_matched.fetchAdd(found.dids.items.len, .monotonic) + found.dids.items.len;
        const no_profile = c.reverify_no_profile.fetchAdd(found.no_profile, .monotonic) + found.no_profile;
        const sent = c.reverify_queued.fetchAdd(queued, .monotonic) + queued;
        if (self.reverify_position.done) {
            self.reverify = .done;
            log.info("reverify sweep done: {d} examined, {d} matched ({d} with no profile), {d} queued", .{ examined, matched, no_profile, sent });
        } else if (examined - self.reverify_logged >= 500_000) {
            self.reverify_logged = examined;
            log.info("reverify sweep: {d} examined, {d} matched ({d} with no profile), {d} queued", .{ examined, matched, no_profile, sent });
        }
    }

    const RefetchFound = struct {
        arena: std.mem.Allocator,
        rule: Refetch,
        examined: u64 = 0,
        dids: std.ArrayList([]const u8) = .empty,

        pub fn entry(self: *RefetchFound, key: []const u8, value: []const u8) !void {
            self.examined += 1;
            const actor = try store_mod.record.Actor.decode(self.arena, value);
            if (!self.rule.matches(actor)) return;
            try self.dids.append(self.arena, try self.arena.dupe(u8, try keys.parseActor(key)));
        }
    };

    /// One step of the sweep that files the accounts `rule` matches in the
    /// refresh queue, where the enrichment loop fetches them at its own pace.
    /// It walks the actor range `rule.scan` records a step and keeps no
    /// position, so a restart walks again past what is already queued or
    /// checked. A queueing sweep waits while `rule.max_backlog` refreshes are
    /// due. A step that stages nothing ends in a commit, which writes nothing;
    /// an abort would clear the store's `Seen` and `Sources` on every turn of
    /// a wait that lasts days.
    fn refetchStep(self: *Owner, at: u64, rule: Refetch) !void {
        _ = self.scratch.reset(.retain_capacity);
        const bounds = keys.Prefix.actor.bounds();
        if (self.refetch == .off) {
            try self.refetch_position.reset(self.gpa, &bounds[0]);
            self.refetch = .running;
            log.info("{s} sweep starts: checked before {d}, {s}", .{ @tagName(rule.pick), rule.before, if (rule.apply) "queueing" else "counting only" });
        }
        const batch = try self.store.begin(at);
        errdefer batch.abort();
        if (rule.apply and try batch.refreshBacklog(rule.max_backlog) >= rule.max_backlog) return batch.commit();
        // a step whose commit fails is walked again once the store reopens
        const from = try self.scratch.allocator().dupe(u8, self.refetch_position.next.items);
        errdefer self.refetch_position.reset(self.gpa, from) catch {
            self.refetch = .off;
        };
        var found: RefetchFound = .{ .arena = self.scratch.allocator(), .rule = rule };
        _ = try scan.run(self.gpa, self.store.db(), &self.refetch_position, &bounds[1], .{ .limit = rule.scan }, &found);
        var queued: u64 = 0;
        if (rule.apply) {
            for (found.dids.items) |did| queued += @intFromBool((try batch.apply(.{ .refresh_enqueue = .{ .did = did, .due = at } })).applied);
        }
        try batch.commit();
        const c = &self.counters;
        const examined = c.refetch_examined.fetchAdd(found.examined, .monotonic) + found.examined;
        const matched = c.refetch_matched.fetchAdd(found.dids.items.len, .monotonic) + found.dids.items.len;
        const sent = c.refetch_queued.fetchAdd(queued, .monotonic) + queued;
        if (self.refetch_position.done) {
            self.refetch = .done;
            log.info("{s} sweep done: {d} examined, {d} matched, {d} queued", .{ @tagName(rule.pick), examined, matched, sent });
        } else if (examined - self.refetch_logged >= 500_000) {
            self.refetch_logged = examined;
            log.info("{s} sweep: {d} examined, {d} matched, {d} queued", .{ @tagName(rule.pick), examined, matched, sent });
        }
    }

    /// One step of the pass that makes a lapsed label stop hiding its actor:
    /// walk the next stretch of the label range and recompute `hidden` for
    /// every account holding an expired label. An actor whose flag is already
    /// right is read and not rewritten.
    fn expiryStep(self: *Owner, at: u64) !void {
        const bounds = keys.Prefix.label.bounds();
        if (self.expiry.done or self.expiry.next.items.len == 0) {
            if (self.expiry.done) _ = self.counters.expiry_passes.fetchAdd(1, .monotonic);
            try self.expiry.reset(self.gpa, &bounds[0]);
        }
        _ = self.scratch.reset(.retain_capacity);
        const batch = try self.store.begin(at);
        errdefer batch.abort();
        var found: Expired = .{ .arena = self.scratch.allocator(), .now_ms = @as(i128, at) * 1000 };
        _ = try scan.run(self.gpa, self.store.db(), &self.expiry, &bounds[1], .{ .limit = self.options.expiry_scan }, &found);
        var changed: u64 = 0;
        for (found.dids.items) |did| changed += (try batch.apply(.{ .hidden_refreshed = did })).changed;
        try batch.commit();
        _ = self.counters.hidden_refreshed.fetchAdd(changed, .monotonic);
    }

    /// The position below which the change log may be dropped.
    fn trimTarget(self: *Owner) u64 {
        const next = self.store.next_change;
        self.health_lock.lockUncancelable(self.io);
        defer self.health_lock.unlock(self.io);
        var target: u64 = next -| self.options.retain_without_consumer;
        if (self.consumer_count > 0) {
            target = next;
            for (self.consumers[0..self.consumer_count]) |slot| target = @min(target, slot.position);
        }
        return @max(target, next -| self.options.retain_at_most);
    }

    fn trim(self: *Owner) !void {
        const target = self.trimTarget();
        if (target == 0) return;
        const trimmed = try self.store.trimChanges(target, self.options.trim_limit);
        _ = self.counters.changes_trimmed.fetchAdd(trimmed.removed, .monotonic);
    }

    /// What the snapshot takes from point reads and the engine's own
    /// counters: cursors, table statistics.
    fn readState(self: *Owner, fresh: *Health) !void {
        _ = self.scratch.reset(.retain_capacity);
        fresh.cursors = try self.store.cursors(self.scratch.allocator());
        if (fresh.cursors.plc) |text| {
            fresh.plc_cursor_len = @min(text.len, fresh.plc_cursor.len);
            @memcpy(fresh.plc_cursor[0..fresh.plc_cursor_len], text[0..fresh.plc_cursor_len]);
        }
        fresh.cursors.plc = null;
        fresh.cursors.rescore_next = null;
        fresh.rescore_running = self.rescore == .running;
        fresh.reencode_running = self.reencode == .running;
        fresh.dormant = self.dormant;
        fresh.reverify = self.reverify;
        fresh.refetch = self.refetch;
        fresh.maintenance = self.store.stats();
    }

    fn refreshHealth(self: *Owner, at: u64) !void {
        var fresh: Health = .{ .taken_at = at };
        try self.readState(&fresh);
        fresh.refresh_due_since = self.store.refreshDueSince(at);
        fresh.refresh_flow = self.store.refresh_flow;

        self.health_lock.lockUncancelable(self.io);
        defer self.health_lock.unlock(self.io);
        self.health_snapshot = fresh;
    }
};
