//! Offline-Messplatz der Titel-Suche: führt den ECHTEN `/api/search`-Ablauf (`api::search_page` mit allen
//! Varianten-, Fix- und Fremdsprachen-Anfragen) für jede Anfrage aus `testsatz.json` aus, gegen aufgenommene TMDB-Antworten.
//!
//! Daten: `../../flimmer-scratch-data/search/` (oder `SEARCH_DATA`): `testsatz.json`, `known_titles.tsv` (eingefroren),
//! `dump/` (eine Datei je TMDB-Cache-Key, `sha256(key).json`). Der Dump bleibt im Scratch, nie ins Repo (TMDB: max. 6 Monate).
//!
//! Neu messen nach einer Änderung (Ordner `server`):
//!   cargo run --release --example search_eval                          # Replay ohne Netz, Tabelle + Fehlschläge
//!   cargo run --release --example search_eval -- --write messung_neu.md # dazu .md + .json (Ränge je Anfrage) im Datenordner
//! Vergleichbar ist ein Lauf nur mit "Cache-Misses: 0". Vergleich gegen `messung_ist.json` je Anfrage (gepaart).
//!
//! Neu aufnehmen (`--record`), wenn Misses > 0 sind: die Änderung stellt neue TMDB-Anfragen (andere Varianten, andere
//! Parameter, neue Endpunkte wie /search/collection, /discover, /person/...), oder neue Anfragen im Testsatz.
//!   cargo run --release --example search_eval -- --record
//! Record nimmt nur FEHLENDE Schlüssel auf (vorhandene Dateien bleiben, alte Messungen bleiben vergleichbar), Token aus
//! `../../flimmer/config.json` (oder `FLIMMER_CONFIG`), wird nie ausgegeben. Danach ohne `--record` messen.
//! Komplett neu ziehen (z. B. nach 6 Monaten): `dump/` leeren, `--record`, dann Ist neu messen.
//!
//! Teilmenge: `--split dev|test|all` (Standard all). Fest geschichtet je Kategorie (70 % dev, 30 % test) über einen
//! Hash aus `SPLIT_SEED` und der Anfrage-Nummer: nur auf dev abstimmen, test erst am Ende messen.
//!
//! Kennzahlen: Hit@k = ein akzeptierter Titel (testsatz `expected`) in den Top k; MRR@10 = Mittel 1/Rang (0 außerhalb
//! Top 10); Aufrufe = TMDB-Antworten je Suche bei leerem In-Memory-Cache.

use std::{
    collections::BTreeMap,
    fmt::Write as _,
    path::{Path, PathBuf},
    time::Duration,
};

use flimmer::search_eval::{Bench, Hit};
use futures_util::StreamExt;
use serde_json::{Value, json};

const LANG: &str = "de-DE";
/// Fixed "today" for the year bonus in ranking, so runs stay comparable.
const THIS_YEAR: i32 = 2026;
/// Fixed seed of the dev/test split; never change it once tuning started.
const SPLIT_SEED: u64 = 0x5EED_F11A;
/// Share of each category in dev.
const DEV_SHARE: f64 = 0.7;

fn data_dir() -> PathBuf {
    std::env::var_os("SEARCH_DATA").map_or_else(|| PathBuf::from("../../flimmer-scratch-data/search"), PathBuf::from)
}

fn read_token() -> String {
    let path = std::env::var_os("FLIMMER_CONFIG").map_or_else(|| PathBuf::from("../../flimmer/config.json"), PathBuf::from);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("cannot read {}", path.display()));
    // Never show serde's message: it could quote the token.
    let v: Value = serde_json::from_str(&text).unwrap_or_else(|_| panic!("config.json is not valid JSON"));
    let token = v.get("tmdb_read_token").and_then(Value::as_str).unwrap_or("").trim().to_owned();
    assert!(!token.is_empty() && !token.starts_with("PUT_YOUR"), "no TMDB token in config.json");
    token
}

struct Case {
    n: u64,
    query: String,
    category: String,
    expected: Vec<(String, u64)>,
}

struct Outcome {
    rank: Option<usize>,
    calls: u64,
    top: Vec<Hit>,
    error: Option<String>,
}

fn load_cases(dir: &Path) -> Vec<Case> {
    let text = std::fs::read_to_string(dir.join("testsatz.json")).expect("testsatz.json missing");
    let v: Value = serde_json::from_str(&text).expect("testsatz.json invalid");
    v["queries"]
        .as_array()
        .expect("queries")
        .iter()
        .map(|q| Case {
            n: q["n"].as_u64().unwrap_or(0),
            query: q["query"].as_str().unwrap_or("").to_owned(),
            category: q["category"].as_str().unwrap_or("").to_owned(),
            expected: q["expected"].as_array().into_iter().flatten().map(|e| (e["type"].as_str().unwrap_or("").to_owned(), e["id"].as_u64().unwrap_or(0))).collect(),
        })
        .collect()
}

/// FNV-1a of seed and query number: a fixed, platform-independent order within each category.
fn split_key(n: u64) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in SPLIT_SEED.to_le_bytes().into_iter().chain(n.to_le_bytes()) {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// Query numbers in dev: per category the first `DEV_SHARE` (rounded) by `split_key`.
fn dev_set(cases: &[Case]) -> std::collections::HashSet<u64> {
    let mut by_cat: BTreeMap<&str, Vec<u64>> = BTreeMap::new();
    for c in cases {
        by_cat.entry(c.category.as_str()).or_default().push(c.n);
    }
    let mut dev = std::collections::HashSet::new();
    for ns in by_cat.values_mut() {
        ns.sort_by_key(|n| split_key(*n));
        let k = (ns.len() as f64 * DEV_SHARE).round() as usize;
        dev.extend(ns.iter().take(k));
    }
    dev
}

#[derive(Default)]
struct Agg {
    n: usize,
    h1: usize,
    h5: usize,
    h10: usize,
    rr: f64,
    calls: u64,
}

impl Agg {
    fn add(&mut self, o: &Outcome) {
        self.n += 1;
        self.calls += o.calls;
        if let Some(r) = o.rank {
            self.h1 += usize::from(r <= 1);
            self.h5 += usize::from(r <= 5);
            self.h10 += usize::from(r <= 10);
            if r <= 10 {
                self.rr += 1.0 / r as f64;
            }
        }
    }

    fn row(&self, name: &str) -> String {
        let p = |x: usize| 100.0 * x as f64 / self.n.max(1) as f64;
        format!(
            "| {name} | {} | {:.1} | {:.1} | {:.1} | {:.3} | {:.1} |",
            self.n,
            p(self.h1),
            p(self.h5),
            p(self.h10),
            self.rr / self.n.max(1) as f64,
            self.calls as f64 / self.n.max(1) as f64
        )
    }
}

fn hit_str(h: &Hit) -> String {
    format!("{} ({}, {} {})", h.title, h.year.map_or("-".into(), |y| y.to_string()), h.kind, h.id)
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let record = args.iter().any(|a| a == "--record");
    let write = args.iter().position(|a| a == "--write").and_then(|i| args.get(i + 1)).cloned();
    let dir = data_dir();
    let split = args.iter().position(|a| a == "--split").and_then(|i| args.get(i + 1)).cloned().unwrap_or_else(|| "all".to_owned());
    let mut cases = load_cases(&dir);
    let dev = dev_set(&cases);
    match split.as_str() {
        "dev" => cases.retain(|c| dev.contains(&c.n)),
        "test" => cases.retain(|c| !dev.contains(&c.n)),
        "all" => {}
        other => panic!("--split dev|test|all, not {other}"),
    }
    let token = if record { read_token() } else { String::new() };
    let bench = Bench::new(token, LANG, dir.join("dump"), record, &dir.join("known_titles.tsv"), THIS_YEAR).expect("bench setup (known_titles.tsv?)");

    if record {
        // 6 searches at once; detached variant queries get time to land before the next batch
        let mut done = 0;
        for chunk in cases.chunks(6) {
            futures_util::stream::iter(chunk).for_each_concurrent(6, |c| { let b = &bench; async move { let _ = b.search(&c.query).await; } }).await;
            tokio::time::sleep(Duration::from_secs(2)).await;
            done += chunk.len();
            eprint!("\rrecorded {done}/{}", cases.len());
        }
        let (calls, _) = bench.counts();
        eprintln!("\nrecord done: {calls} TMDB answers asked (stored or already present). Now measure without --record.");
        return;
    }

    let mut outcomes = Vec::with_capacity(cases.len());
    for c in &cases {
        let before = bench.counts().0;
        let res = bench.search(&c.query).await;
        // detached follow-up queries finish within the replay; give them a moment so the count is this search's
        tokio::time::sleep(Duration::from_millis(5)).await;
        let calls = bench.counts().0 - before;
        let (hits, error) = match res {
            Ok(h) => (h, None),
            Err(e) => (Vec::new(), Some(e)),
        };
        let rank = hits.iter().position(|h| c.expected.iter().any(|(k, id)| k == h.kind && *id == h.id)).map(|i| i + 1);
        outcomes.push(Outcome { rank, calls, top: hits.into_iter().take(10).collect(), error });
    }
    let misses = bench.counts().1;

    let mut total = Agg::default();
    let mut by_cat: BTreeMap<&str, Agg> = BTreeMap::new();
    for (c, o) in cases.iter().zip(&outcomes) {
        total.add(o);
        by_cat.entry(c.category.as_str()).or_default().add(o);
    }
    let mut out = String::new();
    let _ = writeln!(out, "# Messung Titel-Suche (Replay, {LANG}, Jahr {THIS_YEAR})\n");
    let _ = writeln!(out, "Anfragen: {}, Cache-Misses: {misses}\n", cases.len());
    let _ = writeln!(out, "| Kategorie | n | Hit@1 % | Hit@5 % | Hit@10 % | MRR@10 | Aufrufe/Suche |\n|---|---|---|---|---|---|---|");
    for (name, a) in &by_cat {
        let _ = writeln!(out, "{}", a.row(name));
    }
    let _ = writeln!(out, "{}", total.row("**gesamt**"));
    let _ = writeln!(out, "\n## Fehlschläge (erwarteter Titel nicht auf Rang 1)\n");
    let _ = writeln!(out, "| # | Kategorie | Anfrage | Rang | Top-3 stattdessen |\n|---|---|---|---|---|");
    for (c, o) in cases.iter().zip(&outcomes) {
        if o.rank == Some(1) {
            continue;
        }
        let rank = o.rank.map_or("–".to_owned(), |r| r.to_string());
        let top = match &o.error {
            Some(e) => format!("Fehler: {e}"),
            None => o.top.iter().take(3).map(hit_str).collect::<Vec<_>>().join("; "),
        };
        let _ = writeln!(out, "| {} | {} | {} | {rank} | {top} |", c.n, c.category, c.query);
    }
    print!("{out}");

    if let Some(name) = write {
        let md = dir.join(&name);
        std::fs::write(&md, &out).expect("write report");
        let per: Vec<Value> = cases
            .iter()
            .zip(&outcomes)
            .map(|(c, o)| json!({ "n": c.n, "query": c.query, "category": c.category, "rank": o.rank, "calls": o.calls,
                "top": o.top.iter().map(|h| json!({ "type": h.kind, "id": h.id, "title": h.title, "year": h.year })).collect::<Vec<_>>() }))
            .collect();
        let js = md.with_extension("json");
        std::fs::write(&js, serde_json::to_string_pretty(&json!({ "misses": misses, "queries": per })).expect("json")).expect("write json");
        eprintln!("geschrieben: {} und {}", md.display(), js.display());
    }
    if misses > 0 {
        eprintln!("{misses} Cache-Misses: Lauf nicht vergleichbar, erst --record");
        std::process::exit(2);
    }
}
