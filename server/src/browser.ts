// In-space browser engine: server-side fetch + reader extraction.
//
// Why not an iframe: on the user's real device EVERY external site
// failed to load inside the panel — including example.com, which
// sends no framing restrictions at all (verified 2026-12-17). The
// space itself runs in a sandboxed WebView/iframe whose CSP blocks
// nested external frames wholesale, so no iframe tuning can fix it.
// Instead the server fetches the page (through the same SSRF-guarded
// privileged providerHttp channel the model APIs use — https only,
// public hosts only, no cookies ever forwarded) and returns a clean
// reader document: search results as cards, pages as text blocks +
// proxied images + a clickable link list. Navigation, history and
// refresh are then ordinary client state and work on any device.
// Pages that need the user's login (Flow, Google) are NOT proxied —
// no session ever touches this server; those keep the split-window /
// new-tab launch in the panel.

export interface SearchResult {
  title: string;
  url: string;
  host: string;
  snippet: string;
}

export interface ReaderBlock {
  kind: "h" | "p" | "li" | "quote" | "img";
  text: string;
  /** Absolute image URL for kind="img" (proxied to a blob upstream). */
  src: string;
}

export interface ReaderLink {
  text: string;
  url: string;
  host: string;
}

export interface ReaderPage {
  title: string;
  blocks: ReaderBlock[];
  links: ReaderLink[];
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  laquo: "«",
  raquo: "»",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  zwnj: "",
  zwj: "",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const n = parseInt(body.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    if (body.startsWith("#")) {
      const n = parseInt(body.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

export function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function attr(tag: string, name: string): string {
  const m = tag.match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"),
  );
  return decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? "");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function absolute(href: string, base: string): string | null {
  try {
    const u = new URL(href, base);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ search ----

export function parseBingResults(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  const chunks = html.split(/<li class="b_algo"/i).slice(1);
  for (const chunk of chunks) {
    const head = chunk.match(/<h2[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    if (!head) continue;
    const url = absolute(attr(head[1] ?? "", "href"), "https://www.bing.com/");
    const title = stripTags(head[2] ?? "");
    if (!url || !title) continue;
    // Bing wraps some result links in its own /ck/a redirect; the
    // real target rides in the u= param (base64url, "a1" prefix).
    let finalUrl = url;
    try {
      const u = new URL(url);
      if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/")) {
        const enc = u.searchParams.get("u") ?? "";
        const raw = Buffer.from(enc.replace(/^a1/, ""), "base64url").toString(
          "utf8",
        );
        if (/^https?:\/\//.test(raw)) finalUrl = raw;
        else continue;
      }
    } catch {
      continue;
    }
    const snip =
      chunk.match(/<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i) ??
      chunk.match(/<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i) ??
      chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({
      title: title.slice(0, 200),
      url: finalUrl,
      host: hostOf(finalUrl),
      snippet: stripTags(snip?.[1] ?? "").slice(0, 300),
    });
    if (out.length >= 15) break;
  }
  return out;
}

export function parseDdgResults(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  const re = /<a\b([^>]*class="result__a"[^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    let url = absolute(attr(m[1] ?? "", "href"), "https://html.duckduckgo.com/");
    if (!url) continue;
    try {
      const u = new URL(url);
      // Ads ride /y.js; organic results may ride /l/?uddg=<target>.
      if (u.pathname.startsWith("/y.js")) continue;
      const uddg = u.searchParams.get("uddg");
      if (uddg) url = uddg;
    } catch {
      continue;
    }
    const title = stripTags(m[2] ?? "");
    if (!title) continue;
    const rest = html.slice(re.lastIndex, re.lastIndex + 3000);
    const snip = rest.match(
      /<a\b[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i,
    );
    out.push({
      title: title.slice(0, 200),
      url,
      host: hostOf(url),
      snippet: stripTags(snip?.[1] ?? "").slice(0, 300),
    });
    if (out.length >= 15) break;
  }
  return out;
}

export function parseBaiduResults(html: string): SearchResult[] {
  // Baidu serves a captcha page to datacenter IPs; the caller falls
  // back to Bing when this returns empty.
  if (html.includes("安全验证码")) return [];
  const out: SearchResult[] = [];
  const re = /<h3[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const url = absolute(attr(m[1] ?? "", "href"), "https://www.baidu.com/");
    const title = stripTags(m[2] ?? "");
    if (!url || !title) continue;
    const rest = html.slice(re.lastIndex, re.lastIndex + 4000);
    const snip = rest.match(
      /class="[^"]*(?:c-abstract|content-right_[^"]*)"[^>]*>([\s\S]*?)<\/(?:span|div)>/i,
    );
    out.push({
      title: title.slice(0, 200),
      url,
      host: hostOf(url),
      snippet: stripTags(snip?.[1] ?? "").slice(0, 300),
    });
    if (out.length >= 15) break;
  }
  return out;
}

// -------------------------------------------------------------- page ----

const DROP_TAGS =
  /<(script|style|noscript|svg|nav|header|footer|aside|form|button|select|textarea|iframe|video|audio|canvas|template)\b[\s\S]*?<\/\1>/gi;

export function parseReaderPage(html: string, baseUrl: string): ReaderPage {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const ogTitle = html.match(
    /<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i,
  );
  const title = (
    stripTags(titleMatch?.[1] ?? "") || decodeEntities(ogTitle?.[1] ?? "")
  ).slice(0, 200);

  let doc = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(DROP_TAGS, " ")
    .replace(/<(input|link|meta|hr)\b[^>]*>/gi, " ");

  // Prefer the article/main body when it carries real text; whole-doc
  // extraction drags in menus and footers on portal-style pages.
  const main =
    doc.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    doc.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    "";
  const body = stripTags(main).length >= 300 ? main : doc;
  doc = body;

  const blocks: ReaderBlock[] = [];
  const seenText = new Set<string>();
  const blockRe =
    /<(h[1-4]|p|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>|<img\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  let imgCount = 0;
  while ((m = blockRe.exec(doc)) !== null && blocks.length < 220) {
    if (m[3] !== undefined) {
      if (imgCount >= 10) continue;
      const src =
        attr(m[3], "src") || attr(m[3], "data-src") || attr(m[3], "data-original");
      if (!src || src.startsWith("data:") || /\.svg(\?|$)/i.test(src)) continue;
      const w = parseInt(attr(m[3], "width"), 10);
      if (Number.isFinite(w) && w > 0 && w < 60) continue;
      const abs = absolute(src, baseUrl);
      if (!abs) continue;
      imgCount++;
      blocks.push({
        kind: "img",
        text: attr(m[3], "alt").slice(0, 160),
        src: abs,
      });
      continue;
    }
    const tag = (m[1] ?? "p").toLowerCase();
    const text = stripTags(m[2] ?? "");
    if (text.length < 2) continue;
    if (tag === "p" && text.length < 12) continue;
    const key = text.slice(0, 120);
    if (seenText.has(key)) continue;
    seenText.add(key);
    blocks.push({
      kind: tag.startsWith("h")
        ? "h"
        : tag === "li"
          ? "li"
          : tag === "blockquote"
            ? "quote"
            : "p",
      text: text.slice(0, 4000),
      src: "",
    });
  }

  // Clickable link list from the same body, so the reader can keep
  // browsing (result -> article -> related article) without leaving.
  const links: ReaderLink[] = [];
  const seenUrl = new Set<string>();
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  while ((m = linkRe.exec(doc)) !== null && links.length < 60) {
    const href = attr(m[1] ?? "", "href");
    if (!href || href.startsWith("#") || href.startsWith("javascript:")) {
      continue;
    }
    const abs = absolute(href, baseUrl);
    if (!abs || seenUrl.has(abs)) continue;
    const text = stripTags(m[2] ?? "");
    if (text.length < 2 || text.length > 120) continue;
    seenUrl.add(abs);
    links.push({ text, url: abs, host: hostOf(abs) });
  }

  return { title, blocks, links };
}
