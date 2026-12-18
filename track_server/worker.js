// Sellbird's tracking server: a Cloudflare Worker with one D1 database.
//
//   GET /p/<id>.gif              the 1x1 picture in each email; writes down the id and the time
//   GET /c/<id>/<n>/<sig>?u=...  link number n of an email; writes down id, n and the time, then
//                                sends them on to u. Only for links Sellbird signed.
//   GET /opens?after=N           what Sellbird reads back (Authorization: Bearer TRACK_SECRET)
//   GET /clicks?after=N          the same, for links
//   GET /                        "ok", to check it's up
//
// It stores no addresses, names, IPs or user agents: only the email's id, the link's number and when.

const GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), c => c.charCodeAt(0));
const ID = /^\/p\/([A-Za-z0-9_-]{16,64})\.gif$/;
const CLICK = /^\/c\/([A-Za-z0-9_-]{16,64})\/(\d{1,3})\/([A-Za-z0-9_-]{43})$/;
// Programs that follow links without a person: sent on, but not written down.
const SCANNER = /bot|crawl|spider|scan|preview|fetch|monitor|curl|wget|python|java\/|go-http|headless|proofpoint|mimecast|barracuda|urldefense/i;

function pixel() {
  return new Response(GIF, {
    headers: {
      "Content-Type": "image/gif",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "Pragma": "no-cache",
    },
  });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sign(secret, text) {
  const bytes = t => new TextEncoder().encode(t);
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mark = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(text)));
  return btoa(String.fromCharCode(...mark)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Where a link goes, or "" when Sellbird didn't make it. TRACK_SECRET_OLD keeps
// the links in emails already sent working after the secret changes.
async function target(env, id, n, mark, to) {
  if (!/^https?:\/\//i.test(to)) return "";
  for (const secret of [env.TRACK_SECRET, env.TRACK_SECRET_OLD]) {
    if (secret && sameSecret(mark, await sign(secret, "click." + id + "." + n + "." + to))) {
      try { return new URL(to).href; } catch { return ""; }
    }
  }
  return "";
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("", { status: 405 });

    const m = url.pathname.match(ID);
    if (m) {
      // Write after answering, so the picture is never slow.
      ctx.waitUntil(env.DB.prepare("INSERT INTO opens (id, at) VALUES (?, ?)")
        .bind(m[1], new Date().toISOString()).run().catch(() => {}));
      return pixel();
    }

    const c = url.pathname.match(CLICK);
    if (c) {
      const to = await target(env, c[1], c[2], c[3], url.searchParams.get("u") || "");
      if (!to) return new Response("This link isn't valid.", { status: 404 });
      const agent = request.headers.get("User-Agent") || "";
      if (request.method === "GET" && agent && !SCANNER.test(agent)) {
        // A problem writing it down never stops the link.
        ctx.waitUntil((async () => env.DB.prepare("INSERT INTO clicks (id, link, at) VALUES (?, ?, ?)")
          .bind(c[1], Number(c[2]), new Date().toISOString()).run())().catch(() => {}));
      }
      return new Response(null, { status: 302, headers: {
        "Location": to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" } });
    }

    if (url.pathname === "/opens" || url.pathname === "/clicks") {
      const auth = request.headers.get("Authorization") || "";
      const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!sameSecret(given, env.TRACK_SECRET || "")) return json({ error: "unauthorized" }, 401);
      const after = Math.max(0, parseInt(url.searchParams.get("after") || "0", 10) || 0);
      const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get("limit") || "1000", 10) || 1000));
      const name = url.pathname.slice(1);
      const { results } = await env.DB.prepare(name === "opens"
        ? "SELECT n, id, at FROM opens WHERE n > ? ORDER BY n LIMIT ?"
        : "SELECT n, id, link, at FROM clicks WHERE n > ? ORDER BY n LIMIT ?").bind(after, limit).all();
      return json({ [name]: results || [] });
    }

    if (url.pathname === "/") return new Response("ok");
    return new Response("", { status: 404 });
  },
};
