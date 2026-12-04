//! Runs a JavaScript torrent-search extension from a file and, optionally, a built-in source with the same query:
//! `cargo run --release --example ext_try -- <extension.js> "<query>" [<built-in source id>]`

use std::time::{Duration, Instant};

use flimmer::ext_js::{Limits, Sandbox, run_search};

fn report(label: &str, result: Result<Vec<flimmer::Hit>, String>, took: Duration) {
    match result {
        Ok(hits) => {
            println!("{label}: {} hits in {} ms", hits.len(), took.as_millis());
            for h in hits.iter().take(3) {
                println!(
                    "  {} | {} B | {} seeders | {}",
                    h.name, h.size, h.seeders, h.infohash
                );
            }
        }
        Err(e) => println!("{label}: error after {} ms: {e}", took.as_millis()),
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [path, query, rest @ ..] = args.as_slice() else {
        eprintln!("usage: ext_try <extension.js> <query> [<built-in source id>]");
        std::process::exit(2);
    };
    let code = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let http = flimmer::http_client().expect("http client");
    let limits = Limits::default();

    let mut starts = Vec::new();
    for _ in 0..5 {
        let t = Instant::now();
        drop(Sandbox::new(&http, &limits).await.expect("sandbox"));
        starts.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    println!(
        "runtime cold start (ms): {}",
        starts
            .iter()
            .map(|m| format!("{m:.2}"))
            .collect::<Vec<_>>()
            .join(", ")
    );

    let t = Instant::now();
    report(
        "js",
        run_search(&http, "ext", &code, query, &limits).await,
        t.elapsed(),
    );
    if let Some(id) = rest.first() {
        let t = Instant::now();
        report(id, flimmer::probe_source(id, query).await, t.elapsed());
    }
}
