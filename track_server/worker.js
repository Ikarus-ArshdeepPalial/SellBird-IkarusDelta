// Sellbird's open-tracking server: a Cloudflare Worker with one D1 table.
//
//   GET /p/<id>.gif        the 1x1 picture in each email; writes down the id and the time
//   GET /opens?after=N     what Sellbird reads back (Authorization: Bearer TRACK_SECRET)
//   GET /                  "ok", to check it's up
//
// It stores no addresses, names, IPs or user agents: only the email's id and when.

const GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), c => c.charCodeAt(0));
const ID = /^\/p\/([A-Za-z0-9_-]{16,64})\.gif$/;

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

    if (url.pathname === "/opens") {
      const auth = request.headers.get("Authorization") || "";
      const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!sameSecret(given, env.TRACK_SECRET || "")) return json({ error: "unauthorized" }, 401);
      const after = Math.max(0, parseInt(url.searchParams.get("after") || "0", 10) || 0);
      const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get("limit") || "1000", 10) || 1000));
      const { results } = await env.DB.prepare(
        "SELECT n, id, at FROM opens WHERE n > ? ORDER BY n LIMIT ?").bind(after, limit).all();
      return json({ opens: results || [] });
    }

    if (url.pathname === "/") return new Response("ok");
    return new Response("", { status: 404 });
  },
};
