// FTC USB Builder - download proxy for GitHub release files.
//
// Browsers won't let a web page read GitHub release files: the file host
// (release-assets.githubusercontent.com) sends no CORS header. This Worker fetches the
// file and streams it back with the headers the page needs. Nothing is stored.
// (ftc-resources documents allow CORS, so the page downloads those directly.)
//
// Route (GET/HEAD only):
//   /gh/{owner}/{repo}/{tag|latest}/{asset}   - repo must be listed in ALLOWED_REPOS

const SAFE = /^[\w.\-]+$/; // one path segment: letters, digits, _ . -  (no slashes)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, ETag, Last-Modified",
};

function text(status, message) {
  return new Response(message + "\n", { status, headers: { ...CORS, "Content-Type": "text/plain" } });
}

function upstreamFor(parts, env) {
  if (parts.length !== 5 || parts[0] !== "gh") return null;
  const [, owner, repo, tag, asset] = parts;
  if (![owner, repo, tag, asset].every((s) => SAFE.test(s) && s !== "." && s !== "..")) return null;
  const allowed = (env.ALLOWED_REPOS || "")
    .split(",")
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.includes(`${owner}/${repo}`.toLowerCase())) return null;
  return tag === "latest"
    ? `https://github.com/${owner}/${repo}/releases/latest/download/${asset}`
    : `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}`;
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return text(405, "Method not allowed");

    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "") return text(200, "FTC USB Builder proxy is running.");

    let parts;
    try {
      parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
    } catch {
      return text(400, "Bad path");
    }

    const target = upstreamFor(parts, env);
    if (!target) return text(403, "Not an allowed file");

    const upstream = await fetch(target, {
      method: request.method,
      redirect: "follow",
      headers: { "User-Agent": "volusb" },
    });
    if (!upstream.ok) return text(upstream.status, `Upstream returned ${upstream.status}`);

    const headers = new Headers(CORS);
    for (const h of ["Content-Type", "Content-Disposition", "ETag", "Last-Modified"]) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    // A compressed body is decompressed by fetch(), so its upstream length would be wrong.
    if (!upstream.headers.get("Content-Encoding") && upstream.headers.get("Content-Length"))
      headers.set("Content-Length", upstream.headers.get("Content-Length"));
    headers.set("Cache-Control", "no-store");
    return new Response(upstream.body, { status: 200, headers });
  },
};
