-- How many searches took how long, per hour, so a median or p95 can be read
-- for any past window; metrics.total_ms only gives an average. Counts the same
-- searches as metrics.searches: cache hits are left out.
-- Four bands to a doubling: band b holds 2^(b/4) up to 2^((b+1)/4) ms, and
-- band 0 also holds everything faster. Counted from the release that added it.
CREATE TABLE latency_bands (
  hour INTEGER NOT NULL,  -- Date.now() / 3_600_000
  band INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, band)
) WITHOUT ROWID;
