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
//
// Rate limits: GitHub limits anonymous requests per IP address, and Workers share
// Cloudflare's IPs with everyone else, so anonymous requests can fail at random with 429.
// With a GITHUB_TOKEN secret set, releases are looked up and downloaded through the GitHub
// API instead, which limits per token (5,000 requests an hour). The token needs no
// permissions beyond reading public repositories.

const SAFE = /^[\w.\-]+$/; // one path segment: letters, digits, _ . -  (no slashes)
const okSegment = (s) => SAFE.test(s) && s !== "." && s !== "..";
const UA = { "User-Agent": "volusb" };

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

// fetch(), retrying "too many requests" and server errors a couple of times.
async function fetchRetry(url, init, tries = 3) {
  for (let i = 1; ; i++) {
    const res = await fetch(url, init);
    if ((res.status !== 429 && res.status < 500) || i === tries) return res;
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, 500 * i));
  }
}

// Returned when GitHub won't accept the token for a request: it expired or was revoked
// (401), or the repo's organization doesn't allow this kind of token (403). Callers then
// retry without it. A 403 that is really a rate limit is not treated this way.
const BAD_TOKEN = Symbol("bad token");
const tokenRefused = (res) =>
  res.status === 401 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") !== "0");

// GitHub's explanation from an error response, for error messages.
async function githubMessage(res) {
  try {
    return (await res.json()).message || "";
  } catch {
    return "";
  }
}
const withoutToken = (env) => ({ ...env, GITHUB_TOKEN: undefined });

function githubApi(env, path, accept = "application/vnd.github+json") {
  return fetchRetry(`https://api.github.com${path}`, {
    redirect: "manual",
    headers: { ...UA, Accept: accept, Authorization: `Bearer ${env.GITHUB_TOKEN}` },
  });
}

async function apiRelease(owner, repo, tag, env) {
  const path =
    tag === "latest"
      ? `/repos/${owner}/${repo}/releases/latest`
      : `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const res = await githubApi(env, path);
  if (tokenRefused(res)) {
    console.log(`token refused for ${owner}/${repo}: ${res.status} ${await githubMessage(res)}`);
    return BAD_TOKEN;
  }
  if (res.status === 404) return text(404, "No such release");
  if (!res.ok) return text(502, `GitHub API returned ${res.status} ${await githubMessage(res)}`.trim());
  return res.json();
}

// The newest release's tag.
async function latestTag(owner, repo, env) {
  let tag;
  if (env.GITHUB_TOKEN) {
    const rel = await apiRelease(owner, repo, "latest", env);
    if (rel === BAD_TOKEN) return latestTag(owner, repo, withoutToken(env));
    if (rel instanceof Response) return rel;
    tag = rel.tag_name;
  } else {
    // Without a token: read where github.com/.../releases/latest redirects to.
    const res = await fetchRetry(`https://github.com/${owner}/${repo}/releases/latest`, {
      redirect: "manual",
      headers: UA,
    });
    if (res.status === 429) return text(429, "GitHub rate limit - try again shortly");
    tag = decodeURIComponent((res.headers.get("Location") || "").match(/\/releases\/tag\/([^/?#]+)$/)?.[1] || "");
  }
  return tag && okSegment(tag) ? tag : text(502, "Couldn't find the latest release");
}

// Where a release file can be downloaded from.
async function assetUrl(owner, repo, tag, asset, env) {
  if (!env.GITHUB_TOKEN) {
    return tag === "latest"
      ? `https://github.com/${owner}/${repo}/releases/latest/download/${asset}`
      : `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}`;
  }
  const rel = await apiRelease(owner, repo, tag, env);
  if (rel === BAD_TOKEN) return assetUrl(owner, repo, tag, asset, withoutToken(env));
  if (rel instanceof Response) return rel;
  const file = rel.assets.find((a) => a.name === asset);
  if (!file) return text(404, "No such file in that release");
  // The API answers with a redirect to the file host; follow it without the token.
  const res = await githubApi(env, `/repos/${owner}/${repo}/releases/assets/${file.id}`, "application/octet-stream");
  if (tokenRefused(res)) return assetUrl(owner, repo, tag, asset, withoutToken(env));
  const location = res.headers.get("Location");
  if (res.status >= 300 && res.status < 400 && location) return location;
  return text(502, `GitHub API returned ${res.status} ${await githubMessage(res)}`.trim());
}

// Returns the upstream URL, null if not allowed, or a Response for an error.
async function upstreamFor(parts, env) {
  const [route, owner, repo, tag, asset] = parts;
  if (!owner || !repo || !tag || !repoAllowed(owner, repo, env)) return null;

  if (route === "gh" && parts.length === 5) {
    if (![owner, repo, tag, asset].every(okSegment)) return null;
    return assetUrl(owner, repo, tag, asset, env);
  }

  if (route === "src" && parts.length === 4) {
    if (![owner, repo, tag].every(okSegment)) return null;
    const t = tag === "latest" ? await latestTag(owner, repo, env) : tag;
    if (t instanceof Response) return t;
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

    const upstream = await fetchRetry(target, { method: request.method, redirect: "follow", headers: UA });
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
