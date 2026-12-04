//! Sandboxed JavaScript for extensions (QuickJS through rquickjs). Every call gets its own runtime with a
//! memory, stack and time limit. A script sees the language itself (RegExp, JSON, Promise), `fetch` (HTTP and
//! HTTPS over the server's client), `$html` (a small HTML selector helper) and `console`; no files, no
//! processes, no modules.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, Promise, prelude::Async};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::release::{Hit, parse_magnet, parse_size};

/// What one call may use.
#[derive(Clone, Debug)]
pub struct Limits {
    pub memory: usize,
    pub stack: usize,
    /// Wall time of the whole call, network included.
    pub time: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            memory: 64 << 20,
            stack: 512 << 10,
            time: Duration::from_secs(30),
        }
    }
}

const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const FETCH_MAX_BYTES: usize = 8 << 20;

/// What the script runs on before the extension: wraps the raw host functions and adds the helpers.
const PRELUDE: &str = r#"(() => {
  const hostFetch = globalThis.__host_fetch, hostLog = globalThis.__host_log;
  delete globalThis.__host_fetch; delete globalThis.__host_log;
  const show = a => a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
  globalThis.console = { log: (...a) => hostLog('info', show(a)), info: (...a) => hostLog('info', show(a)), warn: (...a) => hostLog('warn', show(a)), error: (...a) => hostLog('error', show(a)) };
  globalThis.fetch = async (url, opts = {}) => {
    let body = opts.body;
    if (body != null && typeof body !== 'string') body = JSON.stringify(body);
    const r = JSON.parse(await hostFetch(JSON.stringify({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: body ?? null })));
    if (r.error) throw new Error('fetch ' + url + ': ' + r.error);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, headers: r.headers, text: async () => r.text, json: async () => JSON.parse(r.text) };
  };
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const decode = s => s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return entities[e.toLowerCase()] ?? m;
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
  const attrsOf = s => {
    const out = {};
    for (const m of s.matchAll(/([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '');
    return out;
  };
  const parseSel = sel => {
    const m = /^([a-zA-Z][\w-]*|\*)?((?:[.#][\w-]+|\[[\w-]+(?:=(?:"[^"]*"|'[^']*'|[^\]]*))?\])*)$/.exec(sel);
    if (!m) throw new Error('unsupported selector: ' + sel);
    const want = { tag: m[1] && m[1] !== '*' ? m[1].toLowerCase() : null, cls: [], id: null, attrs: [] };
    for (const p of m[2].matchAll(/([.#])([\w-]+)|\[([\w-]+)(?:=("[^"]*"|'[^']*'|[^\]]*))?\]/g)) {
      if (p[1] === '.') want.cls.push(p[2]);
      else if (p[1] === '#') want.id = p[2];
      else want.attrs.push([p[3].toLowerCase(), p[4] == null ? null : p[4].replace(/^["']|["']$/g, '')]);
    }
    return want;
  };
  const fits = (want, name, a) => (!want.tag || want.tag === name) && (!want.id || a.id === want.id)
    && want.cls.every(c => (a.class || '').split(/\s+/).includes(c))
    && want.attrs.every(([k, v]) => k in a && (v === null || a[k] === v));
  const closeOf = (html, name, after) => {
    const re = new RegExp('<(/?)' + name + '(?=[\\s>/])[^>]*>', 'gi');
    re.lastIndex = after;
    let depth = 1, m;
    while ((m = re.exec(html))) {
      if (m[1]) { if (--depth === 0) return [m.index, re.lastIndex]; }
      else if (!m[0].endsWith('/>')) depth++;
    }
    return [html.length, html.length];
  };
  class Node {
    constructor(outer, name = '', attrs = {}, inner = outer) { this.outer = outer; this.name = name; this.attrs = attrs; this.inner = inner; }
    select(selector) {
      let nodes = [this];
      for (const part of String(selector).trim().split(/\s+/)) { const want = parseSel(part); nodes = nodes.flatMap(n => n.find(want)); }
      return nodes;
    }
    find(want) {
      const out = [], html = this.inner, re = /<([a-zA-Z][\w-]*)(\s[^>]*)?>/g;
      let m;
      while ((m = re.exec(html))) {
        const name = m[1].toLowerCase(), attrs = attrsOf(m[2] || ''), after = re.lastIndex;
        if (!fits(want, name, attrs)) continue;
        const [ci, ce] = VOID.has(name) || m[0].endsWith('/>') ? [after, after] : closeOf(html, name, after);
        out.push(new Node(html.slice(m.index, ce), name, attrs, html.slice(after, ci)));
      }
      return out;
    }
    first(selector) { return this.select(selector)[0] ?? null; }
    attr(name) { return this.attrs[String(name).toLowerCase()] ?? null; }
    text() { return decode(this.inner.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
    html() { return this.inner; }
  }
  globalThis.$html = text => new Node(String(text));
})();"#;

/// Most log lines and characters per line a builder run keeps.
const LOG_MAX_LINES: usize = 500;
const LOG_MAX_CHARS: usize = 2000;

/// One `console.*` line of a script.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct LogLine {
    /// `info`, `warn` or `error`.
    pub level: &'static str,
    pub text: String,
}

/// Where a builder run collects the script's log; without one, lines go to stderr.
pub type LogSink = Arc<Mutex<Vec<LogLine>>>;

fn log_line(sink: Option<&LogSink>, level: &str, line: String) {
    let level = match level {
        "warn" => "warn",
        "error" => "error",
        _ => "info",
    };
    match sink {
        Some(sink) => {
            let mut list = sink.lock().unwrap_or_else(|e| e.into_inner());
            if list.len() < LOG_MAX_LINES {
                list.push(LogLine { level, text: line.chars().take(LOG_MAX_CHARS).collect() });
            }
        }
        None => eprintln!("[ext] {line}"),
    }
}

/// One QuickJS runtime with the host functions installed.
pub struct Sandbox {
    // Declared first: the context must go before its runtime.
    ctx: AsyncContext,
    _rt: AsyncRuntime,
}

impl Sandbox {
    /// A fresh runtime; the time limit starts now.
    pub async fn new(http: &reqwest::Client, limits: &Limits) -> Result<Self, String> {
        Self::with_log(http, limits, None).await
    }

    /// Like [`Self::new`], with the script's log going to `sink`.
    pub async fn with_log(http: &reqwest::Client, limits: &Limits, sink: Option<LogSink>) -> Result<Self, String> {
        let rt = AsyncRuntime::new().map_err(|e| format!("script runtime: {e}"))?;
        rt.set_memory_limit(limits.memory).await;
        rt.set_max_stack_size(limits.stack).await;
        let deadline = Instant::now() + limits.time;
        rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)))
            .await;
        let ctx = AsyncContext::full(&rt)
            .await
            .map_err(|e| format!("script context: {e}"))?;
        let http = http.clone();
        ctx.with(move |ctx| {
            let setup = || -> rquickjs::Result<()> {
                let g = ctx.globals();
                let fetch = Async(move |req: String| {
                    let http = http.clone();
                    async move { Ok::<_, rquickjs::Error>(host_fetch(&http, &req).await) }
                });
                g.set("__host_fetch", Function::new(ctx.clone(), fetch)?)?;
                g.set(
                    "__host_log",
                    Function::new(ctx.clone(), move |level: String, line: String| log_line(sink.as_ref(), &level, line))?,
                )?;
                ctx.eval::<(), _>(PRELUDE)
            };
            setup()
                .catch(&ctx)
                .map_err(|e| format!("script setup: {e}"))
        })
        .await?;
        Ok(Self { ctx, _rt: rt })
    }

    /// Runs the extension code, which must declare `class Provider`.
    pub async fn load(&self, code: &str) -> Result<(), String> {
        let code = format!("{code}\n;globalThis.__Provider = Provider;");
        self.ctx
            .with(move |ctx| {
                ctx.eval::<(), _>(code)
                    .catch(&ctx)
                    .map_err(|e| e.to_string())
            })
            .await
    }

    /// `new Provider().search(q)`, its answer as JSON values. `q` has at least `query`.
    pub async fn search(&self, q: &Value) -> Result<Vec<Value>, String> {
        let call = format!(
            "(async () => JSON.stringify(await new globalThis.__Provider().search({q})))()"
        );
        let text: String = self
            .ctx
            .async_with(async |ctx| {
                let run = async {
                    let p: Promise = ctx.eval(call.as_str())?;
                    p.into_future::<String>().await
                };
                run.await.catch(&ctx).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| format!("script job failed: {e}"))??;
        match serde_json::from_str(&text) {
            Ok(Value::Array(list)) => Ok(list),
            _ => Err("search() did not return a list".into()),
        }
    }
}

/// The error of a search that ran out of [`Limits::time`].
pub const TIME_LIMIT: &str = "time limit reached";

/// Runs the search of a JavaScript extension with the request `q` (`{query, texts?, names?, imdb?, type?, season?,
/// episode?, year?, anime?}`) and maps its answer to torrent hits of `source` (the extension id).
pub async fn run_search(
    http: &reqwest::Client,
    source: &str,
    code: &str,
    q: &Value,
    limits: &Limits,
) -> Result<Vec<Hit>, String> {
    let list = search_values(http, code, q, limits, None).await?;
    Ok(list.iter().filter_map(|v| to_hit(source, v)).collect())
}

/// Loads `code` into a fresh sandbox and runs its search; the raw answer.
async fn search_values(http: &reqwest::Client, code: &str, q: &Value, limits: &Limits, sink: Option<LogSink>) -> Result<Vec<Value>, String> {
    let work = async {
        let sandbox = Sandbox::with_log(http, limits, sink).await?;
        sandbox.load(code).await?;
        sandbox.search(q).await
    };
    tokio::time::timeout(limits.time, work).await.map_err(|_| TIME_LIMIT.to_owned())?
}

/// A script error for the extension builder, with the place in the extension code when QuickJS names it.
#[derive(Clone, Debug, Serialize)]
pub struct ScriptError {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
}

impl ScriptError {
    fn from_text(text: &str) -> Self {
        let place = text.match_indices("eval_script:").find_map(|(i, m)| {
            let mut nums = text[i + m.len()..].split(':').take(2).map(|p| p.chars().take_while(char::is_ascii_digit).collect::<String>().parse::<u32>().ok());
            Some((nums.next()??, nums.next()??))
        });
        let message = text.lines().next().unwrap_or_default().trim().to_owned();
        Self { message, line: place.map(|p| p.0), column: place.map(|p| p.1) }
    }
}

/// What a builder test run of a torrent provider shows.
#[derive(Clone, Debug, Serialize)]
pub struct TestRun {
    /// The answer mapped like a real search maps it.
    pub hits: Vec<Hit>,
    /// Entries of the answer that are no usable hit (no infohash/magnet or name).
    pub skipped: usize,
    pub logs: Vec<LogLine>,
    pub ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ScriptError>,
}

/// Runs `code`'s search once in a fresh sandbox with `limits`, collecting its log; errors come back in the result.
pub async fn test_search(http: &reqwest::Client, source: &str, code: &str, q: &Value, limits: &Limits) -> TestRun {
    let sink = LogSink::default();
    let start = Instant::now();
    let res = search_values(http, code, q, limits, Some(sink.clone())).await;
    let ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let logs = std::mem::take(&mut *sink.lock().unwrap_or_else(|e| e.into_inner()));
    match res {
        Ok(list) => {
            let hits: Vec<Hit> = list.iter().filter_map(|v| to_hit(source, v)).collect();
            TestRun { skipped: list.len() - hits.len(), hits, logs, ms, error: None }
        }
        Err(e) => TestRun { hits: Vec::new(), skipped: 0, logs, ms, error: Some(ScriptError::from_text(&e)) },
    }
}

/// `{infohash | magnet, name, size (bytes or "1.4 GB"), seeders, leechers, added?, fileIndex?, noSeeds?, exact?, languages?}` as a hit.
fn to_hit(source: &str, v: &Value) -> Option<Hit> {
    let num = |key: &str| {
        let x = &v[key];
        x.as_u64()
            .or_else(|| x.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))
            .or_else(|| x.as_str()?.trim().parse().ok())
    };
    let (hash, trackers) = match v["infohash"].as_str() {
        Some(h) => (h.to_owned(), Vec::new()),
        None => {
            let (h, _, trackers) = parse_magnet(v["magnet"].as_str()?)?;
            (h, trackers)
        }
    };
    let mut hit = crate::tsearch::hit(
        source,
        &hash,
        v["name"].as_str()?,
        num("size").or_else(|| v["size"].as_str().map(parse_size)).unwrap_or(0),
        num("seeders").unwrap_or(0),
        num("leechers").unwrap_or(0),
    )?;
    hit.trackers = trackers;
    hit.added = num("added")
        .filter(|t| *t > 0)
        .and_then(|t| i64::try_from(t).ok());
    hit.file_index = num("fileIndex").and_then(|i| usize::try_from(i).ok());
    hit.no_seeds = v["noSeeds"].as_bool().unwrap_or(false);
    hit.exact = v["exact"].as_bool().unwrap_or(false);
    for l in v["languages"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        if let Some(code) = crate::tsearch::lang_code(l).filter(|c| !hit.languages.contains(c)) {
            hit.languages.push(code);
        }
    }
    Some(hit)
}

/// The script's `fetch`: a JSON request in, `{status, headers, text}` or `{error}` out.
async fn host_fetch(http: &reqwest::Client, req: &str) -> String {
    match fetch(http, req).await {
        Ok(v) => v.to_string(),
        Err(e) => json!({ "error": e }).to_string(),
    }
}

async fn fetch(http: &reqwest::Client, req: &str) -> Result<Value, String> {
    let req: Value = serde_json::from_str(req).map_err(|_| "bad request")?;
    let url = url::Url::parse(req["url"].as_str().unwrap_or_default()).map_err(|_| "bad url")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http and https".into());
    }
    let method = req["method"].as_str().unwrap_or("GET").to_ascii_uppercase();
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| "bad method")?;
    let mut b = http.request(method, url).timeout(FETCH_TIMEOUT);
    for (k, v) in req["headers"].as_object().into_iter().flatten() {
        if let Some(v) = v.as_str() {
            b = b.header(k.as_str(), v);
        }
    }
    if let Some(body) = req["body"].as_str() {
        b = b.body(body.to_owned());
    }
    let failed = |e: reqwest::Error| {
        if e.is_timeout() {
            "timed out".to_owned()
        } else {
            format!("request failed: {e}")
        }
    };
    let mut resp = b.send().await.map_err(failed)?;
    let status = resp.status().as_u16();
    let headers: Map<String, Value> = resp
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.to_string(), Value::from(v.to_str().ok()?))))
        .collect();
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(failed)? {
        body.extend_from_slice(&chunk);
        if body.len() > FETCH_MAX_BYTES {
            return Err("answer too large".into());
        }
    }
    let text = String::from_utf8(body)
        .unwrap_or_else(|e| e.into_bytes().iter().map(|b| char::from(*b)).collect());
    Ok(json!({ "status": status, "headers": headers, "text": text }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const HASH: &str = "0123456789abcdef0123456789abcdef01234567";

    fn http() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    async fn run(code: &str, limits: Limits) -> Result<Vec<Hit>, String> {
        run_search(&http(), "test", code, &json!({ "query": "two words" }), &limits).await
    }

    #[tokio::test]
    async fn time_limit_stops_an_endless_loop() {
        let t = Instant::now();
        let limits = Limits {
            time: Duration::from_millis(300),
            ..Limits::default()
        };
        let err = run("class Provider { async search(q) { for (;;) {} } }", limits)
            .await
            .unwrap_err();
        assert!(
            err.contains("interrupted") || err.contains("time limit"),
            "{err}"
        );
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn memory_limit_stops_growth() {
        let code = "class Provider { async search(q) { const a = []; for (;;) a.push('x'.repeat(1 << 20) + a.length); } }";
        let err = run(code, Limits::default()).await.unwrap_err();
        assert!(err.to_lowercase().contains("memory"), "{err}");
    }

    #[tokio::test]
    async fn no_modules_processes_or_files() {
        let code = r#"class Provider { async search(q) {
            const seen = [typeof require, typeof process, typeof std, typeof os, typeof Deno].join(',');
            let imported = 'no';
            try { await import('fs'); imported = 'yes'; } catch (e) {}
            let file = 'no';
            try { await fetch('file:///C:/Windows/win.ini'); file = 'yes'; } catch (e) { file = String(e.message).includes('only http') ? 'no' : 'other'; }
            return [{ infohash: '0123456789abcdef0123456789abcdef01234567', name: seen + '|' + imported + '|' + file }];
        } }"#;
        let hits = run(code, Limits::default()).await.unwrap();
        assert_eq!(
            hits[0].name,
            "undefined,undefined,undefined,undefined,undefined|no|no"
        );
    }

    #[tokio::test]
    async fn script_errors_become_plain_errors() {
        let err = run(
            "class Provider { async search(q) { throw new Error('boom'); } }",
            Limits::default(),
        )
        .await
        .unwrap_err();
        assert!(err.contains("boom"), "{err}");
        let err = run(
            "class Provider { search(q) { return [ } }",
            Limits::default(),
        )
        .await
        .unwrap_err();
        assert!(
            err.contains("unexpected token"),
            "{err}"
        );
        let err = run("const x = 1;", Limits::default()).await.unwrap_err();
        assert!(err.contains("Provider"), "{err}");
        let err = run(
            "class Provider { async search(q) { return 5; } }",
            Limits::default(),
        )
        .await
        .unwrap_err();
        assert!(err.contains("list"), "{err}");
    }

    #[tokio::test]
    async fn html_helper_and_magnet_mapping() {
        let code = r#"class Provider { async search(q) {
            const page = $html('<table><tr class="row odd"><td><a href="magnet:?xt=urn:btih:0123456789ABCDEF0123456789ABCDEF01234567&amp;dn=x&amp;tr=udp%3A%2F%2Ftracker.example.com%3A80">Name &amp; Co</a></td><td>1.5 GB</td><td>7</td></tr><tr><td>skip</td></tr></table>');
            return page.select('tr.row').map(r => {
                const cells = r.select('td');
                const size = /([\d.]+)\s*GB/.exec(cells[1].text());
                return { magnet: r.first('a[href]').attr('href'), name: r.first('a').text(), size: Math.round(parseFloat(size[1]) * 1e9), seeders: cells[2].text() };
            });
        } }"#;
        let hits = run(code, Limits::default()).await.unwrap();
        assert_eq!(hits.len(), 1);
        let h = &hits[0];
        assert_eq!(
            (h.infohash.as_str(), h.name.as_str(), h.size, h.seeders),
            (HASH, "Name & Co", 1_500_000_000, 7)
        );
        assert_eq!(h.trackers, vec!["udp://tracker.example.com:80".to_owned()]);
    }

    #[tokio::test]
    async fn fetch_from_a_local_server_maps_hits() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 1024];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = sock.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
            }
            let body = format!(
                r#"[{{"hash":"{HASH}","title":" Example One ","bytes":"1048576","seed":"12","leech":"3","date":1700000000}},
                    {{"hash":"bad","title":"Not a hash"}},
                    {{"hash":"{HASH}","title":"","bytes":1}}]"#
            );
            let answer = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(answer.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&req).into_owned()
        });
        let code = format!(
            r#"class Provider {{ async search(q) {{
                const res = await fetch('http://127.0.0.1:{port}/q?x=' + encodeURIComponent(q.query), {{ headers: {{ 'X-Test': 'yes' }} }});
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return (await res.json()).map(t => ({{ infohash: t.hash, name: t.title, size: t.bytes, seeders: Number(t.seed), leechers: t.leech, added: t.date }}));
            }} }}"#
        );
        let hits = run(&code, Limits::default()).await.unwrap();
        let req = server.await.unwrap();
        assert!(req.starts_with("GET /q?x=two%20words "), "{req}");
        assert!(req.to_ascii_lowercase().contains("x-test: yes"));
        assert_eq!(hits.len(), 1);
        let h = &hits[0];
        assert_eq!(
            (h.source.as_str(), h.infohash.as_str(), h.name.as_str()),
            ("test", HASH, "Example One")
        );
        assert_eq!(
            (h.size, h.seeders, h.leechers, h.added),
            (1_048_576, 12, 3, Some(1_700_000_000))
        );
    }
}
