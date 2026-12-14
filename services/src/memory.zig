//! What this process holds in memory, for `/health` and the heartbeat.
//!
//! `allocator` is `std.heap.smp_allocator` with a running total of what is
//! allocated and not yet freed. The smp allocator keeps every slab of small
//! slots it ever mapped, so resident memory alone cannot tell a leak from
//! freed slots: `rss_anon_kb` less `small_bytes` and `large_bytes` is what
//! freed slots, thread stacks and everything allocated elsewhere hold.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Alignment = std.mem.Alignment;

const smp = std.heap.smp_allocator;

pub const allocator: Allocator = .{ .ptr = undefined, .vtable = &.{
    .alloc = alloc,
    .resize = resize,
    .remap = remap,
    .free = free,
} };

pub const Heap = struct {
    /// Bytes asked for and not freed.
    requested_bytes: u64 = 0,
    /// The slots holding the small ones, each a power of two.
    small_bytes: u64 = 0,
    /// The pages holding the large ones, which a free returns to the system.
    large_bytes: u64 = 0,
};

/// One thread's share of the totals. Memory freed on another thread than the
/// one that allocated it takes a share below zero; only the sum means
/// anything.
const Share = struct {
    requested: std.atomic.Value(i64) align(std.atomic.cache_line) = .init(0),
    small: std.atomic.Value(i64) = .init(0),
    large: std.atomic.Value(i64) = .init(0),
};

var shares: [16]Share = @splat(.{});
var threads: std.atomic.Value(u32) = .init(0);
threadlocal var mine: ?*Share = null;

fn share() *Share {
    return mine orelse {
        const taken = &shares[threads.fetchAdd(1, .monotonic) % shares.len];
        mine = taken;
        return taken;
    };
}

/// The allocator's own rule: above this it maps an allocation by itself.
const largest_slot = 32 * 1024;

const Footprint = union(enum) { small: usize, large: usize };

fn footprint(len: usize, alignment: Alignment) Footprint {
    const needed = @max(len, alignment.toByteUnits(), @sizeOf(usize));
    if (needed > largest_slot) return .{ .large = std.mem.alignForward(usize, len, std.heap.pageSize()) };
    return .{ .small = std.math.ceilPowerOfTwoAssert(usize, needed) };
}

fn count(len: usize, alignment: Alignment, sign: i64) void {
    const s = share();
    _ = s.requested.fetchAdd(sign * @as(i64, @intCast(len)), .monotonic);
    switch (footprint(len, alignment)) {
        .small => |bytes| _ = s.small.fetchAdd(sign * @as(i64, @intCast(bytes)), .monotonic),
        .large => |bytes| _ = s.large.fetchAdd(sign * @as(i64, @intCast(bytes)), .monotonic),
    }
}

fn alloc(_: *anyopaque, len: usize, alignment: Alignment, ra: usize) ?[*]u8 {
    const got = smp.rawAlloc(len, alignment, ra) orelse return null;
    count(len, alignment, 1);
    return got;
}

fn resize(_: *anyopaque, memory: []u8, alignment: Alignment, new_len: usize, ra: usize) bool {
    if (!smp.rawResize(memory, alignment, new_len, ra)) return false;
    count(memory.len, alignment, -1);
    count(new_len, alignment, 1);
    return true;
}

fn remap(_: *anyopaque, memory: []u8, alignment: Alignment, new_len: usize, ra: usize) ?[*]u8 {
    const got = smp.rawRemap(memory, alignment, new_len, ra) orelse return null;
    count(memory.len, alignment, -1);
    count(new_len, alignment, 1);
    return got;
}

fn free(_: *anyopaque, memory: []u8, alignment: Alignment, ra: usize) void {
    count(memory.len, alignment, -1);
    smp.rawFree(memory, alignment, ra);
}

/// The totals now. Other threads keep allocating while the shares are read,
/// so the sum is near the truth and not an instant of it.
pub fn heap() Heap {
    var requested: i64 = 0;
    var small: i64 = 0;
    var large: i64 = 0;
    for (&shares) |*s| {
        requested += s.requested.load(.monotonic);
        small += s.small.load(.monotonic);
        large += s.large.load(.monotonic);
    }
    return .{
        .requested_bytes = @intCast(@max(requested, 0)),
        .small_bytes = @intCast(@max(small, 0)),
        .large_bytes = @intCast(@max(large, 0)),
    };
}

const testing = std.testing;

test "the totals follow every allocation, resize and free" {
    const before = heap();
    var list: std.ArrayList(u8) = .empty;
    try list.ensureTotalCapacityPrecise(allocator, 100);
    try testing.expectEqual(before.requested_bytes + 100, heap().requested_bytes);
    try testing.expectEqual(before.small_bytes + 128, heap().small_bytes);
    try testing.expectEqual(before.large_bytes, heap().large_bytes);

    try list.ensureTotalCapacityPrecise(allocator, 120);
    try testing.expectEqual(before.requested_bytes + 120, heap().requested_bytes);
    try testing.expectEqual(before.small_bytes + 128, heap().small_bytes);

    try list.ensureTotalCapacityPrecise(allocator, 1_000_000);
    const grown = heap();
    try testing.expectEqual(before.requested_bytes + 1_000_000, grown.requested_bytes);
    try testing.expectEqual(before.small_bytes, grown.small_bytes);
    try testing.expectEqual(before.large_bytes + std.mem.alignForward(usize, 1_000_000, std.heap.pageSize()), grown.large_bytes);

    list.deinit(allocator);
    try testing.expectEqual(before, heap());
}

test "memory freed on another thread leaves the totals where they were" {
    const before = heap();
    const held = try allocator.alloc(u8, 5000);
    const other = try std.Thread.spawn(.{}, struct {
        fn run(memory: []u8) void {
            allocator.free(memory);
        }
    }.run, .{held});
    other.join();
    try testing.expectEqual(before, heap());
}

test "a slot is the size the smp allocator gives it" {
    // It resizes in place only within one slot size, which shows the sizes.
    for ([_]usize{ 1, 8, 9, 100, 4096, 20_000, largest_slot }) |len| {
        const slot = footprint(len, .@"1").small;
        const memory = smp.rawAlloc(len, .@"1", @returnAddress()).?[0..len];
        defer smp.rawFree(memory, .@"1", @returnAddress());
        try testing.expect(smp.rawResize(memory, .@"1", slot, @returnAddress()));
        try testing.expect(!smp.rawResize(memory, .@"1", slot + 1, @returnAddress()));
    }
    try testing.expect(footprint(largest_slot + 1, .@"1") == .large);
}
