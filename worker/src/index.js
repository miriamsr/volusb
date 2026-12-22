// volusb - download proxy for GitHub release files.
//
// Browsers won't let a web page read GitHub release files: the file host
// (release-assets.githubusercontent.com) sends no CORS header. This Worker fetches the
// file and streams it back with the headers the page needs. Nothing is stored.
// (ftc-resources documents allow CORS, so the page downloads those directly.)
//
// The same goes for a release's "Source code (zip)" (codeload.github.com only allows
// GitHub's own sites).
//
// Routes (GET/HEAD only; the repo must be listed in ALLOWED_REPOS):
//   /gh/{owner}/{repo}/{tag|latest}/{asset}   - a release file
//   /src/{owner}/{repo}/{tag|latest}          - the release's source code zip

const SAFE = /^[\w.\-]+$/; // one path segment: letters, digits, _ . -  (no slashes)
const okSegment = (s) => SAFE.test(s) && s !== "." && s !== "..";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, ETag, Last-Modified",
};

function text(status, message) {
  return new Response(message + "\n", { status, headers: { ...CORS, "Content-Type": "text/plain" } });
}

function repoAllowed(owner, repo, env) {
  const allowed = (env.ALLOWED_REPOS || "")
    .split(",")
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(`${owner}/${repo}`.toLowerCase());
}

// The newest release's tag, from where github.com/.../releases/latest redirects
// (avoids the GitHub API, whose rate limit is shared across Cloudflare's IPs).
async function latestTag(owner, repo) {
  const res = await fetch(`https://github.com/${owner}/${repo}/releases/latest`, {
    redirect: "manual",
    headers: { "User-Agent": "volusb" },
  });
  const m = (res.headers.get("Location") || "").match(/\/releases\/tag\/([^/?#]+)$/);
  const tag = m && decodeURIComponent(m[1]);
  return tag && okSegment(tag) ? tag : null;
}

// Returns the upstream URL, null if not allowed, or a Response for an error.
async function upstreamFor(parts, env) {
  const [route, owner, repo, tag, asset] = parts;
  if (!owner || !repo || !tag || !repoAllowed(owner, repo, env)) return null;

  if (route === "gh" && parts.length === 5) {
    if (![owner, repo, tag, asset].every(okSegment)) return null;
    return tag === "latest"
      ? `https://github.com/${owner}/${repo}/releases/latest/download/${asset}`
      : `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}`;
  }

  if (route === "src" && parts.length === 4) {
    if (![owner, repo, tag].every(okSegment)) return null;
    const t = tag === "latest" ? await latestTag(owner, repo) : tag;
    if (!t) return text(502, "Couldn't find the latest release");
    return `https://codeload.github.com/${owner}/${repo}/zip/refs/tags/${t}`;
  }

  return null;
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

    const target = await upstreamFor(parts, env);
    if (!target) return text(403, "Not an allowed file");
    if (target instanceof Response) return target;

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
