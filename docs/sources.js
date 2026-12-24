// Finds and downloads the files listed in manifest.json, and works out what to call them.
// The page uses this, and so does tools/check-files.mjs, so the weekly check does what the page does.

const FTC_RESOURCES = "https://ftc-resources.firstinspires.org/ftc/";

// Each repo's releases from the GitHub API, kept until forgetReleases() is called. The API allows
// cross-site requests, so the page asks it directly (60 requests an hour per visitor's IP).
let releaseLists = {};

export function forgetReleases() {
  releaseLists = {};
}

export async function releases(repo) {
  if (!releaseLists[repo]) {
    const all = [];
    for (let page = 1; page <= 5; page++) {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`);
      if (res.status === 403 || res.status === 429)
        throw new Error("GitHub's lookup limit reached - try again in an hour");
      if (!res.ok) throw new Error(`couldn't list ${repo} releases (HTTP ${res.status})`);
      const list = await res.json();
      all.push(...list);
      if (list.length < 100) break; // no more pages
    }
    releaseLists[repo] = all;
  }
  return releaseLists[repo];
}

// For repos that hold several products (e.g. REV-Software-Binaries): the newest
// non-prerelease release whose tag matches tagMatch, with its asset matching assetMatch.
// This looks through every release, because GitHub doesn't list REV's newest ones first.
export async function newestMatching(item) {
  const tagRe = new RegExp(item.tagMatch);
  const assetRe = new RegExp(item.assetMatch);
  let best = null;
  for (const r of await releases(item.github)) {
    if (r.draft || r.prerelease || !tagRe.test(r.tag_name)) continue;
    const asset = r.assets.find((a) => assetRe.test(a.name));
    if (asset && (!best || r.published_at > best.published_at)) best = { ...r, asset: asset.name };
  }
  if (!best) throw new Error(`no release matching ${item.tagMatch}`);
  return best;
}

// GitHub release files go through the Worker (GitHub's file host blocks cross-site reads).
// ftc-resources and plain links that allow cross-site reads are downloaded directly.
async function sourceUrl(item, workerUrl) {
  if (item.github) {
    const base = workerUrl.replace(/\/+$/, "");
    let release = item.release || "latest";
    let asset = item.asset;
    if (item.tagMatch) ({ tag_name: release, asset } = await newestMatching(item));
    item.resolvedAsset = asset;
    if (item.sourceZip) return `${base}/src/${item.github}/${encodeURIComponent(release)}`; // "Source code (zip)"
    return `${base}/gh/${item.github}/${encodeURIComponent(release)}/${encodeURIComponent(asset)}`;
  }
  if (item.url) return item.url;
  return FTC_RESOURCES + item.ftc;
}

export async function download(item, workerUrl) {
  // For ftc-resources, asking for the whole file as a range makes the server send it
  // uncompressed, so Content-Length (the file size) is available for progress and update checks.
  // A browser that doesn't treat Range as a "simple" header sends a CORS preflight, which
  // ftc-resources rejects - so if the ranged request fails, retry without it.
  const url = await sourceUrl(item, workerUrl);
  let res;
  try {
    res = await fetch(url, item.ftc ? { headers: { Range: "bytes=0-" } } : {});
  } catch (first) {
    try {
      if (!item.ftc) throw first;
      res = await fetch(url);
    } catch (cause) {
      throw new Error(
        item.github ? "couldn't reach the download proxy" : `couldn't reach ${new URL(url).hostname}`,
        { cause }
      );
    }
  }
  if (!res.ok) {
    // The Worker explains errors in plain text. Other sites send a whole web page, so leave that out.
    const explained = (res.headers.get("Content-Type") || "").startsWith("text/plain");
    throw new Error(`HTTP ${res.status} ${explained ? await res.text() : ""}`.trim());
  }
  return res;
}

function cleanName(name) {
  // Characters Windows / FAT32 / exFAT don't allow in file names.
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/[. ]+$/, "").trim();
}

export function fileName(res, item) {
  if (item.filename) return cleanName(item.filename);
  const cd = res.headers.get("Content-Disposition") || "";
  let m = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (m) {
    try {
      return cleanName(decodeURIComponent(m[1]));
    } catch {}
  }
  m = cd.match(/filename\s*=\s*"([^"]+)"/i) || cd.match(/filename\s*=\s*([^;]+)/i);
  if (m) return cleanName(m[1].trim());
  if (item.resolvedAsset) return cleanName(item.resolvedAsset);
  if (item.url) return cleanName(decodeURIComponent(new URL(item.url).pathname.split("/").pop()));
  // ftc-resources doesn't let pages read its file names, so use the manifest name.
  return cleanName(item.name + extensionFor(res.headers.get("Content-Type") || ""));
}

function extensionFor(type) {
  const map = {
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  };
  return map[type.split(";")[0].trim().toLowerCase()] || "";
}
