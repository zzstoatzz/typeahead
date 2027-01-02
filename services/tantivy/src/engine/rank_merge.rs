use crate::{Error, Result};
use std::{cmp::Reverse, collections::BinaryHeap, time::Instant};
use tantivy::{
    DocAddress, Searcher, SegmentReader, TERMINATED,
    columnar::StrColumn,
    query::{Scorer, Weight},
};

pub(super) fn rank_key(rank: &StrColumn, doc: u32) -> Result<String> {
    let ordinal = rank
        .term_ords(doc)
        .next()
        .ok_or_else(|| Error::Storage("rank value missing".into()))?;
    let mut value = String::new();
    rank.ord_to_str(ordinal, &mut value)?;
    Ok(value)
}

/// Deleted documents passed between two looks at the clock.
const DEADLINE_STRIDE: usize = 1024;

/// The live matches of every segment, best rank first.
pub(super) struct RankMerge<'a> {
    segments: &'a [SegmentReader],
    ranks: &'a [Option<StrColumn>],
    excluded: &'a [std::sync::Arc<[u32]>],
    deadline: Option<Instant>,
    streams: Vec<Box<dyn Scorer>>,
    heads: BinaryHeap<Reverse<(std::sync::Arc<str>, usize, u32)>>,
    advance: Option<usize>,
    pub head_reads: usize,
}
impl<'a> RankMerge<'a> {
    /// `ranks` holds each segment's rank column in `segment_readers()` order.
    pub fn new(
        searcher: &'a Searcher,
        ranks: &'a [Option<StrColumn>],
        excluded: &'a [std::sync::Arc<[u32]>],
        weight: &dyn Weight,
        deadline: Option<Instant>,
    ) -> Result<Self> {
        let mut merge = Self {
            segments: searcher.segment_readers(),
            ranks,
            excluded,
            deadline,
            streams: Vec::new(),
            heads: BinaryHeap::new(),
            advance: None,
            head_reads: 0,
        };
        for (ordinal, segment) in merge.segments.iter().enumerate() {
            merge.streams.push(weight.scorer(segment, 1.0)?);
            merge.push_head(ordinal)?;
        }
        Ok(merge)
    }
    /// Offer the stream's next live document. A deleted one is passed over
    /// before its rank is read: that read is a dictionary lookup, and a pass
    /// that rewrites the best-ranked accounts leaves their old documents
    /// together at the front of every list they match.
    fn push_head(&mut self, ordinal: usize) -> Result<()> {
        let rank = self.ranks[ordinal]
            .as_ref()
            .ok_or_else(|| Error::Storage("rank column missing".into()))?;
        let scorer = &mut self.streams[ordinal];
        let mut passed = 0;
        while scorer.doc() != TERMINATED
            && (self.segments[ordinal].is_deleted(scorer.doc())
                || self.excluded[ordinal].binary_search(&scorer.doc()).is_ok())
        {
            scorer.advance();
            passed += 1;
            if passed % DEADLINE_STRIDE == 0
                && self
                    .deadline
                    .is_some_and(|deadline| Instant::now() >= deadline)
            {
                return Err(Error::Deadline);
            }
        }
        if scorer.doc() != TERMINATED {
            static KEYS: std::sync::LazyLock<super::immutable::Cache> =
                std::sync::LazyLock::new(|| super::immutable::Cache::new(65536));
            let doc = scorer.doc();
            let key = KEYS.read((self.segments[ordinal].segment_id(), doc), 128, || {
                rank_key(rank, doc)
            })?;
            self.heads.push(Reverse((key, ordinal, doc)));
            self.head_reads += 1;
        }
        Ok(())
    }
    pub fn next(&mut self) -> Result<Option<(String, DocAddress)>> {
        if let Some(ordinal) = self.advance.take() {
            self.streams[ordinal].advance();
            self.push_head(ordinal)?;
        }
        let Some(Reverse((key, ordinal, doc))) = self.heads.pop() else {
            return Ok(None);
        };
        self.advance = Some(ordinal);
        Ok(Some((
            key.to_string(),
            DocAddress::new(ordinal as u32, doc),
        )))
    }
}
