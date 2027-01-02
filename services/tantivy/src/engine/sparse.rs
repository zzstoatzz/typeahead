//! Reuse posting locations from the bounded planning walk. Only completed
//! segments enter the plan. A missing entry or a dense range uses Tantivy's
//! ordinary range scorer, including when retrying without relaxation.
use super::{Bound, Field, RangeQuery, Term, range_end};
use tantivy::query::{ConstScorer, EnableScoring, Explanation, Query, Scorer, Weight};
use tantivy::schema::IndexRecordOption;
use tantivy::{DocSet, Result, SegmentReader, TERMINATED};

pub(super) type Ranges = Vec<(tantivy::index::SegmentId, Vec<tantivy::postings::TermInfo>)>;
#[derive(Debug, Clone)]
pub(super) struct Prefix(pub Field, pub String, pub std::sync::Arc<Ranges>);

struct Plan(Prefix, Box<dyn Weight>);
impl Query for Prefix {
    fn weight(&self, mode: EnableScoring<'_>) -> Result<Box<dyn Weight>> {
        let dense = RangeQuery::new(
            Bound::Included(Term::from_field_text(self.0, &self.1)),
            Bound::Excluded(Term::from_field_bytes(self.0, &range_end(&self.1))),
        )
        .weight(mode)?;
        Ok(Box::new(Plan(self.clone(), dense)))
    }
}

struct Hits(Vec<u32>, usize);
impl DocSet for Hits {
    fn doc(&self) -> u32 {
        self.0.get(self.1).copied().unwrap_or(TERMINATED)
    }
    fn advance(&mut self) -> u32 {
        self.1 += 1;
        self.doc()
    }
    fn size_hint(&self) -> u32 {
        self.0.len().saturating_sub(self.1) as u32
    }
}

impl Weight for Plan {
    fn explain(&self, reader: &SegmentReader, doc: u32) -> Result<Explanation> {
        self.1.explain(reader, doc)
    }
    fn scorer(&self, reader: &SegmentReader, boost: f32) -> Result<Box<dyn Scorer>> {
        let Prefix(field, _, ranges) = &self.0;
        let Some((_, infos)) = ranges.iter().find(|(id, _)| *id == reader.segment_id()) else {
            return self.1.scorer(reader, boost);
        };
        if infos.is_empty() {
            return Ok(Box::new(ConstScorer::new(Hits(vec![], 0), boost)));
        }
        let index = reader.inverted_index(*field)?;
        const MAX_SPARSE_DOCS: u64 = 4096;
        let count = infos
            .iter()
            .map(|info| u64::from(info.doc_freq))
            .sum::<u64>();
        if count > MAX_SPARSE_DOCS {
            return self.1.scorer(reader, boost);
        }
        let mut docs = Vec::with_capacity(count as usize);
        for info in infos {
            let mut postings = index.read_postings_from_terminfo(info, IndexRecordOption::Basic)?;
            while postings.doc() != TERMINATED {
                docs.push(postings.doc());
                postings.advance();
            }
        }
        docs.sort_unstable();
        docs.dedup();
        Ok(Box::new(ConstScorer::new(Hits(docs, 0), boost)))
    }
}
