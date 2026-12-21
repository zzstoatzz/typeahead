//! What this process holds in memory, for `/health` and the heartbeat, and
//! the allocator that holds it.
//!
//! `allocator` is glibc's malloc with a running total of what is allocated
//! and not yet freed. `configure` caps malloc at four arenas and fixes both
//! its trim threshold and the size from which an allocation gets a mapping
//! of its own at 128 KiB, so a large transient buffer goes back to the
//! system when freed. `trim` hands the free pages inside the
//! arenas back too; the heartbeat calls it once a minute. This is the setup
//! zat.dev's zlay and stream run with (`MALLOC_ARENA_MAX=4`,
//! `MALLOC_TRIM_THRESHOLD_=131072`, periodic `malloc_trim`).
//!
//! The store used `std.heap.smp_allocator` until 2026-12-15. It never unmaps
//! a slab and puts a freed slot on the free list of the CPU slot the freeing
//! thread holds; an allocation looks at its own list and one other before it
//! maps a new slab. Those lists held 89 MB on slot A and 85 MB on slot B, two
//! thirds of it in 4 to 32 KiB slots, beside 23 MB of live slots, and resident
//! memory grew 2 to 4 MB an hour while the live heap stayed level.
//!
//! Elsewhere than Linux with glibc, `allocator` is the platform's malloc and
//! `configure`, `trim` and `malloc` do nothing.

const std = @import("std");
const builtin = @import("builtin");
const Allocator = std.mem.Allocator;
const Alignment = std.mem.Alignment;

const c = std.heap.c_allocator;
const glibc = builtin.os.tag == .linux and builtin.abi.isGnu();

pub const allocator: Allocator = .{ .ptr = undefined, .vtable = &.{
    .alloc = alloc,
    .resize = resize,
    .remap = remap,
    .free = free,
} };

pub const Heap = struct {
    /// Bytes asked for and not freed.
    requested_bytes: u64 = 0,
};

/// What glibc says it holds (`mallinfo`). Its fields are C ints, read here
/// as unsigned, so each is right up to 4 GiB.
pub const Malloc = struct {
    /// Allocated from the arenas, and mapped for allocations of their own.
    in_use_bytes: u64 = 0,
    /// Freed and kept in the arenas. `trim` gives the whole pages of it back
    /// to the system, but they stay counted here.
    free_bytes: u64 = 0,
    /// The allocations that have a mapping of their own.
    mapped_bytes: u64 = 0,
};

/// One thread's share of the total. Memory freed on another thread than the
/// one that allocated it takes a share below zero; only the sum means
/// anything.
const Share = struct {
    requested: std.atomic.Value(i64) align(std.atomic.cache_line) = .init(0),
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

fn count(len: usize, sign: i64) void {
    _ = share().requested.fetchAdd(sign * @as(i64, @intCast(len)), .monotonic);
}

fn alloc(_: *anyopaque, len: usize, alignment: Alignment, ra: usize) ?[*]u8 {
    const got = c.rawAlloc(len, alignment, ra) orelse return null;
    count(len, 1);
    return got;
}

fn resize(_: *anyopaque, memory: []u8, alignment: Alignment, new_len: usize, ra: usize) bool {
    if (!c.rawResize(memory, alignment, new_len, ra)) return false;
    count(memory.len, -1);
    count(new_len, 1);
    return true;
}

fn remap(_: *anyopaque, memory: []u8, alignment: Alignment, new_len: usize, ra: usize) ?[*]u8 {
    const got = c.rawRemap(memory, alignment, new_len, ra) orelse return null;
    count(memory.len, -1);
    count(new_len, 1);
    return got;
}

fn free(_: *anyopaque, memory: []u8, alignment: Alignment, ra: usize) void {
    count(memory.len, -1);
    c.rawFree(memory, alignment, ra);
}

/// The total now. Other threads keep allocating while the shares are read,
/// so the sum is near the truth and not an instant of it.
pub fn heap() Heap {
    var requested: i64 = 0;
    for (&shares) |*s| requested += s.requested.load(.monotonic);
    return .{ .requested_bytes = @intCast(@max(requested, 0)) };
}

const Mallinfo = extern struct {
    arena: c_int,
    ordblks: c_int,
    smblks: c_int,
    hblks: c_int,
    hblkhd: c_int,
    usmblks: c_int,
    fsmblks: c_int,
    uordblks: c_int,
    fordblks: c_int,
    keepcost: c_int,
};

const libc = struct {
    extern "c" fn mallopt(param: c_int, value: c_int) c_int;
    extern "c" fn malloc_trim(pad: usize) c_int;
    extern "c" fn mallinfo() Mallinfo;
};

const M_TRIM_THRESHOLD = -1;
const M_MMAP_THRESHOLD = -3;
const M_ARENA_MAX = -8;

pub const arena_max = 4;
/// Both the trim threshold and the size from which an allocation is mapped
/// by itself. glibc raises the second after each free of a mapped one unless
/// either is set; the environment pair zlay runs with sets the first.
pub const threshold = 128 * 1024;

/// Before the first allocation from a second thread, so every arena is
/// made under the cap.
pub fn configure() void {
    if (!glibc) return;
    _ = libc.mallopt(M_ARENA_MAX, arena_max);
    _ = libc.mallopt(M_TRIM_THRESHOLD, threshold);
    _ = libc.mallopt(M_MMAP_THRESHOLD, threshold);
}

/// Give the free pages in every arena back to the system. Whether any were.
pub fn trim() bool {
    if (!glibc) return false;
    return libc.malloc_trim(0) != 0;
}

pub fn malloc() Malloc {
    if (!glibc) return .{};
    const info = libc.mallinfo();
    return .{
        .in_use_bytes = unsigned(info.uordblks) + unsigned(info.hblkhd),
        .free_bytes = unsigned(info.fordblks),
        .mapped_bytes = unsigned(info.hblkhd),
    };
}

fn unsigned(value: c_int) u64 {
    return @as(u32, @bitCast(value));
}

const testing = std.testing;

test "the total follows every allocation, resize and free" {
    const before = heap();
    var list: std.ArrayList(u8) = .empty;
    try list.ensureTotalCapacityPrecise(allocator, 100);
    try testing.expectEqual(before.requested_bytes + 100, heap().requested_bytes);

    try list.ensureTotalCapacityPrecise(allocator, 1_000_000);
    try testing.expectEqual(before.requested_bytes + 1_000_000, heap().requested_bytes);

    list.deinit(allocator);
    try testing.expectEqual(before, heap());
}

fn freeAll(buffers: []const []u8) void {
    for (buffers) |buffer| allocator.free(buffer);
}

test "memory freed on another thread leaves the total where it was" {
    const before = heap();
    const held = try allocator.alloc(u8, 5000);
    const other = try std.Thread.spawn(.{}, freeAll, .{&[_][]u8{held}});
    other.join();
    try testing.expectEqual(before, heap());
}

fn rssAnonKb() !u64 {
    var buf: [4096]u8 = undefined;
    const file = try std.Io.Dir.openFileAbsolute(testing.io, "/proc/self/status", .{});
    defer file.close(testing.io);
    const n = try file.readStreaming(testing.io, &.{&buf});
    var lines = std.mem.splitScalar(u8, buf[0..n], '\n');
    while (lines.next()) |line| {
        const rest = std.mem.cutPrefix(u8, line, "RssAnon:") orelse continue;
        var fields = std.mem.tokenizeAny(u8, rest, " \t");
        return std.fmt.parseInt(u64, fields.next() orelse break, 10);
    }
    return error.NoRssAnon;
}

test "buffers freed on another thread go back to the system" {
    // With the smp allocator these stayed on the free list of whichever CPU
    // slot the freeing thread held, and resident memory never came down.
    configure();
    var buffers: [4096][]u8 = undefined;
    for (&buffers, 0..) |*buffer, i| {
        buffer.* = try allocator.alloc(u8, @as(usize, 4096) << @intCast(i % 4));
        @memset(buffer.*, 1);
    }
    const large = try allocator.alloc(u8, threshold);
    @memset(large, 1);
    if (glibc) try testing.expect(malloc().mapped_bytes >= large.len);
    const held = if (glibc) try rssAnonKb() else 0;

    const other = try std.Thread.spawn(.{}, freeAll, .{&buffers});
    other.join();
    allocator.free(large);
    _ = trim();
    if (glibc) {
        // 4096 buffers of 4 to 32 KiB hold 60 MiB.
        const freed = held -| try rssAnonKb();
        try testing.expect(freed > 40 * 1024);
    }
}
