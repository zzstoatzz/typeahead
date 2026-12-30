//! Texts that many actor records share, each stored as its position here.
//!
//! Stored records hold these positions, so the lists only ever grow at the
//! end: nothing is reordered, edited or removed. A text that is missing is
//! stored in full, which costs bytes and nothing else. A build refuses a
//! position past its own list, so adding a text also moves up the oldest
//! build a slot can go back to. Taken from 2,788
//! sampled records, 2026-12-22.

const std = @import("std");

pub const hosts = [_][]const u8{
    "https://jellybaby.us-east.host.bsky.network",
    "https://stropharia.us-west.host.bsky.network",
    "https://fibercap.us-west.host.bsky.network",
    "https://chalciporus.us-west.host.bsky.network",
    "https://auriporia.us-west.host.bsky.network",
    "https://phellinus.us-west.host.bsky.network",
    "https://poisonpie.us-west.host.bsky.network",
    "https://brittlegill.us-west.host.bsky.network",
    "https://rhizopogon.us-west.host.bsky.network",
    "https://discina.us-west.host.bsky.network",
    "https://oyster.us-east.host.bsky.network",
    "https://porcini.us-east.host.bsky.network",
    "https://shimeji.us-east.host.bsky.network",
    "https://amanita.us-east.host.bsky.network",
    "https://agaric.us-west.host.bsky.network",
    "https://lepista.us-west.host.bsky.network",
    "https://puffball.us-east.host.bsky.network",
    "https://maitake.us-west.host.bsky.network",
    "https://enoki.us-east.host.bsky.network",
    "https://boletus.us-west.host.bsky.network",
    "https://shiitake.us-east.host.bsky.network",
    "https://lionsmane.us-east.host.bsky.network",
    "https://chaga.us-west.host.bsky.network",
    "https://russula.us-west.host.bsky.network",
    "https://morel.us-east.host.bsky.network",
    "https://witchesbutter.us-west.host.bsky.network",
    "https://inkcap.us-east.host.bsky.network",
    "https://ganoderma.us-west.host.bsky.network",
    "https://hydnum.us-west.host.bsky.network",
    "https://panus.us-west.host.bsky.network",
    "https://shaggymane.us-west.host.bsky.network",
    "https://conocybe.us-west.host.bsky.network",
    "https://bankera.us-west.host.bsky.network",
    "https://scalycap.us-west.host.bsky.network",
    "https://magic.us-west.host.bsky.network",
    "https://entoloma.us-west.host.bsky.network",
    "https://helvella.us-east.host.bsky.network",
    "https://scarletina.us-east.host.bsky.network",
    "https://button.us-west.host.bsky.network",
    "https://chanterelle.us-west.host.bsky.network",
    "https://earthstar.us-east.host.bsky.network",
    "https://panthercap.us-east.host.bsky.network",
    "https://gomphus.us-west.host.bsky.network",
    "https://waxcap.us-west.host.bsky.network",
    "https://cremini.us-west.host.bsky.network",
    "https://matsutake.us-west.host.bsky.network",
    "https://fuzzyfoot.us-west.host.bsky.network",
    "https://stinkhorn.us-west.host.bsky.network",
    "https://velvetfoot.us-east.host.bsky.network",
    "https://woodear.us-west.host.bsky.network",
    "https://calocybe.us-west.host.bsky.network",
    "https://meadow.us-east.host.bsky.network",
    "https://reishi.us-east.host.bsky.network",
    "https://psathyrella.us-west.host.bsky.network",
    "https://verpa.us-west.host.bsky.network",
    "https://milkcap.us-west.host.bsky.network",
    "https://cordyceps.us-west.host.bsky.network",
    "https://yellowfoot.us-west.host.bsky.network",
    "https://leccinum.us-west.host.bsky.network",
    "https://woodtuft.us-west.host.bsky.network",
    "https://hygrophorus.us-west.host.bsky.network",
    "https://elfcup.us-east.host.bsky.network",
    "https://blewit.us-west.host.bsky.network",
    "https://lobster.us-east.host.bsky.network",
    "https://gomphidius.us-west.host.bsky.network",
    "https://splitgill.us-east.host.bsky.network",
    "https://bracket.us-west.host.bsky.network",
    "https://truffle.us-east.host.bsky.network",
    "https://oysterling.us-west.host.bsky.network",
    "https://agrocybe.us-west.host.bsky.network",
    "https://hebeloma.us-west.host.bsky.network",
    "https://mycena.us-west.host.bsky.network",
    "https://mazegill.us-west.host.bsky.network",
    "https://parasol.us-east.host.bsky.network",
    "https://hollowfoot.us-west.host.bsky.network",
    "https://cortinarius.us-west.host.bsky.network",
    "https://pioppino.us-west.host.bsky.network",
    "https://polypore.us-west.host.bsky.network",
    "https://dapperling.us-west.host.bsky.network",
    "https://suillus.us-west.host.bsky.network",
    "https://coral.us-east.host.bsky.network",
    "https://rooter.us-west.host.bsky.network",
    "https://goldenear.us-west.host.bsky.network",
    "https://blusher.us-east.host.bsky.network",
    "https://grisette.us-west.host.bsky.network",
    "https://pholiota.us-west.host.bsky.network",
    "https://mottlegill.us-west.host.bsky.network",
    "https://pds-e09a0bfc.us-east.host.bsky.network",
    "https://eurosky.social",
    "https://certified.one",
    "https://pds.wsocial.network",
    "https://pds.clear.community",
};

/// `associated` objects as `profile.associated` writes them.
pub const associated = [_][]const u8{
    "{\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"following\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"all\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"none\",\"allowGroupInvites\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowGroupInvites\":\"none\",\"allowIncoming\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"following\",\"allowGroupInvites\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowGroupInvites\":\"none\",\"allowIncoming\":\"following\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"all\",\"allowGroupInvites\":\"all\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowGroupInvites\":\"all\",\"allowIncoming\":\"all\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"following\",\"allowGroupInvites\":\"following\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowGroupInvites\":\"following\",\"allowIncoming\":\"following\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowIncoming\":\"all\",\"allowGroupInvites\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"chat\":{\"allowGroupInvites\":\"none\",\"allowIncoming\":\"all\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":2,\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":3,\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":4,\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"starterPacks\":1,\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"chat\":{\"allowIncoming\":\"following\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"chat\":{\"allowIncoming\":\"all\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"chat\":{\"allowIncoming\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"starterPacks\":1,\"chat\":{\"allowIncoming\":\"following\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"starterPacks\":1,\"chat\":{\"allowIncoming\":\"all\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"lists\":1,\"starterPacks\":1,\"chat\":{\"allowIncoming\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"followers\"}}",
    "{\"activitySubscription\":{\"allowSubscriptions\":\"none\"}}",
    "{\"activitySubscription\":{\"allowSubscriptions\":\"mutuals\"}}",
    "{\"chat\":{\"allowIncoming\":\"none\"},\"activitySubscription\":{\"allowSubscriptions\":\"none\"}}",
};

fn Index(comptime list: []const []const u8) type {
    return struct {
        const map: std.StaticStringMap(u16) = .initComptime(pairs: {
            @setEvalBranchQuota(100_000);
            var out: [list.len]struct { []const u8, u16 } = undefined;
            for (list, &out, 0..) |text, *pair, i| pair.* = .{ text, i };
            break :pairs out;
        });
    };
}

pub fn host(text: []const u8) ?u16 {
    return Index(&hosts).map.get(text);
}

pub fn associatedText(text: []const u8) ?u16 {
    return Index(&associated).map.get(text);
}

test "every listed text is found at its own position" {
    for (hosts, 0..) |text, i| try std.testing.expectEqual(@as(?u16, @intCast(i)), host(text));
    for (associated, 0..) |text, i| try std.testing.expectEqual(@as(?u16, @intCast(i)), associatedText(text));
    try std.testing.expectEqual(null, host("https://pds.example.com"));
}

// A round trip through today's dictionary cannot catch a reordered table.
// Compare the published prefix with d8200d5. Pin new positions on append.
test "compact records keep their published dictionary positions" {
    inline for (.{ "hosts", "associated" }, .{ &hosts, &associated }) |field, entries| {
        var old = std.mem.splitScalar(u8, std.mem.trimEnd(u8, @embedFile("fixtures/" ++ field ++ ".txt"), "\n"), '\n');
        var i: usize = 0;
        while (old.next()) |expected| : (i += 1) {
            try std.testing.expect(i < entries.len);
            try std.testing.expectEqualStrings(expected, entries[i]);
        }
    }
}
