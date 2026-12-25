//! The one rule for an actor's stored `hidden` flag. Precedence, later wins:
//! a hiding label from the moderation service, a flagged handle, a blocked
//! domain, then the per-DID override.
//!
//! Bluesky's `!takedown` and `!suspend` do not hide an account hosted off
//! Bluesky while Blacksky's appview still serves it (`Elsewhere`). Blacksky
//! copies Bluesky's takedowns within hours and leaves out the accounts it
//! chose to keep, so its answer counts once the label is a day old.

const std = @import("std");
const record = @import("record.zig");
const time = @import("time.zig");

pub const bsky_moderation = "did:plc:ar7c4by46qjdydhdevvrndac";
pub const hiding_values = [_][]const u8{ "!hide", "!takedown", "!suspend", "spam" };

pub const Domains = std.StringHashMapUnmanaged(void);

/// Labels that take an account down on Bluesky's own app.
const takedown_values = [_][]const u8{ "!takedown", "!suspend" };

/// How old a takedown must be before Blacksky's answer about it counts.
pub const settle_seconds = 86_400;
/// How often an account that only Blacksky serves is asked about again.
pub const recheck_seconds = 7 * 86_400;

fn anyOf(values: []const []const u8, value: []const u8) bool {
    for (values) |one| if (std.mem.eql(u8, one, value)) return true;
    return false;
}

/// True for a takedown or suspension, whoever set it.
pub fn takesDown(value: []const u8) bool {
    return anyOf(&takedown_values, value);
}

/// Whether `label` is `source`'s and in force at `now`.
fn inForce(label: record.Label, source: []const u8, now: u64) bool {
    if (label.negated or !std.mem.eql(u8, label.source, source)) return false;
    if (label.expires.len == 0) return true;
    const at = time.parseMs(label.expires) orelse return true;
    return at > @as(i128, now) * 1000;
}

/// True for a PDS that Bluesky does not run. Bluesky's own hosts turn a
/// taken-down account off themselves.
pub fn offBluesky(pds: []const u8) bool {
    const from = if (std.mem.find(u8, pds, "://")) |at| at + 3 else 0;
    const rest = pds[from..];
    const host = rest[0 .. std.mem.findAny(u8, rest, "/:?#") orelse rest.len];
    if (std.mem.findScalar(u8, host, '.') == null or std.mem.findScalar(u8, host, '@') != null) return false;
    return !matchesDomain(host, "bsky.network") and !matchesDomain(host, "bsky.social");
}

/// The first second at which Blacksky's answer about a takedown created then
/// counts, or null when the time cannot be read or lies too far ahead.
pub fn settlesAt(created: []const u8, now: u64) ?u64 {
    const ms = time.parseMs(created) orelse return null;
    const at = std.math.cast(u64, @divFloor(ms, 1000)) orelse return null;
    return if (at > now +| settle_seconds) null else at + settle_seconds;
}

/// What the store last learned about an account from Blacksky's appview.
pub const Elsewhere = struct {
    pds: []const u8 = "",
    profile_source: record.ProfileSource = .none,
    profile_checked_at: u64 = 0,

    pub fn of(actor: record.Actor) Elsewhere {
        return .{ .pds = actor.pds, .profile_source = actor.profile_source, .profile_checked_at = actor.profile_checked_at };
    }

    /// Whether Blacksky, asked once `label` had settled, still served the
    /// account that `label` takes down.
    pub fn waives(self: Elsewhere, label: record.Label) bool {
        if (self.profile_source != .blacksky or !takesDown(label.value) or !offBluesky(self.pds)) return false;
        return self.profile_checked_at >= settlesAt(label.created, self.profile_checked_at) orelse return false;
    }
};

/// The stored flag is as of `now`: a label that expires later does not unhide
/// its actor until something recomputes it.
pub fn labelsHide(labels: []const record.Label, source: []const u8, now: u64, elsewhere: Elsewhere) bool {
    for (labels) |label| {
        if (inForce(label, source, now) and anyOf(&hiding_values, label.value) and !elsewhere.waives(label)) return true;
    }
    return false;
}

/// Whether Blacksky's answer decides if `actor` shows: it is hosted off
/// Bluesky, and Bluesky has taken it down.
pub fn takenDown(actor: record.Actor, source: []const u8, now: u64) bool {
    if (!offBluesky(actor.pds)) return false;
    for (actor.labels) |label| if (takesDown(label.value) and inForce(label, source, now)) return true;
    return false;
}

/// When an account that was just checked should be asked about next: once its
/// newest takedown settles, then every `recheck_seconds` for as long as
/// Blacksky serves it. 0 is never.
pub fn recheckAt(actor: record.Actor, source: []const u8, now: u64) u64 {
    if (actor.override == .hide or !takenDown(actor, source, now)) return 0;
    var settled: u64 = 0;
    for (actor.labels) |label| {
        if (takesDown(label.value) and inForce(label, source, now)) settled = @max(settled, settlesAt(label.created, now) orelse 0);
    }
    if (settled > now) return settled;
    return if (actor.profile_source == .blacksky) now + recheck_seconds else 0;
}

/// True when the handle is a blocked domain or sits under one. `domains`
/// holds lowercase names.
pub fn domainBlocked(handle: []const u8, domains: *const Domains) bool {
    if (handle.len == 0 or handle.len > 253 or domains.count() == 0) return false;
    var buf: [253]u8 = undefined;
    const lower = std.ascii.lowerString(&buf, handle);
    var at: usize = 0;
    while (true) {
        if (domains.contains(lower[at..])) return true;
        at = 1 + (std.mem.findScalarPos(u8, lower, at, '.') orelse return false);
    }
}

pub fn matchesDomain(handle: []const u8, domain: []const u8) bool {
    if (handle.len < domain.len) return false;
    const tail = handle[handle.len - domain.len ..];
    if (!std.ascii.eqlIgnoreCase(tail, domain)) return false;
    return handle.len == domain.len or handle[handle.len - domain.len - 1] == '.';
}

pub const Inputs = struct {
    labels: []const record.Label,
    handle: []const u8,
    override: record.Override,
    handle_flagged: bool,
    domain_blocked: bool,
    source: []const u8,
    now: u64,
    elsewhere: Elsewhere = .{},
};

pub fn resolveHidden(in: Inputs) bool {
    return switch (in.override) {
        .show => false,
        .hide => true,
        .none => labelsHide(in.labels, in.source, in.now, in.elsewhere) or in.handle_flagged or in.domain_blocked,
    };
}

const testing = std.testing;

fn sample(value: []const u8, source: []const u8) record.Label {
    return .{ .source = source, .uri = "did:plc:abc", .value = value, .created = "2026-01-01T00:00:00Z" };
}

test "only live labels from the moderation service hide" {
    const now = 1_794_355_200;
    for (hiding_values) |value| try testing.expect(labelsHide(&.{sample(value, bsky_moderation)}, bsky_moderation, now, .{}));
    try testing.expect(!labelsHide(&.{sample("!no-unauthenticated", bsky_moderation)}, bsky_moderation, now, .{}));
    try testing.expect(!labelsHide(&.{sample("spam", "did:plc:someoneelse")}, bsky_moderation, now, .{}));
    try testing.expect(!labelsHide(&.{}, bsky_moderation, now, .{}));

    var negated = sample("spam", bsky_moderation);
    negated.negated = true;
    try testing.expect(!labelsHide(&.{negated}, bsky_moderation, now, .{}));

    var expiring = sample("!hide", bsky_moderation);
    expiring.expires = "2026-11-11T00:00:00Z";
    try testing.expect(!labelsHide(&.{expiring}, bsky_moderation, now, .{}));
    try testing.expect(labelsHide(&.{expiring}, bsky_moderation, now - 1, .{}));
    expiring.expires = "not a date";
    try testing.expect(labelsHide(&.{expiring}, bsky_moderation, now, .{}));
    try testing.expect(labelsHide(&.{ negated, sample("x", bsky_moderation), sample("!suspend", bsky_moderation) }, bsky_moderation, now, .{}));
}

test "a domain block covers the apex and everything under it" {
    var domains: Domains = .empty;
    defer domains.deinit(testing.allocator);
    try testing.expect(!domainBlocked("spam.example", &domains));
    try domains.put(testing.allocator, "spam.example", {});
    try testing.expect(domainBlocked("spam.example", &domains));
    try testing.expect(domainBlocked("a.Spam.Example", &domains));
    try testing.expect(domainBlocked("a.b.spam.example", &domains));
    try testing.expect(!domainBlocked("notspam.example", &domains));
    try testing.expect(!domainBlocked("spam.example.org", &domains));
    try testing.expect(!domainBlocked("example", &domains));
    try testing.expect(!domainBlocked("", &domains));

    try testing.expect(matchesDomain("spam.example", "spam.example"));
    try testing.expect(matchesDomain("A.SPAM.example", "spam.example"));
    try testing.expect(!matchesDomain("notspam.example", "spam.example"));
    try testing.expect(!matchesDomain("example", "spam.example"));
}

test "the override is the final word" {
    const hiding = [_]record.Label{sample("!takedown", bsky_moderation)};
    const base: Inputs = .{ .labels = &.{}, .handle = "a.test", .override = .none, .handle_flagged = false, .domain_blocked = false, .source = bsky_moderation, .now = 0 };
    try testing.expect(!resolveHidden(base));
    var in = base;
    in.labels = &hiding;
    try testing.expect(resolveHidden(in));
    in.override = .show;
    try testing.expect(!resolveHidden(in));
    in = base;
    in.handle_flagged = true;
    try testing.expect(resolveHidden(in));
    in = base;
    in.domain_blocked = true;
    try testing.expect(resolveHidden(in));
    in.override = .show;
    try testing.expect(!resolveHidden(in));
    in = base;
    in.override = .hide;
    try testing.expect(resolveHidden(in));
}

test "a takedown does not hide an account off Bluesky that Blacksky still serves once it has settled" {
    var label = sample("!takedown", bsky_moderation);
    label.created = "2026-11-10T00:00:00Z";
    const created = 1_794_268_800;
    const now = created + 30 * 86_400;
    const served: Elsewhere = .{ .pds = "https://pds.example.com", .profile_source = .blacksky, .profile_checked_at = created + settle_seconds };
    try testing.expect(!labelsHide(&.{label}, bsky_moderation, now, served));
    try testing.expect(!resolveHidden(.{ .labels = &.{label}, .handle = "a.test", .override = .none, .handle_flagged = false, .domain_blocked = false, .source = bsky_moderation, .now = now, .elsewhere = served }));
    try testing.expect(resolveHidden(.{ .labels = &.{label}, .handle = "a.test", .override = .none, .handle_flagged = true, .domain_blocked = false, .source = bsky_moderation, .now = now, .elsewhere = served }));

    var other = served;
    other.profile_checked_at -= 1;
    try testing.expect(labelsHide(&.{label}, bsky_moderation, now, other));
    for ([_]record.ProfileSource{ .none, .bsky, .pds }) |source| {
        other = served;
        other.profile_source = source;
        try testing.expect(labelsHide(&.{label}, bsky_moderation, now, other));
    }
    for ([_][]const u8{ "", "https://morel.us-east.host.bsky.network", "https://bsky.social", "https://BSKY.social:443/", "https://me@pds.example.com", "https://localhost" }) |pds| {
        other = served;
        other.pds = pds;
        try testing.expect(labelsHide(&.{label}, bsky_moderation, now, other));
    }

    var suspended = label;
    suspended.value = "!suspend";
    try testing.expect(!labelsHide(&.{ label, suspended }, bsky_moderation, now, served));
    for ([_][]const u8{ "!hide", "spam" }) |value| {
        var one = label;
        one.value = value;
        try testing.expect(labelsHide(&.{ label, one }, bsky_moderation, now, served));
    }
    for ([_][]const u8{ "garbage", "2027-11-10T00:00:00Z", "1960-01-01T00:00:00Z" }) |unreadable| {
        var one = label;
        one.created = unreadable;
        try testing.expect(labelsHide(&.{one}, bsky_moderation, now, served));
    }
}

test "a taken-down account is asked about when its label settles, then weekly while Blacksky serves it" {
    var label = sample("!takedown", bsky_moderation);
    label.created = "2026-11-10T00:00:00Z";
    const created = 1_794_268_800;
    var actor: record.Actor = .{ .pds = "https://pds.example.com", .profile_source = .blacksky, .labels = &.{label} };
    try testing.expectEqual(@as(u64, created + settle_seconds), recheckAt(actor, bsky_moderation, created + 60));
    try testing.expectEqual(@as(u64, created + settle_seconds + recheck_seconds), recheckAt(actor, bsky_moderation, created + settle_seconds));
    actor.profile_source = .pds;
    try testing.expectEqual(@as(u64, created + settle_seconds), recheckAt(actor, bsky_moderation, created + 60));
    try testing.expectEqual(@as(u64, 0), recheckAt(actor, bsky_moderation, created + settle_seconds));

    actor.profile_source = .blacksky;
    actor.override = .hide;
    try testing.expectEqual(@as(u64, 0), recheckAt(actor, bsky_moderation, created + 60));
    actor.override = .show;
    try testing.expect(recheckAt(actor, bsky_moderation, created + 60) != 0);
    actor.pds = "https://morel.us-east.host.bsky.network";
    try testing.expectEqual(@as(u64, 0), recheckAt(actor, bsky_moderation, created + 60));
    actor.pds = "https://pds.example.com";
    label.negated = true;
    actor.labels = &.{label};
    try testing.expectEqual(@as(u64, 0), recheckAt(actor, bsky_moderation, created + 60));
}
