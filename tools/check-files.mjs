// Checks that the page can still download every file in docs/manifest.json, and says what needs fixing.
//
//   node tools/check-files.mjs              prints the result
//   node tools/check-files.mjs report.md    also writes any problems to report.md, for the weekly check's issue
//
// It runs the page's own download code (docs/sources.js), but stops once a file starts arriving.

import { readFile, writeFile } from "node:fs/promises";
import { download, fileName, newestMatching, releases } from "../docs/sources.js";

const TRIES = 3; // a file has to fail this many times, RETRY_AFTER apart, to count as a problem
const RETRY_AFTER = 30_000;
const SIZE_SLACK = 5; // how many MB a file's size can be off from its "mb" before that's worth fixing

// A browser only lets the page read a file from another site if that site allows it (CORS), and
// hides most of the headers that come with it. Node does neither, so do both here. Otherwise a
// file that the page can't read would look fine.
const ORIGIN = "https://example.com"; // stands in for the page's address
const ALWAYS_READABLE = ["cache-control", "content-language", "content-length", "content-type", "expires", "last-modified", "pragma"];
const nodeFetch = globalThis.fetch;
globalThis.fetch = async (url, { headers } = {}) => {
  const { host } = new URL(url);
  const sent = { ...headers, Origin: ORIGIN };
  // GitHub allows few lookups without a token, and the computers that run Actions share that limit.
  if (host === "api.github.com" && process.env.GITHUB_TOKEN) sent.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await nodeFetch(url, { headers: sent, signal: AbortSignal.timeout(20_000) });
  const allowed = res.headers.get("Access-Control-Allow-Origin");
  if (allowed !== "*" && allowed !== ORIGIN) throw new Error(res.ok ? `${host} doesn't let web pages read it` : `HTTP ${res.status}`);
  const exposed = (res.headers.get("Access-Control-Expose-Headers") || "").toLowerCase().split(/[\s,]+/);
  const readable = [...res.headers].filter(([name]) => ALWAYS_READABLE.includes(name) || exposed.includes(name));
  return new Response(res.body, { status: res.status, headers: readable });
};

// REV has renamed its release tags several times (ch-os- became chos-, sparkmax- became sm-). When
// that happens, tagMatch still finds the last release with the old name, so nothing fails and the
// page keeps offering an old version. The titles have stayed the same, so look for a newer release
// with the same product in its title.
async function skippedRelease(item) {
  const used = await newestMatching(item);
  const product = (used.name || used.tag_name).replace(/ (OS |firmware )?v?\d.*$/i, ""); // "Control Hub OS 1.1.6" -> "Control Hub"
  const newer = (await releases(item.github)).find(
    (r) => !r.draft && !r.prerelease && r.published_at > used.published_at && (r.name || r.tag_name).includes(product)
  );
  return newer && `the page uses \`${used.tag_name}\`, but \`${newer.tag_name}\` (\`${newer.name}\`, ${newer.published_at.slice(0, 10)}) looks newer. Check its \`tagMatch\` and \`assetMatch\`.`;
}

// What a file is called on the drive, its size, and anything that needs fixing. Throws if it doesn't download.
async function check(item) {
  const res = await download(item, manifest.workerUrl);
  await res.body.cancel(); // it's arriving, so there's no need for the rest
  const name = fileName(res, item);
  const mb = Number(res.headers.get("Content-Length")) / 1048576; // 0 if the server doesn't say
  const problems = [];
  if (!/\.\w+$/.test(name)) problems.push(`this isn't a document or app any more: the server sends \`${res.headers.get("Content-Type")}\`.`);
  if (mb && Math.abs(mb - (item.mb || 0)) > SIZE_SLACK) problems.push(`it's now ${Math.round(mb)} MB. Its \`mb\` says ${item.mb ?? "nothing"}.`);
  const skipped = item.tagMatch && (await skippedRelease(item));
  if (skipped) problems.push(skipped);
  return { name, mb, problems };
}

const manifest = JSON.parse(await readFile(new URL("../docs/manifest.json", import.meta.url), "utf8"));
const broken = [];
const outdated = [];
const line = (item, problem) => `- **${item.name}** (\`${item.id}\`): ${problem}`;

let left = manifest.items;
for (let n = 1; left.length; n++) {
  const results = await Promise.all(
    left.map(async (item) => {
      try {
        return { item, ...(await check(item)) };
      } catch (e) {
        return { item, failure: e.cause ? `${e.message} (${e.cause.message})` : e.message };
      }
    })
  );
  for (const { item, failure, name, mb, problems } of results) {
    if (failure) {
      console.log(`FAIL             ${item.folder}/${item.name}: ${failure}`);
      if (n === TRIES) broken.push(line(item, `it can't be downloaded: ${failure}.`));
    } else {
      console.log(`ok    ${mb ? mb.toFixed(1).padStart(6) + " MB" : "        ?"}  ${item.folder}/${name}`);
      outdated.push(...problems.map((p) => line(item, p)));
    }
  }
  left = n < TRIES ? results.filter((r) => r.failure).map((r) => r.item) : [];
  if (left.length) {
    console.log(`Trying ${left.length} again in ${RETRY_AFTER / 1000} seconds.`);
    await new Promise((done) => setTimeout(done, RETRY_AFTER));
  }
}

const report = [...broken, ...outdated];
if (report.length) {
  console.log(`\nNeeds fixing in docs/manifest.json:\n${report.join("\n")}`);
  if (process.argv[2]) await writeFile(process.argv[2], `These files in \`docs/manifest.json\` need fixing:\n\n${report.join("\n")}\n`);
  process.exitCode = 1;
} else {
  console.log(`\nAll ${manifest.items.length} files are fine.`);
}
