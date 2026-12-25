/** Starting points for a torrent source in the builder. The JSON one runs as it is: public domain films. */
export type TemplateId = 'html' | 'json' | 'rss' | 'empty'

const EMPTY = `// Flimmer calls search() with q.query (the search text) and expects an array of hits.
class Provider {
  async search(q) {
    console.log("Searching for " + q.query);
    return [];
  }
}
`

const JSON_API = `// A site with a JSON API. This one works: films the Internet Archive marks as public domain.
class Provider {
  async search(q) {
    const params = "q=" + encodeURIComponent("title:(" + q.query + ") AND collection:feature_films AND licenseurl:*publicdomain*") +
      "&fl[]=title&fl[]=btih&fl[]=item_size&rows=25&output=json";
    const res = await fetch("https://archive.org/advancedsearch.php?" + params);
    if (!res.ok) {
      console.warn("HTTP " + res.status + ", no hits");
      return [];
    }
    const docs = (await res.json()).response.docs;
    console.log(docs.length + " entries");
    return docs
      .filter((d) => d.btih)
      .map((d) => ({
        infohash: d.btih, // 40 hex characters
        name: d.title,
        size: d.item_size, // bytes
        noSeeds: true, // the site does not say how many seeders there are
      }));
  }
}
`

const RSS = `// An RSS feed. Every <item> is one hit.
class Provider {
  async search(q) {
    const res = await fetch("https://example.com/rss?q=" + encodeURIComponent(q.query));
    if (!res.ok) {
      console.warn("HTTP " + res.status + ", no hits");
      return [];
    }
    const items = (await res.text()).split("<item>").slice(1);
    console.log(items.length + " items in the feed");
    const field = (item, tag) => {
      const m = item.match(new RegExp("<" + tag + "[^>]*>(?:<!\\\\[CDATA\\\\[)?([^<\\\\]]*)"));
      return m ? m[1].trim().replace(/&amp;/g, "&") : "";
    };
    return items.map((item) => ({
      magnet: field(item, "link"),
      name: field(item, "title"),
      size: field(item, "size"),
      seeders: field(item, "seeders"),
    }));
  }
}
`

const HTML = `// Flimmer calls search() with q.query (the search text) and expects an array of hits.
class Provider {
  async search(q) {
    const url = "https://example.com/search?q=" + encodeURIComponent(q.query);
    console.log("Fetching " + url);
    const res = await fetch(url);
    if (!res.ok) {
      console.warn("HTTP " + res.status + ", no hits");
      return [];
    }
    const page = $html(await res.text());
    const rows = Array.from(page.select(".result"));
    console.log(rows.length + " result rows on the page");
    const hits = [];
    for (const row of rows) {
      const link = row.first("a[href]");
      const name = row.first(".name");
      if (!link || !name) continue;
      hits.push({
        magnet: link.attr("href"), // or infohash: 40 hex characters
        name: name.text().trim(),
        size: row.attr("data-size"), // bytes
        seeders: row.attr("data-seeders"),
        leechers: row.attr("data-leechers"),
      });
    }
    return hits;
  }
}
`

export const TORRENT_TEMPLATES: Record<TemplateId, { code: string; description: string }> = {
  html: { code: HTML, description: 'Searches example.com for torrents' },
  json: { code: JSON_API, description: 'Public domain films from the Internet Archive' },
  rss: { code: RSS, description: 'Reads the RSS feed of example.com' },
  empty: { code: EMPTY, description: 'My own search' },
}
