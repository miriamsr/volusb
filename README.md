# volusb - FTC Volunteer USB Builder

A web page that puts the latest FTC apps and volunteer documents on a USB drive with one button.

- **Chrome / Edge:** the user picks their USB drive and the page writes everything into folders on it. Running it again skips files that haven't changed and replaces the ones that have.
- **Firefox / Safari:** the page builds one `.zip` file to unzip onto the drive.

## How it fits together

```
docs/      the website (static; GitHub Pages serves this folder)
  manifest.json   the list of files - edit this to add or remove items
worker/    a small Cloudflare Worker that passes GitHub release downloads through
tools/     a script that checks every file in the list; GitHub runs it every week
```

- **ftc-resources documents** are downloaded by the page directly, because ftc-resources allows cross-site (CORS) downloads.
- **GitHub release files** go through the Worker. Browsers block web pages from reading them, because GitHub's file server sends no CORS header. The Worker fetches the file and streams it back with that header. The same applies to a release's source code zip. The Worker stores nothing, and it only serves repos listed in `ALLOWED_REPOS` in [worker/wrangler.toml](worker/wrangler.toml):
  - `/gh/{owner}/{repo}/{tag|latest}/{asset}`: a release file
  - `/src/{owner}/{repo}/{tag|latest}`: the release's source code zip

The Cloudflare free plan allows 100,000 requests a day. Each GitHub file is one request.

## Editing the file list

Each entry in [docs/manifest.json](docs/manifest.json) is one file:

```jsonc
// From a GitHub release ("latest" or a tag such as "v12.0"):
{ "id": "ds-apk", "name": "Driver Station app", "folder": "Apps",
  "github": "FIRST-Tech-Challenge/FtcRobotController", "release": "latest", "asset": "FtcDriverStation-release.apk", "mb": 38 }

// A release's "Source code (zip)" - saved with GitHub's versioned name, e.g. FtcRobotController-12.0.zip:
{ "id": "rc-source", "name": "FtcRobotController source", "folder": "Apps",
  "github": "FIRST-Tech-Challenge/FtcRobotController", "release": "latest", "sourceZip": true }

// From a repo that holds several products (like REV-Software-Binaries): the newest
// non-prerelease release whose tag matches tagMatch, and its file matching assetMatch.
// The page finds these with the GitHub API (60 lookups an hour per visitor).
{ "id": "chos", "name": "Control Hub OS", "folder": "Firmware",
  "github": "REVrobotics/REV-Software-Binaries", "tagMatch": "^(chos|ch-os)-", "assetMatch": "\\.zip$" }

// A plain link to a site that allows cross-site downloads (saved under the link's file name):
{ "id": "hub-fw", "name": "Expansion Hub firmware", "folder": "Firmware",
  "url": "https://www.revrobotics.com/content/sw/REVHubFirmware_1_08_02.bin" }

// From ftc-resources (the part of the URL after /ftc/):
{ "id": "wifi-guide", "name": "Wi-Fi Event Planning Guide", "folder": "Event", "ftc": "event/wi-fi-guide" }
```

- `id` must be unique and should never change. The page uses it to recognize a file on the drive from an earlier run, and in usage counts (`checked/<id>`).
- `folder` is the folder on the USB drive. It can be nested, for example `Manuals/Game`.
- `mb` is the file's approximate size in MB. The page shows it next to the file and adds it to the total next to the button. To find it, run the check below.
- ftc-resources files are saved as `name` plus the file type, for example `Inspection Checklist.pdf`. ftc-resources doesn't let web pages read its own (versioned) file names. When a document is updated, the next run notices the change and overwrites the file. Add `"filename": "..."` to an entry to choose a different name.
- GitHub release files keep their release name, for example `FtcDriverStation-release.apk`.
- **When you add a new GitHub repo**, also add it to `ALLOWED_REPOS` in `worker/wrangler.toml` and redeploy the Worker.

## Checking the file list

```sh
node tools/check-files.mjs
```

This tries every file in the list the way the page does, and prints each one's name and size. There's nothing to install. Run it after you edit the list.

GitHub also runs it every Thursday ([check-files.yml](.github/workflows/check-files.yml)). If something needs fixing, it opens an issue, adds a comment each week until it's fixed, and then closes the issue. It reports:

- a file that can't be downloaded
- a newer release that the page is skipping, usually because REV renamed its release tags (update `tagMatch`)
- a size that's more than 5 MB off from `mb`

**At the start of each season**, make sure it's still on. GitHub turns scheduled workflows off after 60 days without a commit. On GitHub, go to **Actions → Check files**, press **Enable workflow** if it's there, and then **Run workflow**.

## Deploying

You need [Node.js](https://nodejs.org) (LTS) and a free Cloudflare account.

1. **Worker**
   ```sh
   cd worker
   npm install          # installs wrangler locally (pinned in package-lock.json)
   npx wrangler login
   npx wrangler deploy
   ```
   Wrangler prints the Worker's URL, for example `https://volusb.<your-subdomain>.workers.dev`.
   To check it, run `curl -I https://volusb.<your-subdomain>.workers.dev/gh/FIRST-Tech-Challenge/FtcRobotController/latest/FtcDriverStation-release.apk` and look for `Access-Control-Allow-Origin: *` and a `Content-Length`.
   **GitHub token (strongly recommended).** GitHub limits anonymous downloads per IP address, and Workers share Cloudflare's IP addresses with everyone else, so without a token downloads can fail at random with "HTTP 429". With a token, the Worker uses its own limit of 5,000 requests an hour.
   1. On GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**. Set **Expiration** to 366 days or less (the FIRST-Tech-Challenge organization refuses fine-grained tokens that last longer), set **Repository access** to **Public repositories**, and add no permissions.
   2. In `worker/`, run `npx wrangler secret put GITHUB_TOKEN` and paste the token when asked. It goes straight to Cloudflare and is never stored in this repo.
   3. Put a reminder in your calendar for when it expires. An expired token doesn't break anything: the Worker falls back to anonymous requests, so the random 429s come back until you replace it.
2. **Point the site at it:** set `"workerUrl"` in `docs/manifest.json` to that URL.
3. **Website:** push this folder to a GitHub repo. Then go to **Settings → Pages → Deploy from a branch** and choose your branch and the `/docs` folder.
4. **Usage counts (optional):** create a site on [GoatCounter](https://www.goatcounter.com) and set `"goatcounterUrl"` in `docs/manifest.json` to `https://<your-code>.goatcounter.com/count`. The page sends counts straight to that address, without GoatCounter's script, so nothing is stored in visitors' browsers:
   - a page view for each visit
   - when a download starts, a `build/usb` or `build/zip` event, plus a `checked/<id>` event for each checked file (a file's count divided by the number of builds is how often people choose it)

   Pages opened from a local address, such as localhost or 192.168.x.x while testing, send no counts. Your own visits to the live site do count, unless you add your IP address under **Settings → Tracking → Ignore IPs** in GoatCounter. Remove `goatcounterUrl` to turn counting off.

## Testing locally

```sh
cd worker && npx wrangler dev          # Worker on http://localhost:8787
npx serve docs                         # in another terminal: site on http://localhost:3000
```

To test against the local Worker, temporarily set `workerUrl` in `manifest.json` to `http://localhost:8787` (the live one is `https://volusb.volusb-worker.workers.dev`). Open the site in Chrome and try it with a real USB drive. Picking the drive itself (e.g. `E:\`) works.
