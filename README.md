<h1 align="center">Pawchive Downloader</h1>

<p align="center">
  <img src="assets/social-preview.png" alt="The Pawchive Downloader browser extension: download right in your browser, in Chrome, Edge and Firefox" width="880" />
</p>

<p align="center">
  Download posts, attachments and whole creators from <a href="https://pawchive.pw">Pawchive</a>, <a href="https://kemono.cr">Kemono</a> and <a href="https://coomer.st">Coomer</a>, right in your browser.
</p>

<p align="center">
  <a href="https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/actions/workflows/ci.yml"><img src="https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/actions/workflows/codeql.yml"><img src="https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/actions/workflows/codeql.yml/badge.svg" alt="CodeQL" /></a>
  <a href="https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/releases"><img src="https://img.shields.io/github/v/release/VoxDroid/PawchiveDownloader-BrowserExtension?label=release&color=8b7cf6" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/VoxDroid/PawchiveDownloader-BrowserExtension?color=blue" alt="License" /></a>
  <img src="https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Firefox-MV3-5aa9ff" alt="Browsers" />
  <img src="https://img.shields.io/badge/languages-15-3ccf91" alt="Languages" />
</p>

<p align="center">
  <a href="https://ko-fi.com/izeno/shop/pawchivedownloader"><img src="assets/download-button.svg" alt="Get the Pawchive Downloader browser extension for Chrome, Edge and Firefox" width="400" /></a>
  <a href="https://ko-fi.com/izeno/shop/pawchivedownloader"><img src="assets/app-download-button.svg" alt="Download Pawchive Downloader for Windows, macOS and Linux" width="400" /></a>
</p>

<p align="center">
  <a href="https://ko-fi.com/izeno"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support on Ko-fi" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/panel-post.png" alt="The download panel on a Pawchive post" width="880" />
</p>

---

Pawchive Downloader adds a download panel to every post and creator page on Pawchive, Kemono and Coomer. Pick the files you want, save them as separate files or a ZIP archive, queue whole creators, and let a watchlist find new posts for you. It is the browser companion to the [Pawchive Downloader desktop app](https://github.com/VoxDroid/PawchiveDownloader): pair the two and the extension hands downloads to the app, which keeps going when the browser closes and, with its **Download outside links** on, also downloads the Mega, Google Drive and Dropbox links posts share.

**Free to build, official builds on Ko-fi.** The source code is MIT licensed and anyone can [build it](#from-source). Ready-made packages for Chrome, Edge and Firefox (signed, so it stays installed) are offered on [Ko-fi](https://ko-fi.com/izeno).

## Contents

- [Features](#features)
- [Screenshots](#screenshots)
- [Installation](#installation)
- [Using it](#using-it)
- [The desktop app](#the-desktop-app)
- [File names and folders](#file-names-and-folders)
- [Settings](#settings)
- [Privacy and politeness](#privacy-and-politeness)
- [Development](#development)
- [Project structure](#project-structure)
- [Support the project](#support-the-project)
- [Disclaimer and ethical use](#disclaimer-and-ethical-use)
- [Credits](#credits)
- [License](#license)

## Features

**Downloading**

| Feature                    | What it does                                                                                                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Three sites                | Pawchive, Kemono and Coomer, with their old kemono.su, coomer.su and .party links. Each site gets its own folder.                                                                                                                                                                   |
| Download panel             | A floating paw button on every page opens a side panel for the post, creator or list you are viewing.                                                                                                                                                                               |
| File picking               | Thumbnails of every file with category filters (images, videos, audio, archives, documents, text), select all, invert, and Shift-click ranges.                                                                                                                                      |
| Whole creators             | Load a creator's full post list, filter by title, date range and whether posts have files, and download any selection, or everything at once.                                                                                                                                       |
| Save file links            | A text file with the address of each picked file, one a line, for another download manager. Nothing is downloaded. Preview-only files have no lasting address and are left out.                                                                                                     |
| Tag links                  | A creator address with `?tag=` takes only the posts with that tag: the panel names it and offers all posts instead.                                                                                                                                                                 |
| Selection on lists         | Tick posts directly on the site's own post cards on creator pages and search results, with Shift-click ranges.                                                                                                                                                                      |
| ZIP archives               | Each post becomes one archive, streamed in the browser and split into numbered parts below the ZIP size limit. Videos and very large files are saved beside it, and files that could not be had are listed and can be retried.                                                      |
| Preview-only files         | When Pawchive only keeps a preview, the full file is fetched through the temporary link the post page offers. These files are only there for a limited time, so they go first in the queue.                                                                                         |
| Large temporary files      | Pawchive keeps very large videos and archives for some weeks only. They are listed and downloaded first. Their links do not allow going on in the middle, so a broken one starts over. One without a link fails, and is tried again.                                                |
| Post text and metadata     | Save the description as `content.txt` and/or `content.html`, plus a `post.json` with title, dates, tags and files.                                                                                                                                                                  |
| Outside links              | Mega, Google Drive, Dropbox and other links a post shares, and its archive passwords, in a Links tab and in `links.txt`. The paired desktop app downloads those of the hosts it knows, with its **Download outside links** on. A video or page a post embeds counts as one of them. |
| Comments and announcements | `comments.txt` with replies under their parent, and the creator's announcements once per download.                                                                                                                                                                                  |
| Dead media servers         | Before a Kemono or Coomer download from the panel (a post, or a loaded list of posts), the media server is checked; when it is down you choose: cancel, thumbnails instead, or queue the full files.                                                                                |
| Skip what you have         | Files are recognised by their content hash across posts and creators, so nothing downloads twice, and files you deleted from disk are downloaded again. The text of a post is saved if it is still missing. Posts you saved get a badge on the site.                                |
| Context menu and shortcuts | Right-click a post link to download the post, or any post or creator link to download or watch the creator. `Alt+Shift+O` toggles the panel, `Alt+Shift+S` (`Alt+Shift+A` in Firefox) downloads the open post.                                                                      |

**Managing**

| Feature               | What it does                                                                                                                                                                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Download queue        | Pause, resume, cancel and retry each job, and pause or resume everything at once. Live speed, progress, time left and per-file status. Jobs survive browser restarts.                                                                                                                                    |
| Retries               | Network and server errors retry with growing, jittered pauses; disk and permission errors stop at once. Failed files, and creators that could not be looked up, are tried again later by themselves. A file the server no longer has is skipped for 7 days instead of being asked for again.             |
| Desktop app           | Pair with Pawchive Downloader on this computer: while it runs, downloads go to it. Watching and stopping reach its watchlist too, from the panel, popup, right-click menu and dashboard. The popup shows its queue. The extension takes over when it is closed. The app shows this browser as connected. |
| Favorites             | Star posts and creators, keep notes, download again in one click, and move the list to the desktop app and back.                                                                                                                                                                                         |
| Favorites from a site | Signed in on Pawchive, Kemono or Coomer? Open the panel there and press the star: your account's favorite creators and posts are read, and the ones you pick go on the watchlist or favorites, here or in the app.                                                                                       |
| Read markers          | Posts you opened before get a Seen badge on the site's lists.                                                                                                                                                                                                                                            |
| Backup                | One file with settings, watchlist, favorites, history and read markers, restored on another browser.                                                                                                                                                                                                     |
| History               | Every finished download with files, size, duration and errors. Search, filter, show in folder, download again, export as CSV or JSON.                                                                                                                                                                    |
| Watchlist             | Follow creators, or one tag of a creator from a `?tag=` address. New posts are found on a schedule (hourly to daily), shown with a badge and a notification, and downloaded in one click or automatically. Posts that Pawchive adds late, under an older date, are found too.                            |
| Logs                  | A searchable, filterable log of what the extension did and why, with copy and save.                                                                                                                                                                                                                      |
| New versions          | Off until you turn it on (About or Settings): once a day the extension asks GitHub for the newest version and says so. No new permission.                                                                                                                                                                |

**Interface**

| Feature          | What it does                                                                                                                                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Design           | Square edges, large buttons and JetBrains Mono throughout, icons drawn for the project, eleven themes (Midnight, Graphite, Plum, Forest, Ember, Ocean, Cherry, Pitch black, Light, Paper, Mint) plus Match system, and any accent color.                                                                                                |
| Hand-drawn looks | Night ink, Sketchbook, Riso print, Blueprint, Neon and Sticker pack, the same as in the desktop app. Each redraws every icon in its own style and brings its own colors, paper and buttons, logo included, on the dashboard, the popup and the panel on the sites; Standard keeps your theme and accent. [See them](#hand-drawn-looks). |
| Motion           | Eased transitions, springy controls and virtualized lists that stay smooth with thousands of posts. Respects reduced motion.                                                                                                                                                                                                            |
| Languages        | English, Japanese, Korean, Simplified and Traditional Chinese, Spanish, Brazilian Portuguese, Russian, German, French, Italian, Filipino, Indonesian, Vietnamese and Thai, switchable live.                                                                                                                                             |
| Dashboard        | Downloads, history, watchlist, favorites, logs, settings and an about page in a full tab. Settings sync across your browsers.                                                                                                                                                                                                           |
| Privacy blur     | Thumbnails, avatars and banners stay blurred until you point at them; creator pictures that cannot load show initials.                                                                                                                                                                                                                  |

## Screenshots

| Creator page with selection                            | Download queue                                         |
| ------------------------------------------------------ | ------------------------------------------------------ |
| ![Creator panel](docs/screenshots/panel-creator.png)   | ![Downloads](docs/screenshots/dashboard-downloads.png) |
| **Watchlist**                                          | **Settings**                                           |
| ![Watchlist](docs/screenshots/dashboard-watchlist.png) | ![Settings](docs/screenshots/dashboard-settings.png)   |

<p align="center"><img src="docs/screenshots/popup.png" alt="Toolbar popup" width="300" /></p>

### Hand-drawn looks

Settings > Appearance > Look redraws the whole extension, every icon included. Here is the panel on a post in each of the six:

| ![Night ink](docs/screenshots/look-ink.png)       | ![Sketchbook](docs/screenshots/look-sketchbook.png) | ![Riso print](docs/screenshots/look-riso.png)      |
| ------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------- |
| **Night ink**: wobbly ink lines on a dark page    | **Sketchbook**: pencil with hatching on paper       | **Riso print**: two offset print inks              |
| ![Blueprint](docs/screenshots/look-blueprint.png) | ![Neon](docs/screenshots/look-neon.png)             | ![Sticker pack](docs/screenshots/look-sticker.png) |
| **Blueprint**: white drafting lines on blue       | **Neon**: glowing tubes on a dark wall              | **Sticker pack**: die-cut stickers                 |

<p align="center"><img src="docs/screenshots/looks.png" alt="Picking a look in the dashboard's Settings, with Sketchbook on" width="880" /></p>

## Installation

Get the package for your browser from the [official build on Ko-fi](https://ko-fi.com/izeno/shop/pawchivedownloader), or [build it from source](#from-source). Each official package is a zip with the extension, a `README.txt` with these steps, and the license.

### Chrome, Edge, Brave, Vivaldi and other Chromium browsers

1. Unzip `PawchiveDownloader-Extension-<version>-chrome.zip` (or `-edge.zip` for Edge) somewhere you will keep: the extension runs from there.
2. Open `chrome://extensions` (`edge://extensions` in Edge) and turn on **Developer mode**.
3. Click **Load unpacked** and pick the `extension` folder inside.
4. Pin the paw icon to the toolbar.

To update, replace the folder's contents with the new version and press the reload button on the extension's card. Settings, history, the watchlist and favorites are kept. Requires Chrome 116 or newer.

The extension does not update itself. To be told of a new version, turn on **Look for new versions** on the About page or in Settings. The popup asks you this once, from the second time you open it; nothing is asked of GitHub before you say yes.

### Firefox

`PawchiveDownloader-Extension-<version>-firefox.zip` holds a package signed by Mozilla (`.xpi`): open it in Firefox (drag it onto a Firefox window, or use **about:addons > gear menu > Install Add-on From File**) and confirm. It stays installed; to update, install the newer `.xpi` the same way.

A build made from source is unsigned: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and pick `manifest.json` in `.output/firefox-mv3`. Temporary add-ons are removed when Firefox restarts.

Requires Firefox 140 or newer on a computer. Firefox for Android does not let extensions download files, so the extension does not work there. If Firefox asks, allow access to the three sites; Settings shows a banner when access is missing.

### From source

```bash
pnpm install
```

```bash
pnpm build
```

```bash
pnpm build:firefox
```

The unpacked extensions are written to `.output/chrome-mv3` and `.output/firefox-mv3`.

## Using it

1. Open a post or a creator on [pawchive.pw](https://pawchive.pw), [kemono.cr](https://kemono.cr) or [coomer.st](https://coomer.st).
2. Click the paw button in the corner, press `Alt+Shift+O`, or open the toolbar popup.
3. On a post, pick files; on a creator, load the post list and pick posts; on any list, switch on **Select posts on the page** and tick cards.
4. Choose **Separate files** or **ZIP archive** and press **Download**.
5. Follow progress in the panel, the popup or the dashboard. Downloads keep going in the background.

Files are saved in your browser's downloads folder, organised by the folder template (by default `<site>/<creator> (<service>)/<date> <title> [<post id>]/`, so `Kemono/...` for Kemono posts).

To hand downloads to the desktop app, open **Settings > Desktop app**, then in the app open Settings > Browser extension, turn it on and press **Pair a browser**. Enter the six-digit code in the extension and switch on **Send downloads to the app**. The app notices the new browser by itself, shows it as connected while the browser runs, and forgets it when you unpair here while the app runs. Remove the browser in the app instead and the extension notices on its next download or watch change, says so, and its **Settings > Desktop app** has the field for a new code.

## The desktop app

[Pawchive Downloader](https://github.com/VoxDroid/PawchiveDownloader) is the desktop app for Windows, macOS and Linux that this extension pairs with. It keeps downloading after the browser closes, resumes downloads, checks every file from the sites against its SHA-256, can download and unpack the Mega, Google Drive, Dropbox, Pixeldrain and MediaFire links that posts share, and searches every creator by name.

With the two paired and **Send downloads to the app** on, downloads go to the app. The popup shows the app's queue with pause, resume and retry. When the app is closed, the extension downloads by itself.

**Watch in the app too** (on by default once paired) keeps the two watchlists in step: watching and stopping in the extension, by any way, does the same in the app. While the app is closed, the changes wait (one for each creator, 90 days at most) and are sent when it runs. From app 2.7.0, one that waited does not overrule what you chose in the app since. If you removed the browser in the app, what you stopped watching is sent once you pair again; unpairing in the extension drops what waits. Switched off, what waits is dropped, except what you picked for the app from a site's favorites; the switch syncs with your browser's settings, so off in one browser is off in all of them. Creators you watched before are offered once, on the dashboard's Watchlist page and under Settings > Desktop app. After a **No, do not add** you can still add them later under Settings > Desktop app. Stopping in the app does not stop watching in the extension. Both check for new posts, so both may tell you of the same one.

Some of this needs a newer app (2.7.0): stopping from the extension, adding favorites, and the large temporary files. For the first two the extension says so, and a stop waits for the newer app. An app older than 2.5.0 cannot be told which files of a post were picked, so **Download again** of picked files is then done by the extension.

With **Send downloads to the app** on and an app older than 2.7.0, the large temporary files of Pawchive go like this:

- **The extension downloads them** (nothing is missed): files you pick in a post in the panel, and posts you pick in a creator's list in the panel, when those posts have large files; and **Download again** of files picked by hand.
- **The app gets the download and leaves them out:** **Download all posts** or a tag (panel, popup, right-click menu), posts chosen with **Select posts on the page**, **Download this post** (popup, right-click menu), **Download again** of whole posts, downloads from the Favorites page, and new posts of watched creators, whether you download them or they download by themselves.

For the second group you are told that the app leaves them out: on screen, or for the right-click menu and automatic downloads by a notification (none with notifications off). Pawchive drops these files after some weeks, so update the app, or switch **Send downloads to the app** off for such downloads.

If the app does not say whether it took a download, you are told, and it is not downloaded twice. The connection stays on this computer (`127.0.0.1`) and is described in the app's [docs/BRIDGE.md](https://github.com/VoxDroid/PawchiveDownloader/blob/main/docs/BRIDGE.md).

<p align="center">
  <a href="https://ko-fi.com/izeno/shop/pawchivedownloader"><img src="assets/app-download-button.svg" alt="Download Pawchive Downloader for Windows, macOS and Linux" width="400" /></a>
</p>

## File names and folders

Three templates decide where things go. They are edited in **Settings > File names** with a live example and presets.

| Token                              | Meaning                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `{site}`                           | Site the post is on (`Pawchive`, `Kemono`, `Coomer`)                                                          |
| `{service}`                        | Service the post came from (`patreon`, `fanbox`)                                                              |
| `{creator}`, `{creator_id}`        | Creator name and ID                                                                                           |
| `{post_id}`, `{title}`             | Post ID and title                                                                                             |
| `{published}`, `{added}`, `{date}` | Publish date, archive date, download date; take a format such as `{published:YYYY-MM-DD}` or `{date:YYYY/MM}` |
| `{index}`, `{count}`               | File number in the post (`{index:3}` gives `007`) and number of files                                         |
| `{name}`, `{filename}`, `{ext}`    | Original name without and with extension, and the extension                                                   |
| `{hash}`                           | Content hash (`{hash:8}` for the first eight characters)                                                      |
| `{role}`                           | `file`, `attachment` or `inline`                                                                              |

Defaults:

| Template  | Default                                                                   |
| --------- | ------------------------------------------------------------------------- |
| Folder    | `{site}/{creator} ({service})/{published:YYYY-MM-DD} {title} [{post_id}]` |
| File name | `{index:2}_{filename}`                                                    |
| ZIP name  | `{creator} - {published:YYYY-MM-DD} {title} [{post_id}]`                  |

Every value is cleaned so names are valid on Windows, macOS and Linux: reserved names and characters, invisible direction marks and shortcut extensions are neutralised, `..` can never leave the downloads folder, and long paths are shortened while keeping the extension.

## Settings

| Area               | Settings                                                                                                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Appearance         | Language, look, theme, accent color, animations                                                                                                                                                                                                                                                                        |
| Downloads          | Default format, simultaneous downloads (1 to 5), time between requests, retries, automatic retries, what to do when a file exists, skip downloaded files, preview-only files (temporary link, preview image or skip), thumbnail fallback, post text, metadata, links file, comments, announcements, default file types |
| File names         | Folder, file and ZIP templates with presets and a token reference                                                                                                                                                                                                                                                      |
| ZIP archives       | Largest archive (split above it), save videos beside the archive, save files above a size separately                                                                                                                                                                                                                   |
| On Pawchive        | Floating button and its corner, panel side, selection on post lists, saved-post badges, read markers, blur previews                                                                                                                                                                                                    |
| Background         | Notifications, private notifications, watchlist check interval, history recording                                                                                                                                                                                                                                      |
| Desktop app        | Pairing with Pawchive Downloader, sending downloads to it                                                                                                                                                                                                                                                              |
| Keyboard shortcuts | The panel and download shortcuts, and a button to change them in the browser                                                                                                                                                                                                                                           |
| Data               | Export and import settings (a file that is not settings is refused), full backup and restore, reset to defaults                                                                                                                                                                                                        |

## Privacy and politeness

- **No data collection.** No accounts, tracking or analytics. Settings sync through your browser's own sync; history, watchlist, favorites and logs stay on your device. The extension talks only to Pawchive, Kemono and Coomer and their file servers, to `127.0.0.1` (the desktop app on this computer), and, only if you turn on the check for new versions or press **Check now**, to `api.github.com`. See [PRIVACY.md](PRIVACY.md).
- **Polite by design.** Pawchive asks for at most five downloads at once and one new request per second. The extension downloads at most five files at once and starts at most one a second, ZIP archives included; looking up posts goes one request after the other, with a short pause between them. When the site answers `429 Too Many Requests` (or `503` with `Retry-After`), every request to that site waits for the cooldown, then resumes staggered so they do not stampede. The rules are the same as in KemonoDownloader.
- **Minimal permissions.** `downloads`, `storage`, `unlimitedStorage` (history and large queues), `contextMenus`, `notifications`, `alarms` (watchlist schedule and retries), `offscreen` (Chrome and Edge only, to build ZIP archives), access to the three sites, and `127.0.0.1` only when you pair the desktop app.

## Development

Requirements: Node.js 22.22.2 or newer and pnpm 10.

| Command                                                | Purpose                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `pnpm dev` / `pnpm dev:firefox`                        | Run with hot reload in a fresh browser profile                                 |
| `pnpm build` / `pnpm build:firefox` / `pnpm build:all` | Production builds                                                              |
| `pnpm zip:all`                                         | Zips for Chrome and Firefox (Edge: `pnpm wxt zip -b edge`)                     |
| `pnpm check`                                           | Lint, format check, type check, translation check and unit tests               |
| `pnpm test` / `pnpm test:coverage`                     | Vitest unit and component tests                                                |
| `pnpm test:e2e`                                        | Playwright end-to-end tests against a mocked Pawchive (run `pnpm build` first) |
| `pnpm test:e2e:coverage`                               | The same tests, measuring that all of the code runs                            |
| `pnpm lint:locales`                                    | Verify every translation                                                       |
| `pnpm lint:firefox`                                    | Mozilla's add-on linter on the Firefox build                                   |
| `pnpm icons`                                           | Redraw the hand-drawn icon in Blender (headless) at every size                 |

Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Translations live in `src/lib/i18n/locales/` and are described in [docs/TRANSLATING.md](docs/TRANSLATING.md). Releases are described in [docs/RELEASING.md](docs/RELEASING.md).

### Quality gates

CI runs on every pull request and every push to `main`: ESLint, Prettier, `svelte-check`, the translation checker, unit tests with coverage on Linux, Windows and macOS, builds for Chrome, Edge and Firefox with Mozilla's add-on linter, and the Playwright suite. CodeQL scans the code and Dependabot keeps dependencies current. Official packages are built from version tags in a separate repository; see [docs/RELEASING.md](docs/RELEASING.md). The workflows adapt to whether the repository is private or public and can be tuned with repository variables; see [docs/CI.md](docs/CI.md).

## Project structure

```
src/
  entrypoints/
    background.ts        Download engine host, messaging, watchlist, menus, badge
    content/             In-page panel (Svelte, shadow DOM) and post card selection
    popup/               Toolbar popup
    options/             Dashboard: downloads, history, watchlist, favorites, logs, settings, about
    offscreen/           Chrome and Edge only: builds ZIP archives
  lib/
    pawchive/            URLs, API client, normalization, relay links
    net/limiter.ts       Request pacing and rate-limit cooldowns
    jobs/                Planner (posts to download items) and the download engine
    zip/                 Streaming ZIP builder and its hosts
    download/            Path templates and file name sanitizing
    storage/             IndexedDB history and synced settings
    i18n/                Runtime translations and formatting
  ui/                    Design tokens, hand-drawn looks, components, shared state, icons
tests/
  unit/                  Vitest unit and component tests
  e2e/                   Playwright tests that load the built extension
scripts/                 Font subsetting, icons, locale tools, screenshots
```

A deeper tour is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Support the project

Pawchive Downloader is free and open source, and it will stay that way. The [official build on Ko-fi](https://ko-fi.com/izeno) is the easiest way to get it (with a signed Firefox package) and keeps the project going; Supporters get it free. Starring the repository, reporting bugs and improving translations help just as much.

## Disclaimer and ethical use

Pawchive Downloader is a tool for personal and educational use. The maintainers do not condone the unauthorized distribution of copyrighted material. You are responsible for making sure you have the right to access and download content, and for following the law and the terms of the platforms the content comes from.

Creators rely on their supporters. Download only what you are entitled to, keep it for personal use, and support the creators you enjoy on their own pages. This project is not affiliated with Pawchive.

## Credits

- Built by [VoxDroid](https://github.com/VoxDroid), companion to the [Pawchive Downloader desktop app](https://github.com/VoxDroid/PawchiveDownloader), the successor of [KemonoDownloader](https://github.com/VoxDroid/KemonoDownloader).
- [JetBrains Mono Nerd Font](https://github.com/ryanoasis/nerd-fonts) under the SIL Open Font License 1.1 (see `public/fonts/OFL.txt`).
- [WXT](https://wxt.dev), [Svelte](https://svelte.dev) and [fflate](https://github.com/101arrowz/fflate).

## License

[MIT](LICENSE)
