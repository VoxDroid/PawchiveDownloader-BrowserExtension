# Architecture

Pawchive Downloader is a Manifest V3 extension built with
[WXT](https://wxt.dev), TypeScript and Svelte 5. One code base produces the
Chrome, Edge and Firefox packages.

## The pieces

```
 pawchive.pw page                     extension
 +---------------------+   messages   +------------------------------------+
 | content script      | -----------> | background (service worker in      |
 |  - panel (Svelte,   |   live port  |  Chrome, event page in Firefox)    |
 |    shadow DOM)      | <----------- |  - DownloadEngine (job queue)      |
 |  - post card boxes  |              |  - SiteLimiter (pacing, cooldowns) |
 |  - API reads        |              |  - watchlist, menus, badge, alarms |
 +---------------------+              +-----------------+------------------+
                                                        |
 popup / dashboard (Svelte) ---- messages / live ------>|
                                                        | ZIP jobs
                                      +-----------------v------------------+
                                      | offscreen document (Chrome, Edge)  |
                                      |  streams files into fflate ZIPs    |
                                      +------------------------------------+
```

- **Content script** (`src/entrypoints/content`). Runs on Pawchive, Kemono
  and Coomer (current and old domains), mounts the panel in a shadow root so the site's styles cannot leak in, and
  reads the API from the page's own origin so requests carry the user's
  session. It also adds selection boxes and "Saved" badges to the site's
  `article.post-card` elements.
- **Background** (`src/entrypoints/background.ts`). Owns the download engine,
  routes typed messages (`src/lib/messages.ts`), pushes live job summaries to
  every open UI over a port, checks the watchlist on an alarm, and maintains
  context menus, keyboard commands, the badge and notifications. Messages
  reach only its own handlers. With the desktop app paired, `src/lib/bridge.ts`
  hands jobs to the app on `127.0.0.1` instead (see the app's `docs/BRIDGE.md`);
  when the app that runs does not know this browser any more, nothing is sent
  and the options page offers to pair again. Watch changes go to the app through
  `src/lib/appwatch.ts` (see below).
- **Offscreen document** (`src/entrypoints/offscreen`). Chrome's service
  worker cannot create object URLs, so ZIP archives are built in an offscreen
  page. Before each request it asks the background to pace it, so one limiter
  still governs everything. Firefox builds archives in its background page.
- **Popup and dashboard** (`src/entrypoints/popup`, `src/entrypoints/options`).
  Svelte pages sharing components and state from `src/ui`.

## Data flow of a download

1. The panel sends `jobs:create` with a `JobRequest`: posts it already
   loaded, post references, or a whole creator.
2. The engine resolves references and creators through `PawchiveClient`,
   then `planPost` (`src/lib/jobs/plan.ts`) turns each post into items: one per
   file, a ZIP item, and text items for `content.txt`, `content.html` and
   `post.json`. Files already downloaded (by content hash) are skipped, and
   with all files of a post there also the texts its record says were saved
   (`PostRecord.texts`). Posts
   a list has only in part are read one by one (`readPosts`) and planned 25 at
   a time; `job.request` is what is left to read, so a pause or a restart goes
   on from there. A post that cannot be read becomes a failed item, which Retry
   reads; after five in a row the rest are not asked for. When none can be
   loaded, the job fails and keeps its request.
3. `pump()` starts pending items up to the concurrency setting, preview-only
   files first, since they are only there for a limited time. Items of a site
   that asked for a break wait, and others take their place. A post or file that
   another job is at waits as well (`isElsewhere`), and is then skipped if that
   job saved it (`isThereByNow`). Each file waits for a `SiteLimiter` slot, then
   goes to `browser.downloads`. Preview-only files first look up their
   temporary relay link on the post page. A stopped item gives up its slot at
   once, also while the browser waits for the server; the download is taken back
   when the browser names it, or by `endStrays` (at the start and once a minute)
   when the worker was stopped in between.
4. `downloads.onChanged` settles items (and `downloads.onErased`, when a
   download is removed from the browser's list). Network and server errors
   retry with jittered backoff and slow the whole site down; fatal errors fail
   at once. A web page sent in place of a file is deleted and counts as failed.
   Files that did not make it into a ZIP archive become items of their own, so
   they show up as failed and can be tried again; an archive with nothing in it
   fails as a whole.
5. When nothing is pending, the job is finished, recorded in IndexedDB
   history, and a notification is shown.

A file whose server answers `404` or `410` is remembered for 7 days
(`src/lib/gone.ts`, at most 2,000, by content hash, else by address, in
`local:gone`, not part of backups) and skipped by later downloads, or replaced
by its thumbnail. The browser does not report the status, so after a
`SERVER_BAD_CONTENT` or `SERVER_FAILED` interruption the file's first byte is
asked for once. Temporary relay links are never remembered. Retry and
downloading again on purpose (`askAgain`) ask anyway.

The queue is saved to `storage.local`, so after the browser stops the worker,
running browser downloads are re-attached and lost ones restarted. The queue is
loaded whatever else of the start fails, and settings that could not be read are
read again before the next request (`settingsReader`).

"Save file links" (`src/lib/filelinks.ts`) downloads nothing. The panel reads
posts in full where the list left files out (`incomplete`), through its own
client and limiter, and the background saves the text with the downloads API
(`links:save`). Preview-only files are left out.

## Pawchive specifics

- The JSON API answers only requests that send `Accept: text/css`.
- Every file entry names its media server (`server: https://n1.pawchive.pw`).
  The full URL is `server + /data + path + ?f=name`; the main domain does not
  serve `/data`.
- Storage paths carry a server prefix (`/264/bb/64bb...`), but thumbnails use
  the canonical `/64/bb/64bb...` on `img.pawchive.pw`.
- Files marked `preview_only` have no permanent URL. The post page links them
  to signed relay URLs (`t4.pawchive.pw/f/...?e=<expiry>&s=<sig>`), parsed
  without a DOM in `src/lib/pawchive/relay.ts` so it works in the worker.
- Listings page by 50 with `?o=`, and `?tag=` keeps only that tag's posts.
  The posts received are checked against their own `tags` too
  (`src/lib/pawchive/client.ts`), so a site ignoring `tag` cannot turn a tag
  download into a whole creator.
- A watch entry follows a whole creator or one tag (`service:creatorId?tag`,
  the desktop app's keys too). Checks and the look for late posts read the
  tag's pages. The profile's `updated` moves for any post, so that look may
  find nothing for a tag. Tags are compared without regard to case. The app is
  told of a tag only from 2.5.0 on (`appReadsTags`).
- A post may be imported long after its date and so land below newer ones.
  When the profile's `updated` moves, the watchlist reads a few further pages
  and takes what was `added` since (`lookForLatePosts`, `src/lib/watch.ts`).
  More than 25 of those at once are listed but not downloaded by themselves.
  The lists of Kemono and Coomer do not say when a post was added, so this
  finds nothing there.
- When nothing on the first page is known, the check reads on until a known post
  turns up, ten pages at most (`readOn`). Creators checked longest ago go first,
  and the worker is kept awake until all are done. New posts are queued first and
  then taken off the new ones.

## Presses in the panel

The panel lives in an open shadow root on the site's page, so the site's own
scripts can reach into it. `src/lib/shield.ts` takes real presses before the
page hears of them and sends a copy into the panel; `entrypoints/content` drops
every click, key, input and change there that is neither real nor one of those
copies (`byHand`). Components must therefore change their state directly, not
by sending events to themselves.

## Large temporary files

Pawchive keeps very large videos and archives for some weeks only. Such a file
has no `path`, is marked `deferred`, and only the full post has its
`temp_download_url` (video) or `temp_url`. `normalize.ts` reads them as the
desktop app does (`PostFile.path` is empty, `tempUrl` has the link), so both
number the files of a post alike. They count as preview-only, so they go first
in the queue. The engine uses the link of the post while it works, and reads the
post page after a failure. `/f/` and `/d/` links are accepted; `/v/` is only for
watching. `/d/` links start over every time: the extension never resumes a
download in the middle. They have no checksum, so the records of saved files
know them by `fileMark` (post, name and link). While the site gives no link,
a record of that post and name counts, whatever link it had. Without any link
and no record the item fails (not skipped), so that it is told of and retried.

## Watching in the desktop app

`src/lib/appwatch.ts` keeps what the paired app has not taken in
`local:appPending`: one entry for each creator or tag, the newest change wins,
5,000 entries and 90 days at most. It is flushed after each change, on the
minute's alarm and when a page asks for the app's state. A closed app stops the
run, and so does one that does not know this browser (`unknown-browser`). Each
change goes with the time it was made (`at`), so that the app keeps a choice
made there since. A new pairing keeps what was picked by hand and the stops of
what is not watched again; ending it here drops all. What the app is too old
for (`unwatch` without the feature, a tag before 2.5.0) stays and is shown in
Settings. `local:appOffer` remembers since when the
app was told of each change, for the one-time offer of creators watched before.
`local:appSwitch` is "Watch in the app too" as last acted on: it is compared at
the start and before each send, and a listener registered at once wakes the
worker for a change. Switched off, what waits is dropped, but what was picked
from a site's favorites (`byHand`) is still sent.

## Favorites of a site's account

`src/lib/pawchive/account.ts` and `entrypoints/content/views/SiteFavoritesView.svelte`.
On a press only, the content script asks
`<origin>/api/v1/account/favorites?type=artist` and `?type=post` from the page's
own origin, so the browser adds the sign-in and the extension never sees it.
Only ids, services, names and titles are read from the answer. This is the
interface of the software the sites run; it is not proven against the live sites.

## New versions

`src/lib/update.ts`. Only with the setting on (or on **Check now**) the
background asks GitHub's `releases/latest`, at most once a day (an hour after a
failure). GitHub allows any origin, so no permission is needed and none is
added: a new required permission would switch the extension off on update. The
popup asks once whether to turn it on, from its second opening
(`local:updateAsk`); any change of the switch answers the question.

## Politeness

`SiteLimiter` (`src/lib/net/limiter.ts`) is a port of KemonoDownloader's
`download_policy.py`: slots, first come, first served within a site (at most
five over all sites), a minimum gap between starts (one second), and per-site
cooldowns on `429` or `503` with
`Retry-After`, with exponential, jittered backoff otherwise. The API client
uses the same cooldowns.

## UI

- Design tokens live in `src/ui/styles/theme.css`; themes switch with
  `data-theme`, the accent with `--accent`, and `data-motion="reduced"` turns
  animations off.
- `src/ui/styles/sharp.css` is the design every look starts from: square
  edges, solid blocks instead of outlined boxes, large text and buttons. The
  frame (menu, title bars) uses `--frame`, title blocks `--hello`, and the
  main action `--act`.
- Icons are the project's own drawings on a 32 by 32 grid (`src/ui/icons.ts`):
  a tone `t`, strokes `s` and fills `f`. `src/ui/logo.ts` recolors the logo
  for the theme and look in use with a color matrix. The bundled font is
  JetBrains Mono, subset to Latin, Greek and Cyrillic by
  `scripts/subset-font.py`.
- The hand-drawn looks (`src/ui/looks/`, shared with the desktop app) set
  `data-look` next to `data-theme`: `sketch.ts` turns the same icon outlines
  into each look's marks, seeded by the icon's name so an icon is drawn the
  same way every time, and `looks.ts` draws the icons and the waving cat.
  `src/ui/styles/looks.css` holds each look's colors, paper and panels for
  the dashboard and popup (`#app`) and the panel on the sites (`#pdl-shell`
  in its shadow root). `info.ts` keeps the looks' names and accents apart, so
  the background can color the toolbar badge without loading the drawings.
  Standard (the default) is the plain theme and accent, and forced colors
  fall back to it.
- Tooltips (`data-tip`) are drawn by one floating `Tooltip` component per
  page, above every container and inside the window; on the site it listens
  in the extension's shadow root.
- Long lists use `VirtualList` so creators with thousands of posts stay smooth.

## Translations

`chrome.i18n` cannot switch language at runtime, so the UI uses its own
dictionaries (`src/lib/i18n`) with CLDR plural forms. `_locales` only holds the
extension name and descriptions for the stores. See
[TRANSLATING.md](TRANSLATING.md).

## Tests

- `tests/unit`: Vitest in jsdom with WXT's fake browser. The engine is tested
  through `tests/helpers/engine-harness.ts`, which fakes the downloads API.
  ZIP tests unzip what the builder writes.
- `tests/e2e`: Playwright loads the built Chrome extension against a mocked
  Pawchive served with `context.route`, and records downloads instead of
  writing files. `pnpm test:e2e:coverage` also measures which code runs.
  `scripts/coverage-files.mjs` says which files the unit tests cover and which
  the end-to-end tests do; both must reach 100%.
