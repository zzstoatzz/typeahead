const std = @import("std");
const store_mod = @import("../store/root.zig");
const owner_mod = @import("owner.zig");
const harness = @import("testing.zig");
const Fixture = harness.Fixture;
const Submission = owner_mod.Submission;
const Store = store_mod.Store;
const maintain = store_mod.maintain;
const testing = std.testing;

const alice = "did:plc:alice";
const bob = "did:plc:bob";

fn queue(f: *Fixture, list: []const store_mod.Change, cursor: ?store_mod.change.CursorUpdate) !*Submission {
    const submission = try Submission.create(f.arena.allocator());
    submission.changes = list;
    submission.cursor = cursor;
    submission.waited = true;
    try f.owner.post(submission, null);
    return submission;
}

test "queued submissions land in order as one commit, each with its cursor" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    const first = try queue(f, &.{.{ .observe = .{ .did = alice } }}, .{ .relay = 5 });
    const second = try queue(f, &.{.{ .gone = .{ .did = alice, .status = .deleted } }}, .{ .relay = 9 });
    const third = try queue(f, &.{.{ .observe = .{ .did = bob } }}, .{ .labeler = 3 });
    try testing.expectEqual(@as(usize, 3), f.owner.turn(0));
    try testing.expect(first.done.isSet() and second.done.isSet() and third.done.isSet());
    try testing.expectEqual(@as(u64, 1), f.owner.counters.commits.load(.monotonic));
    try testing.expect(first.summary.created == 1 and second.summary.changed == 1);
    try testing.expect(!(try f.actor(alice)).?.live());
    const cursors = try f.cursors();
    try testing.expectEqual(@as(?u64, 9), cursors.relay);
    try testing.expectEqual(@as(?u64, 3), cursors.labeler);
    try testing.expectEqual(f.now(), f.owner.counters.last_commit_at.load(.monotonic));
}

test "a commit carries at most its budget and leaves the rest queued" {
    const f = try Fixture.create(.{ .max_commit_changes = 2 });
    defer f.destroy();
    const changes = [_]store_mod.Change{ .{ .observe = .{ .did = alice } }, .{ .observe = .{ .did = bob } } };
    _ = try queue(f, &changes, .{ .relay = 1 });
    const second = try queue(f, &changes, .{ .relay = 2 });
    try testing.expectEqual(@as(usize, 1), f.owner.turn(0));
    try testing.expect(!second.done.isSet());
    try testing.expectEqual(@as(?u64, 1), (try f.cursors()).relay);
    try testing.expectEqual(@as(usize, 1), f.owner.turn(0));
    try testing.expectEqual(@as(?u64, 2), (try f.cursors()).relay);
}

const Stall = struct {
    left: usize,

    fn step(context: ?*anyopaque, store: *Store) anyerror!maintain.Pressure {
        const self: *Stall = @ptrCast(@alignCast(context.?));
        _ = try store.maintainStep();
        if (self.left == 0) return .none;
        self.left -= 1;
        return .stalled;
    }
};

test "a stalled store takes nothing from the queue until the stall clears" {
    var stall: Stall = .{ .left = 2 };
    const f = try Fixture.create(.{ .maintenance = .{ .context = &stall, .step = Stall.step } });
    defer f.destroy();
    _ = f.owner.turn(0);
    try testing.expect(f.owner.counters.stalled.load(.monotonic));
    const waiting = try queue(f, &.{.{ .observe = .{ .did = alice } }}, .{ .relay = 1 });
    _ = f.owner.turn(0);
    _ = f.owner.turn(0);
    try testing.expect(!waiting.done.isSet());
    try testing.expectEqual(@as(u64, 2), f.owner.counters.stall_turns.load(.monotonic));
    try testing.expect(try f.actor(alice) == null);
    _ = f.owner.turn(0);
    try testing.expect(waiting.done.isSet());
    _ = try f.live(alice);
}

test "a broken store is reopened and the same submissions are applied once" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    _ = try f.commit(&.{.{ .observe = .{ .did = alice } }}, .{ .relay = 1 });

    const intruder = try Store.open(testing.allocator, testing.io, f.tmp.dir, "store", .{});
    intruder.close();

    const submission = try f.commit(&.{ .{ .observe = .{ .did = bob, .enqueue_identity = true } }, .{ .identity_lease = .{ .limit = 5 } } }, .{ .relay = 2 });
    try testing.expectEqual(@as(u64, 1), f.owner.counters.reopens.load(.monotonic));
    try testing.expectEqual(@as(u32, 1), submission.summary.created);
    try testing.expectEqual(@as(usize, 1), submission.jobs.len);
    try testing.expectEqualStrings(bob, submission.jobs[0].did);
    try testing.expectEqual(@as(u64, 1), submission.jobs[0].attempts);
    try testing.expectEqual(@as(?u64, 2), (try f.cursors()).relay);
    try testing.expectEqual(@as(u64, 2), f.owner.counters.actors_created.load(.monotonic));
    _ = try f.commit(&.{.{ .observe = .{ .did = alice } }}, .{ .relay = 3 });
    try testing.expectEqual(@as(u64, 1), f.owner.counters.reopens.load(.monotonic));
}

var fatal_calls: usize = 0;

fn countFatal() void {
    fatal_calls += 1;
}

fn alwaysFails(_: ?*anyopaque, _: *Store) anyerror!maintain.Pressure {
    return error.StoreBroken;
}

test "a store that will not commit stops the owner and fails what is queued" {
    fatal_calls = 0;
    const f = try Fixture.create(.{ .max_consecutive_failures = 3, .on_fatal = countFatal });
    defer f.destroy();
    _ = try f.commit(&.{.{ .observe = .{ .did = alice } }}, .{ .relay = 1 });
    f.owner.options.maintenance = .{ .step = alwaysFails };
    const waiting = try queue(f, &.{.{ .observe = .{ .did = bob } }}, .{ .relay = 2 });
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(usize, 1), fatal_calls);
    try testing.expect(f.owner.isStopped());
    try testing.expect(waiting.done.isSet());
    try testing.expectError(error.OwnerStopped, queue(f, &.{}, null));
}

test "tombstones are pruned once they are older than the retention" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    _ = try f.commit(&.{ .{ .observe = .{ .did = alice } }, .{ .observe = .{ .did = bob } } }, null);
    _ = try f.commit(&.{.{ .gone = .{ .did = alice, .status = .deleted } }}, null);
    f.advance(f.owner.options.tombstone_retention_seconds);
    _ = f.owner.turn(0);
    try testing.expect(try f.actor(alice) != null);
    f.advance(f.owner.options.prune_seconds + 1);
    _ = f.owner.turn(0);
    try testing.expect(try f.actor(alice) == null);
    _ = try f.live(bob);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.tombstones_pruned.load(.monotonic));

    _ = try f.commit(&.{.{ .observe = .{ .did = alice, .enqueue_identity = true } }}, null);
    _ = try f.live(alice);
}

test "a domain block is followed by a sweep of the actors already stored" {
    const f = try Fixture.create(.{ .sweep_scan = 1 });
    defer f.destroy();
    _ = try f.commit(&.{
        .{ .profile = .{ .did = alice, .handle = "a.spam.example" } },
        .{ .profile = .{ .did = bob, .handle = "b.fine.example" } },
    }, null);
    _ = try f.commit(&.{.{ .domain_blocked = .{ .domain = "spam.example" } }}, null);
    try testing.expectEqual(@as(usize, 1), f.owner.sweeps.items.len);
    while (f.owner.sweeps.items.len > 0) _ = f.owner.turn(0);
    try testing.expect((try f.live(alice)).hidden);
    try testing.expect(!(try f.live(bob)).hidden);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.domain_sweeps.load(.monotonic));

    _ = try f.commit(&.{.{ .domain_unblocked = "spam.example" }}, null);
    while (f.owner.sweeps.items.len > 0) _ = f.owner.turn(0);
    try testing.expect(!(try f.live(alice)).hidden);
}

fn owed(f: *Fixture) ![]const []const u8 {
    const store = try f.owner.acquire();
    defer f.owner.release();
    return store.owedSweeps(f.arena.allocator());
}

test "a sweep a restart interrupts is owed, and the next process runs it from the top" {
    const f = try Fixture.create(.{ .sweep_scan = 1 });
    defer f.destroy();
    const carol = "did:plc:carol";
    _ = try f.commit(&.{
        .{ .profile = .{ .did = alice, .handle = "a.spam.example" } },
        .{ .profile = .{ .did = bob, .handle = "b.fine.example" } },
        .{ .profile = .{ .did = carol, .handle = "z.Spam.Example" } },
    }, null);
    try testing.expectEqual(@as(usize, 0), (try owed(f)).len);

    // The block and its mark land in one commit; the process dies with the
    // sweep part of the way down the handle range.
    _ = try f.commit(&.{.{ .domain_blocked = .{ .domain = "Spam.Example" } }}, null);
    try testing.expectEqualStrings("spam.example", (try owed(f))[0]);
    try testing.expect((try f.live(alice)).hidden);
    try testing.expect(!(try f.live(carol)).hidden);
    try testing.expectEqual(@as(usize, 1), f.owner.sweeps.items.len);
    try f.restart();

    try testing.expectEqual(@as(usize, 1), f.owner.sweeps.items.len);
    try testing.expectEqualStrings("spam.example", f.owner.sweeps.items[0].domain);
    while (f.owner.sweeps.items.len > 0) _ = f.owner.turn(0);
    try testing.expect((try f.live(alice)).hidden);
    try testing.expect(!(try f.live(bob)).hidden);
    try testing.expect((try f.live(carol)).hidden);
    try testing.expectEqual(@as(usize, 0), (try owed(f)).len);

    // Nothing is owed, so another start sweeps nothing.
    try f.restart();
    try testing.expectEqual(@as(usize, 0), f.owner.sweeps.items.len);

    // An unblock that is interrupted is owed the same way.
    _ = try f.commit(&.{.{ .domain_unblocked = "spam.example" }}, null);
    try testing.expect((try f.live(carol)).hidden);
    try f.restart();
    while (f.owner.sweeps.items.len > 0) _ = f.owner.turn(0);
    try testing.expect(!(try f.live(alice)).hidden);
    try testing.expect(!(try f.live(carol)).hidden);
    try testing.expectEqual(@as(usize, 0), (try owed(f)).len);
}

test "a block that changes while its sweep is under way starts the sweep over" {
    const f = try Fixture.create(.{ .sweep_scan = 1 });
    defer f.destroy();
    const carol = "did:plc:carol";
    _ = try f.commit(&.{
        .{ .profile = .{ .did = alice, .handle = "a.spam.example" } },
        .{ .profile = .{ .did = bob, .handle = "m.spam.example" } },
        .{ .profile = .{ .did = carol, .handle = "z.spam.example" } },
    }, null);
    _ = try f.commit(&.{.{ .domain_blocked = .{ .domain = "spam.example" } }}, null);
    try testing.expect((try f.live(alice)).hidden);
    try testing.expect(!(try f.live(carol)).hidden);

    // The unblock arrives with the first sweep past `a` and short of `z`.
    // One sweep finishing from where it stood would leave `a` hidden.
    _ = try f.commit(&.{.{ .domain_unblocked = "spam.example" }}, null);
    try testing.expectEqual(@as(usize, 1), f.owner.sweeps.items.len);
    while (f.owner.sweeps.items.len > 0) _ = f.owner.turn(0);
    for ([_][]const u8{ alice, bob, carol }) |did| try testing.expect(!(try f.live(did)).hidden);
    try testing.expectEqual(@as(usize, 0), (try owed(f)).len);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.domain_sweeps.load(.monotonic));
}

fn fill(f: *Fixture, first: usize, count: usize) !void {
    for (first..first + count) |n| {
        const did = try f.arena.allocator().print("did:plc:n{d:0>4}", .{n});
        _ = try f.commit(&.{.{ .observe = .{ .did = did } }}, null);
    }
}

test "the change log is trimmed below the slowest consumer" {
    const f = try Fixture.create(.{ .trim_seconds = 0 });
    defer f.destroy();
    f.owner.noteConsumer("bridge", 1);
    f.owner.noteConsumer("compare", 1);
    try fill(f, 0, 20);
    try testing.expectEqual(@as(u64, 1), (try f.cursors()).change_floor);
    f.owner.noteConsumer("bridge", 15);
    f.owner.noteConsumer("compare", 8);
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 8), (try f.cursors()).change_floor);

    var buf: [8]owner_mod.Consumer = undefined;
    const consumers = f.owner.consumerList(&buf);
    try testing.expectEqual(@as(usize, 2), consumers.len);
    try testing.expectEqualStrings("compare", consumers[1].name);
    try testing.expectEqual(@as(u64, 8), consumers[1].position);
}

test "without a consumer the log keeps a fixed tail, and a dead consumer cannot hold it all" {
    const f = try Fixture.create(.{ .trim_seconds = 0, .retain_without_consumer = 5, .retain_at_most = 12 });
    defer f.destroy();
    try fill(f, 0, 20);
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 16), (try f.cursors()).change_floor);

    f.owner.noteConsumer("bridge", 2);
    try fill(f, 20, 10);
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 19), (try f.cursors()).change_floor);
    const store = try f.owner.acquire();
    defer f.owner.release();
    try testing.expect(try store.changes(f.arena.allocator(), 2, 10) == .trimmed);
}

test "the bridge's stored position is a consumer again after a restart" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    _ = try f.commit(&.{}, .{ .bridge = 7 });
    try f.restart();
    var buf: [8]owner_mod.Consumer = undefined;
    const consumers = f.owner.consumerList(&buf);
    try testing.expectEqual(@as(usize, 1), consumers.len);
    try testing.expectEqualStrings("bridge", consumers[0].name);
    try testing.expectEqual(@as(u64, 7), consumers[0].position);
}

test "a restarted owner commits at once and scans nothing until startup_seconds have passed" {
    const f = try Fixture.create(.{ .startup_seconds = 30, .retain_without_consumer = 1 });
    defer f.destroy();
    _ = try f.commit(&.{.{ .observe = .{ .did = alice } }}, .{ .relay = 7 });
    _ = try f.commit(&.{.{ .gone = .{ .did = alice, .status = .deleted } }}, null);
    f.advance(f.owner.options.tombstone_retention_seconds + 60);
    try f.restart();

    const opened = f.owner.health();
    try testing.expectEqual(@as(u64, 0), opened.taken_at);
    try testing.expectEqual(@as(?u64, 7), opened.cursors.relay);
    try testing.expect(opened.tombstones == null);
    try testing.expect(opened.disk == null);

    _ = try f.commit(&.{.{ .observe = .{ .did = "did:plc:carol" } }}, .{ .relay = 8 });
    f.advance(29);
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(?u64, 8), (try f.cursors()).relay);
    try testing.expect(try f.actor(alice) != null);
    try testing.expectEqual(@as(u64, 0), f.owner.counters.tombstones_pruned.load(.monotonic));
    try testing.expectEqual(@as(u64, 0), f.owner.counters.changes_trimmed.load(.monotonic));
    try testing.expectEqual(@as(u64, 0), f.owner.health().taken_at);

    f.advance(1);
    _ = f.owner.turn(0);
    try testing.expect(try f.actor(alice) == null);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.tombstones_pruned.load(.monotonic));
    try testing.expect(f.owner.counters.changes_trimmed.load(.monotonic) > 0);
    const counted = f.owner.health();
    try testing.expectEqual(f.now(), counted.taken_at);
    try testing.expect(counted.disk == null);
}

const rescore_created = "2023-04-27T00:00:00.000Z";
const rescore_dids = [_][]const u8{ "did:plc:a1", "did:plc:a2", "did:plc:a3", "did:plc:a4", "did:plc:a5" };

/// Five accounts holding a score under the old formula, the last one never
/// answered for (score 0).
fn seedOldScores(f: *Fixture) !void {
    var seeds: std.ArrayList(store_mod.Change) = .empty;
    const a = f.arena.allocator();
    for (rescore_dids, 0..) |did, i| {
        try seeds.append(a, .{ .profile = .{ .did = did, .handle = try a.print("a{d}.test", .{i}) } });
        try seeds.append(a, .{ .enrichment = .{ .did = did, .source = .bsky, .created_at = rescore_created, .followers_count = 1000 * (i + 1), .follows_count = 10, .posts_count = 50_000, .quality_score = if (i == 4) 0 else 999 } });
    }
    _ = try f.commit(seeds.items, .{ .bridge = 1 });
}

fn newScore(f: *Fixture, i: usize) u32 {
    const authority = @import("authority_score.zig");
    const profile = @import("profile.zig");
    return @bitCast(authority.stored(authority.score(.{
        .followers = @floatFromInt(1000 * (i + 1)),
        .follows = 10,
        .created_ms = profile.dateMs(rescore_created),
        .now_ms = @intCast(f.now() * 1000),
    })));
}

test "the rescore pass waits for the bridge, then recomputes every stored score from its counts once" {
    const authority = @import("authority_score.zig");
    const f = try Fixture.create(.{ .rescore = true, .rescore_scan = 2, .rescore_max_lag = 0 });
    defer f.destroy();
    try seedOldScores(f);
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(f32, 999), (try f.actor(rescore_dids[0])).?.quality_score);
    try testing.expectEqual(@as(u64, 0), f.owner.counters.rescore_examined.load(.monotonic));

    f.owner.options.rescore_max_lag = 1_000_000;
    // two actors a step, so the pass is part-way after one turn
    _ = f.owner.turn(0);
    try testing.expect((try f.cursors()).rescore_next != null);
    for (0..5) |_| _ = f.owner.turn(0);
    const done = try f.cursors();
    try testing.expectEqual(@as(?u64, authority.version), done.score_version);
    try testing.expectEqual(@as(?[]const u8, null), done.rescore_next);
    for (rescore_dids[0..4], 0..) |did, i| try testing.expectEqual(newScore(f, i), @as(u32, @bitCast((try f.actor(did)).?.quality_score)));
    try testing.expectEqual(@as(f32, 0), (try f.actor(rescore_dids[4])).?.quality_score);
    try testing.expectEqual(@as(u64, 4), f.owner.counters.rescore_changed.load(.monotonic));

    try f.restart();
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 0), f.owner.counters.rescore_examined.load(.monotonic));
}

test "a restarted rescore pass resumes from its stored position" {
    const authority = @import("authority_score.zig");
    const f = try Fixture.create(.{ .rescore = true, .rescore_scan = 2, .rescore_max_lag = 0 });
    defer f.destroy();
    try seedOldScores(f);
    var buf: store_mod.keys.Buf = undefined;
    const next = try store_mod.keys.actor(&buf, rescore_dids[2]);
    _ = try f.commit(&.{}, .{ .rescore = .{ .version = authority.version, .next = next } });
    try f.restart();
    f.owner.options.rescore_max_lag = 1_000_000;
    for (0..5) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(f32, 999), (try f.actor(rescore_dids[0])).?.quality_score);
    try testing.expectEqual(@as(f32, 999), (try f.actor(rescore_dids[1])).?.quality_score);
    try testing.expectEqual(newScore(f, 2), @as(u32, @bitCast((try f.actor(rescore_dids[2])).?.quality_score)));
    try testing.expectEqual(newScore(f, 3), @as(u32, @bitCast((try f.actor(rescore_dids[3])).?.quality_score)));
    try testing.expectEqual(@as(?u64, authority.version), (try f.cursors()).score_version);
}

const dormant_dids = [_][]const u8{ "did:plc:d1", "did:plc:d2", "did:plc:d3", "did:plc:d4", "did:plc:d5", "did:plc:d6" };

/// d1, d5 and d6 were only ever sighted; d2 has posts, d3 a display name and
/// d4 an operator's override. A later fetch settled for all but d6 and found
/// nothing.
fn seedDormant(f: *Fixture) !void {
    _ = try f.commit(&.{
        .{ .observe = .{ .did = dormant_dids[0] } },
        .{ .profile = .{ .did = dormant_dids[1], .handle = "d2.test" } },
        .{ .enrichment = .{ .did = dormant_dids[1], .source = .bsky, .posts_count = 5 } },
        .{ .profile = .{ .did = dormant_dids[2], .handle = "d3.test", .display_name = "D" } },
        .{ .observe = .{ .did = dormant_dids[3] } },
        .{ .override_set = .{ .did = dormant_dids[3], .action = .show } },
        .{ .observe = .{ .did = dormant_dids[4] } },
        .{ .observe = .{ .did = dormant_dids[5] } },
    }, .{ .bridge = 1 });
    f.advance(2 * store_mod.change.activity_interval);
    for (dormant_dids[0..5]) |did| _ = try f.commit(&.{.{ .refresh_complete = .{ .did = did } }}, null);
}

test "the dormant rule matches only a live account with no sign of activity inside its window, once a later fetch found none" {
    const rule: owner_mod.Dormant = .{ .from = 100, .to = 200 };
    const later = 151 + store_mod.change.activity_interval;
    try testing.expect(rule.matches(.{ .last_activity_at = 150, .profile_checked_at = later }));
    try testing.expect(rule.matches(.{ .last_activity_at = 150, .profile_checked_at = later, .profile_source = .bsky }));
    for ([_]store_mod.Actor{
        .{ .last_activity_at = 99, .profile_checked_at = later },
        .{ .last_activity_at = 201, .profile_checked_at = 2 * later },
        .{ .last_activity_at = 150, .profile_checked_at = later, .status = .deactivated },
        .{ .last_activity_at = 150, .profile_checked_at = later, .override = .show },
        .{ .last_activity_at = 150, .profile_checked_at = later, .display_name = "D" },
        .{ .last_activity_at = 150, .profile_checked_at = later, .avatar = "cid" },
        .{ .last_activity_at = 150, .profile_checked_at = later, .posts_count = 1 },
        .{ .last_activity_at = 150, .profile_checked_at = later, .follows_count = 1 },
        .{ .last_activity_at = 150, .profile_checked_at = later, .followers_count = 1 },
        // never fetched, fetched before the account acted, or answered by a
        // source with no counts
        .{ .last_activity_at = 150 },
        .{ .last_activity_at = 150, .profile_checked_at = 140 },
        .{ .last_activity_at = 150, .profile_checked_at = later - 1 },
        .{ .last_activity_at = 150, .profile_checked_at = later, .profile_source = .pds },
    }) |actor| try testing.expect(!rule.matches(actor));
}

test "a counting dormant sweep reports what it would remove and removes nothing" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    try seedDormant(f);
    f.owner.options.dormant = .{ .from = 1, .to = std.math.maxInt(u64), .scan = 2 };
    for (0..6) |_| _ = f.owner.turn(0);
    const c = &f.owner.counters;
    try testing.expectEqual(@as(u64, 6), c.dormant_examined.load(.monotonic));
    try testing.expectEqual(@as(u64, 2), c.dormant_matched.load(.monotonic));
    try testing.expectEqual(@as(u64, 0), c.dormant_removed.load(.monotonic));
    for (dormant_dids) |did| try testing.expect((try f.actor(did)) != null);
    // done: further turns do not walk again
    for (0..3) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 6), c.dormant_examined.load(.monotonic));
}

test "a removing dormant sweep waits for the bridge, forgets the matches, and a forgotten account returns when it acts" {
    const f = try Fixture.create(.{ .dormant = .{ .from = 1, .to = std.math.maxInt(u64), .apply = true, .scan = 2, .max_lag = 0 } });
    defer f.destroy();
    try seedDormant(f);
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 0), f.owner.counters.dormant_examined.load(.monotonic));

    f.owner.options.dormant.?.max_lag = 1_000_000;
    for (0..6) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 2), f.owner.counters.dormant_removed.load(.monotonic));
    try testing.expect((try f.actor(dormant_dids[0])) == null);
    try testing.expect((try f.actor(dormant_dids[4])) == null);
    for (dormant_dids[1..4]) |did| try testing.expect((try f.actor(did)).?.live());
    // as empty as d1, but never fetched
    try testing.expect((try f.actor(dormant_dids[5])).?.live());

    _ = try f.commit(&.{.{ .observe = .{ .did = dormant_dids[0] } }}, null);
    try testing.expect((try f.actor(dormant_dids[0])).?.live());
}

const reverify_dids = [_][]const u8{ "did:plc:r1", "did:plc:r2", "did:plc:r3", "did:plc:r4", "did:plc:r5" };

/// r1 holds a handle it was never resolved for (the bootstrap's spam rows),
/// r2 the same with a profile, r3 a resolved handle, r4 `handle.invalid` and
/// r5 no handle.
fn seedReverify(f: *Fixture) !void {
    _ = try f.commit(&.{
        .{ .profile = .{ .did = reverify_dids[0], .handle = "christian.bsky.social" } },
        .{ .profile = .{ .did = reverify_dids[1], .handle = "r2.test", .display_name = "R" } },
        .{ .profile = .{ .did = reverify_dids[2], .handle = "r3.test" } },
        .{ .identity_resolved = .{ .did = reverify_dids[2], .observed_at = f.now(), .handle = "r3.test" } },
        .{ .profile = .{ .did = reverify_dids[3], .handle = "handle.invalid" } },
        .{ .observe = .{ .did = reverify_dids[4] } },
    }, .{ .bridge = 1 });
}

test "the reverify rule matches a live, unqueued handle never resolved since its time" {
    const rule: owner_mod.Reverify = .{ .before = 100 };
    try testing.expect(rule.matches(.{ .handle = "spoof.bsky.social" }));
    try testing.expect(rule.matches(.{ .handle = "spoof.bsky.social", .identity_resolved_at = 99 }));
    for ([_]store_mod.Actor{
        .{},
        .{ .handle = "Handle.Invalid" },
        .{ .handle = "a.test", .identity_resolved_at = 100 },
        .{ .handle = "a.test", .identity_due = 5 },
        .{ .handle = "a.test", .status = .deactivated },
        .{ .handle = "a.test", .display_name = "A" },
    }) |actor| try testing.expect(!rule.matches(actor));
    const all: owner_mod.Reverify = .{ .before = 100, .all = true };
    try testing.expect(all.matches(.{ .handle = "a.test", .display_name = "A" }));
}

test "a counting reverify sweep reports what it would queue and queues nothing" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    try seedReverify(f);
    f.owner.options.reverify = .{ .before = std.math.maxInt(u64), .all = true, .scan = 2 };
    for (0..6) |_| _ = f.owner.turn(0);
    const c = &f.owner.counters;
    try testing.expectEqual(@as(u64, 5), c.reverify_examined.load(.monotonic));
    // r1, r2 and r3, resolved but before maxInt
    try testing.expectEqual(@as(u64, 3), c.reverify_matched.load(.monotonic));
    try testing.expectEqual(@as(u64, 2), c.reverify_no_profile.load(.monotonic));
    try testing.expectEqual(@as(u64, 0), c.reverify_queued.load(.monotonic));
    for (reverify_dids) |did| try testing.expectEqual(@as(u64, 0), (try f.actor(did)).?.identity_due);
    for (0..3) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 5), c.reverify_examined.load(.monotonic));
}

test "a queueing reverify sweep waits on the identity backlog and queues only never-resolved handles" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    try seedReverify(f);
    _ = try f.commit(&.{.{ .identity_enqueue = .{ .did = "did:plc:busy", .reason = .account } }}, null);
    f.owner.options.reverify = .{ .before = 1, .apply = true, .scan = 2, .max_backlog = 1 };
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 0), f.owner.counters.reverify_examined.load(.monotonic));

    f.owner.options.reverify.?.max_backlog = 1000;
    for (0..6) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.reverify_queued.load(.monotonic));
    try testing.expect((try f.actor(reverify_dids[0])).?.identity_due != 0);
    for (reverify_dids[1..]) |did| try testing.expectEqual(@as(u64, 0), (try f.actor(did)).?.identity_due);
}

/// Keeps every turn busy for a moment, so the owner is always about to take
/// the store's lock again, as it is behind a full queue.
fn busy(_: ?*anyopaque, _: *Store) anyerror!maintain.Pressure {
    testing.io.sleep(.fromMilliseconds(2), .awake) catch {};
    return .stalled;
}

test "a reader gets the store within a few turns of an owner that never rests" {
    const f = try Fixture.create(.{ .maintenance = .{ .step = busy } });
    defer f.destroy();
    var running = try harness.Running.start(f);
    defer running.stop();
    while (f.owner.counters.stall_turns.load(.monotonic) == 0) try testing.io.sleep(.fromMilliseconds(1), .awake);
    var longest: u64 = 0;
    for (0..40) |_| {
        const before = f.owner.counters.stall_turns.load(.monotonic);
        _ = try f.owner.acquire();
        const after = f.owner.counters.stall_turns.load(.monotonic);
        f.owner.release();
        longest = @max(longest, after - before);
    }
    try testing.expect(longest <= 10);
}

/// Fails one step, once a reader is waiting for the store.
const FailOnce = struct {
    owner: ?*owner_mod.Owner = null,
    failed: bool = false,

    fn step(context: ?*anyopaque, _: *Store) anyerror!maintain.Pressure {
        const self: *FailOnce = @ptrCast(@alignCast(context.?));
        const owner = self.owner orelse return .none;
        if (self.failed) return .none;
        while (owner.readers_waiting.load(.monotonic) == 0) try testing.io.sleep(.fromMilliseconds(1), .awake);
        self.failed = true;
        return error.StoreBroken;
    }
};

test "a reader waiting when the store breaks is refused instead of held through the reopen" {
    var fail: FailOnce = .{};
    const f = try Fixture.create(.{ .maintenance = .{ .context = &fail, .step = FailOnce.step } });
    defer f.destroy();
    _ = try f.commit(&.{.{ .observe = .{ .did = alice } }}, .{ .relay = 1 });
    fail.owner = f.owner;
    var running = try harness.Running.start(f);
    defer running.stop();
    while (f.owner.store_lock.tryLock()) {
        f.owner.store_lock.unlock(testing.io);
        try testing.io.sleep(.fromMilliseconds(1), .awake);
    }
    try testing.expectError(error.StoreBroken, f.owner.acquire());
    running.stop();
    try testing.expectEqual(@as(u64, 1), f.owner.counters.reopens.load(.monotonic));
    _ = try f.live(alice);
}

const name_dids = [_][]const u8{ "did:plc:n1", "did:plc:n2", "did:plc:n3", "did:plc:n4" };

/// n1 and n2 show their handle as their name, n2 in another case, n3 has a
/// name of its own and n4 has none.
fn seedNames(f: *Fixture) !void {
    _ = try f.commit(&.{
        .{ .profile = .{ .did = name_dids[0], .handle = "n1.bsky.social", .display_name = "n1.bsky.social" } },
        .{ .profile = .{ .did = name_dids[1], .handle = "n2.bsky.social", .display_name = "N2.bsky.social" } },
        .{ .profile = .{ .did = name_dids[2], .handle = "n3.bsky.social", .display_name = "Enn" } },
        .{ .profile = .{ .did = name_dids[3], .handle = "n4.bsky.social" } },
    }, .{ .bridge = 1 });
    // settle whatever creating them queued, so only the sweep queues below
    for (name_dids) |did| _ = try f.commit(&.{.{ .refresh_complete = .{ .did = did } }}, null);
}

test "the name rule matches a live, unqueued account named as its handle and unchecked since its time" {
    const rule: owner_mod.Refetch = .{ .pick = .handle_names, .before = 100 };
    try testing.expect(rule.matches(.{ .handle = "a.test", .display_name = "a.test" }));
    try testing.expect(rule.matches(.{ .handle = "a.test", .display_name = "A.Test", .profile_checked_at = 99 }));
    for ([_]store_mod.Actor{
        .{},
        .{ .handle = "a.test" },
        .{ .handle = "a.test", .display_name = "a" },
        .{ .handle = "a.test", .display_name = "a.test", .profile_checked_at = 100 },
        .{ .handle = "a.test", .display_name = "a.test", .refresh_due = 5 },
        .{ .handle = "a.test", .display_name = "a.test", .status = .deactivated },
    }) |actor| try testing.expect(!rule.matches(actor));
}

test "the off-Bluesky rule matches a live, unqueued account on another host, unless an override hides it" {
    const rule: owner_mod.Refetch = .{ .pick = .off_bluesky, .before = 100 };
    try testing.expect(rule.matches(.{ .pds = "https://pds.example.com" }));
    try testing.expect(rule.matches(.{ .pds = "https://pds.example.com", .override = .show, .profile_checked_at = 99 }));
    for ([_]store_mod.Actor{
        .{},
        .{ .pds = "https://morel.us-east.host.bsky.network" },
        .{ .pds = "https://pds.example.com", .override = .hide },
        .{ .pds = "https://pds.example.com", .profile_checked_at = 100 },
        .{ .pds = "https://pds.example.com", .refresh_due = 5 },
        .{ .pds = "https://pds.example.com", .status = .deleted },
    }) |actor| try testing.expect(!rule.matches(actor));
}

test "a counting name sweep reports what it would queue and queues nothing" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    try seedNames(f);
    f.owner.options.refetch = .{ .pick = .handle_names, .before = std.math.maxInt(u64), .scan = 2 };
    for (0..6) |_| _ = f.owner.turn(0);
    const c = &f.owner.counters;
    try testing.expectEqual(@as(u64, 4), c.refetch_examined.load(.monotonic));
    try testing.expectEqual(@as(u64, 2), c.refetch_matched.load(.monotonic));
    try testing.expectEqual(@as(u64, 0), c.refetch_queued.load(.monotonic));
    for (name_dids) |did| try testing.expectEqual(@as(u64, 0), (try f.actor(did)).?.refresh_due);
}

test "a queueing name sweep waits on the refresh backlog, keeps the names, and passes over what was checked" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    try seedNames(f);
    // `Seen` holds only DIDs of the full length
    _ = try f.commit(&.{ .{ .refresh_enqueue = .{ .did = name_dids[3], .due = f.now() } }, .{ .observe = .{ .did = "did:plc:ssssssssssssssssssssssss" } } }, null);
    f.owner.options.refetch = .{ .pick = .handle_names, .before = std.math.maxInt(u64), .apply = true, .scan = 2, .max_backlog = 1 };
    _ = f.owner.turn(0);
    const seen = f.owner.store.seen.entries.count();
    try testing.expect(seen > 0);
    _ = f.owner.turn(0);
    try testing.expectEqual(seen, f.owner.store.seen.entries.count());
    try testing.expectEqual(@as(u64, 0), f.owner.counters.refetch_examined.load(.monotonic));

    // a leased entry is out of the backlog, so the walk goes on
    _ = try f.commit(&.{.{ .refresh_lease = .{ .limit = 25 } }}, null);
    for (0..6) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 2), f.owner.counters.refetch_queued.load(.monotonic));
    for (name_dids[0..2]) |did| {
        const actor = (try f.actor(did)).?;
        try testing.expect(actor.refresh_due != 0);
        try testing.expect(actor.display_name.len > 0);
    }
    try testing.expectEqual(@as(u64, 0), (try f.actor(name_dids[2])).?.refresh_due);

    // the fetch settles both; a later walk with the same time matches neither
    for (name_dids[0..2]) |did| _ = try f.commit(&.{.{ .refresh_complete = .{ .did = did } }}, null);
    f.owner.options.refetch = .{ .pick = .handle_names, .before = f.now(), .apply = true };
    try f.restart();
    for (0..6) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 5), f.owner.counters.refetch_examined.load(.monotonic));
    try testing.expectEqual(@as(u64, 0), f.owner.counters.refetch_queued.load(.monotonic));
}

test "a name sweep step whose commit fails is walked again" {
    const f = try Fixture.create(.{});
    defer f.destroy();
    try seedNames(f);
    f.owner.options.refetch = .{ .pick = .handle_names, .before = std.math.maxInt(u64), .apply = true, .scan = 2 };
    const intruder = try Store.open(testing.allocator, testing.io, f.tmp.dir, "store", .{});
    intruder.close();
    for (0..8) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.reopens.load(.monotonic));
    try testing.expectEqual(@as(u64, 4), f.owner.counters.refetch_examined.load(.monotonic));
    for (name_dids[0..2]) |did| try testing.expect((try f.actor(did)).?.refresh_due != 0);
}

test "the rewrite pass brings every record to the store's format once and tells the index nothing" {
    const f = try Fixture.create(.{ .reencode = true, .reencode_scan = 2, .store = .{ .actor_format = .plain } });
    defer f.destroy();
    try seedOldScores(f);
    _ = f.owner.turn(0);
    // a store that writes the first format has nothing to bring forward
    try testing.expectEqual(@as(?u64, null), (try f.cursors()).actor_format);
    var before: [rescore_dids.len]store_mod.Actor = undefined;
    for (rescore_dids, &before) |did, *one| one.* = (try f.actor(did)).?;
    const logged = (try f.cursors()).next_change;

    f.owner.options.store.actor_format = .compact;
    try f.restart();
    _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 2), f.owner.counters.reencode_rewritten.load(.monotonic));
    try testing.expectEqual(@as(?u64, null), (try f.cursors()).actor_format);
    // a restart part-way walks again and passes over what is written
    try f.restart();
    for (0..5) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, rescore_dids.len), f.owner.counters.reencode_examined.load(.monotonic));
    try testing.expectEqual(@as(u64, rescore_dids.len - 2), f.owner.counters.reencode_rewritten.load(.monotonic));
    const done = try f.cursors();
    try testing.expectEqual(@as(?u64, 2), done.actor_format);
    try testing.expectEqual(logged, done.next_change);
    for (rescore_dids, before) |did, one| {
        var buf: store_mod.keys.Buf = undefined;
        try testing.expectEqual(@as(u8, 2), (try f.owner.store.db().get(try store_mod.keys.actor(&buf, did))).?[0]);
        try testing.expectEqualDeep(one, (try f.actor(did)).?);
    }

    try f.restart();
    for (0..3) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(u64, 0), f.owner.counters.reencode_examined.load(.monotonic));
}

test "the rewrite pass counts a record it cannot read and finishes" {
    const f = try Fixture.create(.{ .reencode = true, .reencode_scan = 2, .store = .{ .actor_format = .plain } });
    defer f.destroy();
    try seedOldScores(f);
    var buf: store_mod.keys.Buf = undefined;
    const key = try store_mod.keys.actor(&buf, rescore_dids[1]);
    try f.owner.store.db().put(key, &.{ 1, 3 });
    try f.owner.store.db().commit();

    f.owner.options.store.actor_format = .compact;
    try f.restart();
    for (0..6) |_| _ = f.owner.turn(0);
    try testing.expectEqual(@as(?u64, 2), (try f.cursors()).actor_format);
    try testing.expectEqual(@as(u64, 1), f.owner.counters.reencode_unreadable.load(.monotonic));
    try testing.expectEqual(@as(u64, rescore_dids.len - 1), f.owner.counters.reencode_rewritten.load(.monotonic));
    try testing.expectEqualSlices(u8, &.{ 1, 3 }, (try f.owner.store.db().get(key)).?);
}
