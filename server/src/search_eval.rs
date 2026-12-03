//! Offline measuring of the title search (`examples/search_eval.rs`): runs the real `/api/search` flow
//! (`api::search_page`, with every follow-up query) against recorded TMDB answers. Not used by the app.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
};

use crate::{
    known::Known,
    tmdb::{Dump, REQUEST_LANG, Tmdb},
};

/// One ranked result: `movie`/`tv`, TMDB id, shown title, year.
#[derive(Debug, Clone)]
pub struct Hit {
    pub kind: &'static str,
    pub id: u64,
    pub title: String,
    pub year: Option<i32>,
}

pub struct Bench {
    tmdb: Arc<Tmdb>,
    known: Known,
    lang: String,
    this_year: i32,
}

impl Bench {
    /// `record = false`: replay only, never the network (`token` may be empty). `record = true`: answers missing in
    /// `dump_dir` are asked from TMDB with `token` and stored. `known_file` is the frozen `known_titles.tsv`.
    pub fn new(token: String, lang: &str, dump_dir: PathBuf, record: bool, known_file: &Path, this_year: i32) -> std::io::Result<Self> {
        std::fs::create_dir_all(&dump_dir)?;
        let dump = Dump { dir: dump_dir, record, calls: Default::default(), misses: Default::default() };
        let tmdb = Arc::new(Tmdb::new(token, lang.to_owned(), lang.get(3..).unwrap_or("DE").to_owned()).with_dump(dump));
        Ok(Self { tmdb, known: Known::from_file(known_file)?, lang: lang.to_owned(), this_year })
    }

    /// The ranked results of page 1 for `query`, as the app would show them. Each search starts with an empty
    /// in-memory cache, so its call count is that of a first search.
    pub async fn search(&self, query: &str) -> Result<Vec<Hit>, String> {
        self.tmdb.clear_cache();
        let page = REQUEST_LANG
            .scope(self.lang.clone(), crate::api::search_page(&self.tmdb, &self.known, query.trim(), 1, self.this_year))
            .await
            .map_err(|e| format!("{e:?}"))?;
        Ok(page.results.into_iter().map(|h| Hit { kind: h.item.kind.as_str(), id: h.item.id, title: h.item.title, year: h.item.year }).collect())
    }

    /// TMDB answers asked for so far (past the in-memory cache) and replay misses.
    pub fn counts(&self) -> (u64, u64) {
        let d = self.tmdb.dump().expect("bench has a dump");
        (d.calls.load(Ordering::Relaxed), d.misses.load(Ordering::Relaxed))
    }
}
