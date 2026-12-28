use veon_protocol::{RoomSearchHit, RoomSearchPage};

pub(crate) const PAGE_SIZE: usize = 20;

pub(crate) fn page(mut hits: Vec<RoomSearchHit>) -> RoomSearchPage {
    let more = hits.len() > PAGE_SIZE;
    hits.truncate(PAGE_SIZE);
    let next = hits.last().filter(|_| more).map(|hit| hit.position);
    RoomSearchPage { hits, next }
}

pub(crate) fn excerpt(text: &str, match_start: usize) -> String {
    const WINDOW: usize = 184;
    let skip = match_start.saturating_sub(28);
    let mut chars = text.chars().skip(skip);
    let mut result = String::new();
    if skip > 0 {
        result.push('…');
    }
    result.extend(chars.by_ref().take(WINDOW));
    if chars.next().is_some() {
        result.push('…');
    }
    result
}
