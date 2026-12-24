// FTC USB Builder - page logic.
// Chrome/Edge: writes files straight into a folder (the USB drive) the user picks.
// Other browsers: builds one .zip to unzip onto the drive.

import { download, fileName, forgetReleases } from "./sources.js";
import { Zip } from "./zip.js";

const STATE_FILE = ".ftc-usb.json"; // remembers what was written, so re-runs skip unchanged files
const README_FILE = "README - Contents.txt";

const $ = (sel) => document.querySelector(sel);
const canWriteToDrive = "showDirectoryPicker" in window;
let manifest;
let busy = false;

// ---------- setup ----------

async function init() {
  try {
    const res = await fetch("manifest.json", { cache: "no-store" });
    manifest = await res.json();
  } catch (e) {
    $("#summary").textContent = "Couldn't load the file list (manifest.json).";
    return;
  }
  renderList();
  $("#mode-usb").hidden = !canWriteToDrive;
  $("#mode-zip").hidden = canWriteToDrive;
  $("#go").textContent = canWriteToDrive ? "Choose USB drive and download" : "Download as .zip";
  $("#go").disabled = false;
  $("#go").addEventListener("click", () => run(canWriteToDrive ? buildOnDrive : buildZip));
  $("#all").addEventListener("click", () => setAll(true));
  $("#none").addEventListener("click", () => setAll(false));
  $("#list").addEventListener("change", onCheckboxChange);
  countPageView();
}

function renderList() {
  const groups = new Map();
  for (const item of manifest.items) {
    if (!groups.has(item.folder)) groups.set(item.folder, []);
    groups.get(item.folder).push(item);
  }
  const list = $("#list");
  list.replaceChildren();
  for (const [folder, items] of groups) {
    const section = document.createElement("section");
    const h = document.createElement("h3");
    h.innerHTML = `<label class="section-toggle"><input type="checkbox"><span></span></label>`;
    h.querySelector("span").textContent = folder;
    section.append(h);
    for (const item of items) {
      const row = document.createElement("label");
      row.className = "item";
      row.innerHTML = `<input type="checkbox" checked><span class="name"></span><span class="status"></span>`;
      row.querySelector("input").dataset.id = item.id;
      row.querySelector(".name").textContent = item.name;
      item.row = row;
      showSize(item);
      section.append(row);
    }
    list.append(section);
    syncSection(section);
  }
  showTotal();
}

// The checkbox in a section's heading checks or unchecks every file in that section.
function onCheckboxChange(e) {
  const section = e.target.closest("section");
  if (e.target.matches(".section-toggle input")) {
    for (const box of section.querySelectorAll(".item input")) box.checked = e.target.checked;
  }
  syncSection(section);
  showTotal();
}

// When only some of a section's files are checked, its heading checkbox shows a dash. The box stays
// checked underneath, so one click on a partly checked section unchecks the whole section.
function syncSection(section) {
  const boxes = [...section.querySelectorAll(".item input")];
  const checked = boxes.filter((b) => b.checked).length;
  const toggle = section.querySelector(".section-toggle input");
  toggle.checked = checked > 0;
  toggle.indeterminate = checked > 0 && checked < boxes.length;
}

function setAll(on) {
  for (const box of document.querySelectorAll("#list .item input")) box.checked = on;
  for (const section of document.querySelectorAll("#list section")) syncSection(section);
  showTotal();
}

function selectedItems() {
  return manifest.items.filter((i) => i.row.querySelector("input").checked);
}

function setStatus(item, text, kind = "") {
  const s = item.row.querySelector(".status");
  s.textContent = text;
  s.className = "status " + kind;
}

// Until a file starts downloading, its status is its size. The sizes come from "mb" in manifest.json,
// so they're approximate; looking up the real ones would take a request per file on every visit.
function showSize(item) {
  setStatus(item, item.mb ? `${item.mb} MB` : "");
}

function showTotal() {
  const items = selectedItems();
  const total = items.reduce((sum, i) => sum + (i.mb || 0), 0);
  const size = total >= 1000 ? `${(total / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(total))} MB`;
  $("#total").textContent = items.length
    ? `${items.length} ${items.length === 1 ? "file" : "files"}, about ${size}`
    : "Nothing selected";
}

async function run(fn) {
  if (busy) return;
  const items = selectedItems();
  if (!items.length) return ($("#summary").textContent = "Nothing selected.");
  busy = true;
  $("#go").disabled = true;
  for (const item of manifest.items) showSize(item);
  forgetReleases(); // look up releases fresh each run
  try {
    await fn(items);
  } catch (e) {
    $("#summary").textContent = "Stopped: " + e.message;
  } finally {
    busy = false;
    $("#go").disabled = false;
  }
}

// ---------- usage counts (GoatCounter) ----------

// Counts go straight to GoatCounter's /count address instead of through its script, so nothing is
// stored in the visitor's browser. Off unless manifest.json sets goatcounterUrl, and off when the page
// is opened from this computer or the local network (the same check GoatCounter's script makes).
const isLocal =
  location.protocol === "file:" ||
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0$|\[::1\]$)/.test(location.hostname);
let countQueue = Promise.resolve();

function count(data) {
  if (!manifest.goatcounterUrl || isLocal) return;
  const params = new URLSearchParams({ ...data, s: screen.width, rnd: Math.random().toString(36).slice(2, 7) });
  const url = `${manifest.goatcounterUrl}?${params}`;
  // GoatCounter takes about 4 counts a second from one visitor, so send them 350 ms apart.
  // Nothing waits for them, and one that's blocked or fails can't stop a build.
  countQueue = countQueue.then(() => {
    try {
      // No sendBeacon in this browser, or it refused: send the same request as an image instead.
      if (!navigator.sendBeacon?.(url)) new Image().src = url;
    } catch {}
    return new Promise((done) => setTimeout(done, 350));
  });
}

function countPageView() {
  count({ p: location.pathname, t: document.title, r: document.referrer });
}

// One event per build, then one per checked file: a file's count divided by the number of builds
// is how often people choose it.
function countBuild(mode, items) {
  count({ p: `build/${mode}`, t: mode === "usb" ? "Build: USB drive" : "Build: .zip", e: true });
  for (const item of items) count({ p: `checked/${item.id}`, t: item.name, e: true });
}

// ---------- progress ----------

function mb(bytes) {
  return (bytes / 1048576).toFixed(1) + " MB";
}

// Pass bytes through while reporting progress.
function withProgress(body, total, item) {
  let done = 0;
  let last = 0;
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, ctl) {
        done += chunk.byteLength;
        const now = performance.now();
        if (now - last > 150) {
          last = now;
          setStatus(item, total ? `${Math.floor((done / total) * 100)}% of ${mb(total)}` : mb(done), "working");
        }
        ctl.enqueue(chunk);
      },
    })
  );
}

// ---------- writing straight to the drive (Chrome / Edge) ----------

async function getDir(root, path, create) {
  let dir = root;
  for (const part of path.split("/").filter(Boolean)) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

async function fileExists(root, path) {
  const parts = path.split("/");
  const name = parts.pop();
  try {
    await (await getDir(root, parts.join("/"), false)).getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function removeFile(root, path) {
  const parts = path.split("/");
  const name = parts.pop();
  try {
    await (await getDir(root, parts.join("/"), false)).removeEntry(name);
  } catch {}
}

async function readState(root) {
  try {
    const file = await (await root.getFileHandle(STATE_FILE)).getFile();
    const state = JSON.parse(await file.text());
    if (state && typeof state.items === "object") return state;
  } catch {}
  return { items: {} };
}

async function writeText(root, name, text) {
  const w = await (await root.getFileHandle(name, { create: true })).createWritable();
  await w.write(text);
  await w.close();
}

async function buildOnDrive(items) {
  let root;
  try {
    root = await window.showDirectoryPicker({ id: "ftc-usb", mode: "readwrite" });
  } catch (e) {
    if (e.name === "AbortError") return ($("#summary").textContent = "No drive chosen.");
    throw e;
  }
  countBuild("usb", items);

  const state = await readState(root);
  let written = 0, current = 0, failed = 0;
  $("#summary").textContent = `Writing to "${root.name}"…`;

  for (const item of items) {
    setStatus(item, "Starting…", "working");
    let path, createdNew = false;
    try {
      const res = await download(item, manifest.workerUrl);
      const name = fileName(res, item);
      path = `${item.folder}/${name}`;
      const size = Number(res.headers.get("Content-Length")) || null;
      const etag = res.headers.get("ETag");
      const prev = state.items[item.id];

      if (prev && prev.path === path && prev.size === size && prev.etag === etag && (await fileExists(root, path))) {
        await res.body.cancel();
        setStatus(item, "Already up to date", "ok");
        current++;
        continue;
      }

      const dir = await getDir(root, item.folder, true);
      createdNew = !(await fileExists(root, path));
      const file = await dir.getFileHandle(name, { create: true });
      // pipeTo commits the file when the download finishes, and discards it if the download fails.
      await withProgress(res.body, size, item).pipeTo(await file.createWritable());

      if (prev && prev.path !== path) await removeFile(root, prev.path); // replaced by a newer version
      state.items[item.id] = { name: item.name, path, size, etag, updated: new Date().toISOString() };
      await writeText(root, STATE_FILE, JSON.stringify(state, null, 2));
      setStatus(item, `Saved (${mb((await file.getFile()).size)})`, "ok");
      written++;
    } catch (e) {
      if (createdNew) await removeFile(root, path); // don't leave an empty file behind
      setStatus(item, "Failed: " + e.message, "err");
      failed++;
    }
  }

  await writeText(root, README_FILE, readme(state.items));
  $("#summary").textContent =
    `Finished: ${written} downloaded, ${current} already up to date` + (failed ? `, ${failed} failed.` : ".");
}

function readme(entries) {
  const byFolder = {};
  for (const e of Object.values(entries)) {
    const [folder, ...rest] = e.path.split("/");
    (byFolder[folder] ||= []).push(`  ${rest.join("/")}    (updated ${e.updated.slice(0, 10)})`);
  }
  let text = `FTC Volunteer USB\r\nLast updated: ${new Date().toLocaleString()}\r\nBuilt from: ${location.href}\r\n`;
  for (const [folder, lines] of Object.entries(byFolder)) text += `\r\n${folder}\r\n${lines.sort().join("\r\n")}\r\n`;
  return text;
}

// ---------- zip fallback (Firefox / Safari) ----------

async function buildZip(items) {
  countBuild("zip", items);
  $("#summary").textContent = "Building zip…";
  const zip = new Zip();
  const entries = {};
  let failed = 0;

  for (const item of items) {
    setStatus(item, "Starting…", "working");
    try {
      const res = await download(item, manifest.workerUrl);
      const path = `${item.folder}/${fileName(res, item)}`;
      const size = Number(res.headers.get("Content-Length")) || null;
      const saved = await zip.add(path, withProgress(res.body, size, item));
      entries[item.id] = { name: item.name, path, updated: new Date().toISOString() };
      setStatus(item, `Added (${mb(saved)})`, "ok");
    } catch (e) {
      setStatus(item, "Failed: " + e.message, "err");
      failed++;
    }
  }
  await zip.add(README_FILE, new Blob([readme(entries)]).stream());

  const blob = zip.finish();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "FTC-Volunteer-USB.zip";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  $("#summary").textContent =
    `Zip ready (${mb(blob.size)}). Unzip it onto your USB drive.` + (failed ? ` ${failed} file(s) failed.` : "");
}

init();
