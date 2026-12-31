# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.5.0] - 2026-12-31

### Added

- **Favorites from a site.** Signed in on Pawchive, Kemono or Coomer, open the
  panel there, press the star at the top and **Read my favorites**: your
  account's favorite creators and posts are listed, and the ones you pick go on
  the watchlist or favorites, of the extension or of the desktop app. You are
  told what the app does not accept. Your password and sign-in never leave
  the site.
- **Six more languages:** Filipino, Traditional Chinese, Italian, Indonesian,
  Vietnamese and Thai, with the desktop app's words. Fifteen in all.
- **New versions are said.** Off until you turn on **Look for new versions**
  (About or Settings, or say yes when the popup asks, once). Once a day the
  extension then asks GitHub for the newest version and says so in the popup and
  dashboard. **Check now** looks once. No new permission is needed.
- **Watch in the app too.** With the desktop app paired, creators you watched
  before are offered to it once. Say no and you can still add them later under
  Settings > Desktop app.

### Changed

- Watching and stopping now reach the paired desktop app from everywhere: the
  panel, popup, right-click menu, dashboard, imports and restored backups. Before,
  only Watch in the panel did. It no longer needs "Send downloads to the app",
  and has its own switch. While the app is closed, the changes wait, one for each
  creator, 90 days at most. Switched off, what waits is dropped, but favorites
  of a site that you picked for the app are still sent. A change that waited
  does not overrule what you chose in the app since (app 2.7.0 or later).
- With this browser removed in the app's settings, watching, stopping and site
  favorites say that the app no longer knows it, not that the app is closed.
  What you stopped watching is sent once you pair again.
- Stopping in the extension stops in the app too, with a version of the app that
  can (it says so itself). With an older one you are told, and it waits.

### Fixed

- Large videos and archives that Pawchive keeps for some weeks only were left
  out without a word. They are now listed and downloaded, first in line, from
  their temporary links. One that has no link fails and is tried again. With
  "Send downloads to the app" on and an app older than 2.7.0, the extension
  itself downloads what you pick in a post or a creator's list in the panel
  when it has such files, and "Download again" of files picked by hand.
  Everything else goes to that app, which leaves them out; you are told (the
  README lists which).
- The Firefox package no longer says it works on Firefox for Android, where it
  cannot save files.
- With "Send downloads to the app" on and an app older than 2.5.0, "Download
  again" of files picked by hand downloaded whole posts. The extension now
  downloads the picked files itself.

## [1.4.0] - 2026-12-26

### Added

- **Tag links.** A creator's address with `?tag=` means only the posts with
  that tag: they are what is listed, counted and downloaded, from the panel,
  the popup, the right-click menu and your favorites. The panel names the tag
  and offers all posts instead. A desktop app older than 2.5.0 is handed the
  tag's posts one by one, so it does not take everything.
- **Follow a tag.** Watching from a tag page or a tag link follows that tag
  only: new posts with it are found, listed as `Name #tag` and downloaded. In
  the panel, Watch follows what is shown, so with "Take all posts" pressed it
  is the whole creator. One creator can be followed whole and by tags side by
  side. With "Send downloads to the app" on, Watch in the panel lets the
  desktop app follow the tag too, from its version 2.5.0 on.
- **Save file links.** For another download manager: at a post (the picked
  files) and in a creator's list (the picked posts), a text file with the
  address of each file, one a line. Preview-only files have no lasting address,
  so they are left out and counted.
- **Files that are gone are not asked for again.** When a file's server says it
  does not have it, later downloads skip it for 7 days as "No longer on the
  site", and take its thumbnail where that is allowed in the settings. Retry,
  "Download again" from the history and unticking "Skip already downloaded" ask
  again.
- The video or page a post embeds is listed with its outside links and saved
  to `links.txt`, once. The desktop app gets it too, from its version 2.5.0 on.

### Changed

- The keyboard shortcuts are now `Alt+Shift+O` for the panel and `Alt+Shift+S`
  to download the open post. Chrome 160 keeps the old ones for itself, so they
  would do nothing there. In Firefox the second stays `Alt+Shift+A`, as the new
  one opens a menu there. Any others can be set in the browser's settings.
- Preview-only files, which are only there for a limited time, are downloaded
  before other files waiting in the queue. Downloads under way are left alone.

### Fixed

- Tags are read from a creator's post list, where Pawchive writes them as one
  piece of text, so `post.json` of posts downloaded from a list has them.
- **Send downloads to the app** counts everywhere: the popup, the right-click
  menu, favorites and new posts of the watchlist went to the browser before,
  whatever the setting said.
- Watching from the popup keeps the creator's name. On Kemono and Coomer it
  took the title of the page, and from a post the creator's number.
- All files of a post go into one folder, and its text, links and comments
  beside them. With a long title or a long name of the creator there was a
  second, shortened folder. Names that are short enough stay as they were.
- A folder template written with backslashes (`Pawchive\{creator}\{title}`)
  works for ZIPs and announcements, too. They ended up loose in the downloads
  folder.
- The watchlist shows names whole where there is room for them.
- In the right-click menu of a post's link, "Download all posts from this
  creator" and "Watch this creator" did nothing. They take the post's creator.
- After a failed check of a watched creator, an old post that moved up the page
  is not taken for a new one.
- A download cancelled while its posts were still being looked up fetches all of
  them when it is tried again.
- What went wrong is said in plain words everywhere, in your language. Some
  failures said nothing at all, and "Check all now" said "No new posts" when no
  creator could be checked.
- "Also forget which files I downloaded" no longer stays ticked after "Cancel", and the
  keyboard gets to it.
- The popup shows both queues, the browser's and the desktop app's, however
  long they are. Several downloads in the app pushed the browser's own out.
- **Phones and large text**: long names, titles and buttons stay on the screen
  in the history, the favorites, the panel and the popup, and dialogs scroll in
  a low window.
- "Clear history" could not be read in the light themes, nor in any with the
  pointer on it. Times like "now" go on, and the bar of something that takes
  its time moves.
- "Reload posts" says when it fails, and a creator without posts says so.
- For keyboards and screen readers: the boxes on the site's posts name their
  post and say whether it is picked, a button keeps the keyboard's place while
  it works, and themes and accents say which is chosen.
- The watchlist finds posts Pawchive adds late, under an older date than posts
  already there. When a creator with more than one page of posts changes, up to
  four further pages are read, at most once a day. With automatic downloads
  on, more than 25 posts found that way at once (a back catalogue imported in
  one go) are listed as new without being downloaded by themselves.
- On Kemono and Coomer, downloading a creator or selected posts saves the
  whole post: the text, its links, passwords and pictures. Their lists only
  have the first words, and that was all there was.
- A post that cannot be loaded is shown in its download as failed, with the
  reason, and Retry loads it. Before, it could be left out without a word, or
  saved with only the first words of its text.
- A thumbnail that stands in for a file no longer marks the file itself as
  downloaded.
- A post counts as downloaded only when all of its files were saved.
- Files of a ZIP you deleted are downloaded again, and saving a file into a
  ZIP no longer forgets where it was saved by itself.
- A ZIP is no longer saved with only the post's text in it when the server or
  the connection was down. It fails, and Retry fills it. The text is still
  saved when the files themselves are gone from the site.
- "Download again" in the history takes the files you picked, with the choices
  made for that download, not everything in the posts.
- A preview-only file never gets another file of the same name, and one too
  large for a ZIP can still be fetched after its link has expired.
- A download whose files were all cancelled is shown as cancelled, not as
  done. In Firefox, cancelling "Save as" no longer opens it again and again.
- A download queued just before the browser closed is no longer lost.
- A right-click menu entry, shortcut or notification that woke the extension
  waits until it has loaded, so the download is kept and uses your settings.
- The watchlist is checked as often as you set it, not again each time the
  extension wakes up.
- Deleting a post no longer makes an old post of a watched creator show as new.
- Very long or unusual post texts no longer freeze the extension.
- Sending many selected posts to the desktop app no longer fails.
- A post saved as a web page (`content.html`) cannot run anything when opened,
  nor sign in to somebody's network folder on Windows.
- Looking up a creator on Kemono or Coomer says how far it is ("Reading post 12
  of 300"), and goes on where it was after a break or a restart. When the site
  is down it says so soon, instead of asking for every post.
- "Download again" in the history follows "Send downloads to the app", too.
- The site's own scripts can no longer press buttons in the panel.
- Titles that begin like a formula stay text in the table of the history.
- "Removed from favorites" has an "Undo", which brings the note back, too.
- A queue that cannot be read when the browser starts is read again, not
  replaced by an empty one. The same when it was the settings or the log that
  could not be read. When the queue cannot be saved, because the disk is full,
  you are told.
- The automatic check of the watchlist goes through all of it, also when a site
  asks for a break or does not answer. The browser could stop it half way, and
  the creators behind were never checked. Those checked longest ago go first.
- On Kemono and Coomer, more than 50 new posts of a creator since the last check
  are all found (up to 500), not only the first 50.
- New posts you download from the watchlist stay new until they are in the
  queue. Closing the browser in between lost them.
- Finished downloads that you, or another extension, take off the browser's
  list right away count as saved, not as cancelled.
- The text and links of a post are saved when they are still missing, also
  where all its files are there: because they failed, or you turned them on
  later.
- A post queued by itself and with its creator is saved once, not twice.
- When the desktop app does not say whether it took a download, you are told to
  look there, and the browser does not download it as well. The app has more
  time to answer, too.
- Another program that answers in place of the desktop app, and never ends its
  answer, no longer holds up every download.
- One site asking for a break no longer holds up the files of the others.
- A creator that could not be looked up is tried again by itself later, as
  failed files are.
- A ZIP is split at your size limit also when the server does not say how large
  the files are.
- Setting the clock back no longer keeps files waiting.
- Cancel and Pause make room for the next download at once. While a file server
  did not answer, a cancelled file kept its place for minutes.
- With the desktop app only closed, Settings keeps "Send downloads to the app"
  and "Unpair", and no longer asks for a new code.
- Titles and names that are cut off are shown in full when you point at them.
- The popular posts are a list to pick from like any other, the panel names the
  site you are on, and a single favorite is a "Post".
- Outside links are read as the desktop app reads them: with an apostrophe or
  brackets in the address, without a word that follows the link, and a Google
  document once, however it is linked. Addresses in your home network are left
  out.
- Favorites and watched creators are kept however many there are. Those over
  20,000 and 5,000 were dropped.
- When the browser closes the extension's database by itself, the history and
  the marks of downloaded posts work again without a restart.
- A post of which only some files or thumbnails were saved no longer counts as
  downloaded, and pictures missing from a post are found when it is downloaded
  again.
- The watchlist no longer misses a post that came while the site could not be
  reached.
- A damaged backup file no longer stops the import with an error.
- The log shows its times the way your language writes them.
- With the desktop app 2.5.0 or later, the pairing is only sent to the app it
  belongs to, and another program on this computer cannot end it. When a second
  program answers as the app, no pairing code is sent, and it says so. A browser
  removed in the app can be paired again at once.
- Restoring a backup or a settings file keeps the settings it does not name, and
  a backup with impossible dates no longer breaks the history.

## [1.3.0] - 2026-12-24

### Added

- Five more themes, the same as in the desktop app: Ocean, Cherry, Pitch
  black, Paper and Mint.

### Changed

- **A new design**, the same as the desktop app's: square edges, strong
  colors, larger buttons and text that is easier to read, without boxes
  inside boxes. The dashboard, the popup, the panel, the paw button and the
  marks on post cards were all made again, with nothing taken away.
- **New icons**, drawn for the project in two tones, larger and easier to
  tell apart. The logo takes the colors of the theme and the look.
- All themes and the six hand-drawn looks were done again for the new design.
  Your theme, accent and look stay as they are.
- The panel fills the height of the window, with its download button always
  in view at the bottom.
- Settings lists its parts beside the page and marks the one you are reading.
- Dropdowns and tooltips are drawn by the extension, in the colors in use.
- In a low window and on phones, the panel's choices and its activity fold
  into one line each, so the files have the room.

### Fixed

- The first press on the paw button, or in the panel, could be taken by an ad
  of the site: a tab opened and the panel did not. Presses on the extension
  no longer reach the page.
- Escape closes the panel on Pawchive pages, or leaves the selection, also
  after a click inside the panel.
- What you picked in the panel, its filters and the loaded posts are still
  there when the panel is closed and opened again. Escape empties a search
  field first and closes the panel after that.
- Bars that are wider than the window, such as the parts of Settings, move
  with the mouse wheel and have arrows at their ends, and every page of the
  dashboard opens at its top.
- In a low window the wheel reaches the posts of a creator.
- The popup lists what is being downloaded before what waits, and offers to
  load a page again that was open before the extension was updated.
- Removing a creator from the watchlist asks first.
- High contrast shows the focus and the state of a switch.
- **Pause and Cancel always stop a job**, also while it is still looking up
  its posts, at the moment the browser starts a file, and between the parts
  of a split archive. Before, such a download could go on.
- Cancelling a job and trying it again right away could leave out the file that
  was just being fetched, and resuming a job with nothing left to do never ended
  it.
- A job cancelled before any post was found can be tried again too.
- **Skip files I already have** no longer counts a file as saved because its
  archive was, when it was too large for the archive or failed under a name used
  twice.
- The shortcuts in Settings show a change made in the browser's own page
  without loading the dashboard again.
- The download shortcut also works while the panel is closed, or while the
  post is still loading.
- Downloading a file from the page, or following a link to a place within it,
  no longer resets the panel or what was picked in it.
- A post with a file name cut off inside a character loads again.
- The panel shows the right page also when the site changes it while the
  extension is still starting.
- The history always shows a download that just finished, also when it was
  cleared from the list right away.
- The log page no longer misses a line written while it loads.
- In a narrow window, the watchlist and the settings are no longer wider than
  the window.
- The list of downloads in the popup no longer moves sideways, and a name that
  is cut off shows whole on hover.
- A ZIP archive with files missing is no longer called complete: the missing
  files are listed with the reason, tried again later, and can be retried. If
  no file could be had, the download counts as failed and the post is not marked
  as saved. Where a thumbnail exists, it is saved beside the archive.
- A web page the server sends in place of a file is no longer saved as that
  file; it counts as a failed file and is tried again.
- When a file and its thumbnail both fail, trying again asks for the full file
  instead of only the thumbnail.
- A file that finished while the browser had put the extension to sleep is
  remembered as downloaded, too.
- With "Replace it", two files of the same name in one download are numbered
  instead of one replacing the other.
- The keyboard stays inside an open question, and goes back to the button it
  came from when a question or the panel closes.
- An empty file chosen under Import settings says that it holds no settings, and
  a post without comments no longer shows a code name in the list of files.
- The filter of the history keeps its text size in languages with longer words.

## [1.2.0] - 2026-12-06

Six hand-drawn looks, the same as in desktop app 2.3.0, and a long list of
fixes that make the extension much harder to trip up: by the site, by quick
or repeated clicks, and on narrow screens.

### Added

- **Hand-drawn looks**, the same ones as the desktop app, in Settings >
  Appearance > Look: Night ink, Sketchbook, Riso print, Blueprint, Neon and
  Sticker pack. Each one redraws every icon in its own style (wobbly ink,
  pencil with hatching, two offset print inks, drafting lines, glowing
  tubes, die-cut stickers), brings its own colors, paper or wall, panels,
  buttons and highlights, and puts a waving cat on empty pages. The look
  covers the dashboard, the popup, the panel and floating button on
  Pawchive pages, the selection marks on post cards and the toolbar badge.
  The icons are drawn from the ones the extension already has, so the
  looks add little to its size. Standard stays the default and keeps the
  theme and accent color chosen. With high contrast (forced colors) on, the
  extension uses Standard until it is off.

### Fixed

- **Settings changed in quick succession are all kept**: two changes made
  at the same moment on a page could undo each other, because both started
  from the settings as they were. Saves now run one after the other.
- **A setting changed while the browser starts the extension applies at
  once**: the extension began following setting changes only after part of
  its startup, so a change made in that moment (the number of retries, the
  request pacing, the watchlist schedule) was ignored until the next one.
- **Posts without a title can be found in the creator post list** by
  typing "Untitled", the name they are listed under.
- **Pasting a link that is already a favorite says so** instead of
  reporting that no links were found.
- **The panel on Pawchive pages uses the chosen accent and theme for its
  shades**: selected files, hover and keyboard focus there were tinted from
  the default purple and the dark theme, so with the light theme hovering
  barely showed and another accent color still left purple tints.
- **"Seen" and "Saved" badges on post lists stay still** ([#16]): adding a
  badge made the extension look at the page again, which redrew every badge,
  so on Kemono and Coomer lists they flashed nonstop and could pile up as
  "SeenSeenSeen". Badges are now changed only where they differ, one per
  card, and the extension no longer reacts to its own changes to the page.
- **Card styles survive an extension update or reload**: the copy of the
  extension being replaced took the card styles and selection boxes with it,
  leaving plain white buttons until the page was reloaded. Each copy now only
  removes what it added itself, and the styles and badges are put back when
  something else takes them away.
- **Every file name the browser takes**: Chrome refuses a name with `~`,
  some invisible characters, or names Windows keeps for itself (`CLOCK$`,
  `desktop.ini`, `.lnk` or `.url` endings). One `~` in a post title failed
  every file of the post. Such characters are replaced (`~` becomes `～`),
  names stay under the browser's length in bytes, and no name is cut in the
  middle of a character or left ending in a dot.
- **The Downloads page no longer breaks** when two files of the same name
  download at once, and a job asked for the same post twice saves it once.
  Lists of tags, linked accounts and new posts of watched creators no longer
  break when the site lists an entry twice.
- **Watched creators keep every change**: checking creators, adding one and
  marking posts seen at the same time could undo one another. Changes to the
  watchlist, favorites and read posts now happen one after the other.
- **A damaged or hand-edited backup restores what it can**: entries of the
  wrong shape are repaired or left out instead of breaking pages, and lists
  already saved are repaired the same way at start.
- **Opening a file to import is safe**: files over 8 MB (48 MB for a
  backup) and files that are not text are refused with a message, and
  UTF-16 files are read.
- **Offline, the panel says so within seconds**: "Could not reach the
  server. Check the internet connection." instead of waiting through every
  retry and showing the browser's own error.
- **Importing a watchlist adds only creators that exist**, and only web
  addresses are read as site pages.
- **No more "1 posts"**: counts are written as "Posts: 1" in every language
  where the word changes with the number.
- **On a phone** (Firefox for Android) or in a narrow window: the options
  page no longer scrolls sideways. Its pages are a strip of tabs that keeps
  the open one in view. Settings put each control under its text when both
  do not fit, and watched creators, favorites, log filters and About fit
  the width.
- **History rows show their time and size again** when a creator's name is
  very long: the name shortens instead of pushing the rest of the row out
  of view, at any window width. On the site's pages the panel keeps the download
  button and the file or ZIP choice inside its edge, and a creator's name
  keeps its room, with the buttons below it. The popup fills the screen on
  Android, with a tab bar at the bottom, instead of keeping its desktop
  width.
- **A download is queued once, however many times it is clicked**: clicks
  that landed before the button showed it was busy each added a job, and so
  did clicking again while the first was still in the queue. The same
  download is now added once and the others say "This download is already
  in the queue.", from the panel, the popup, Favorites and History alike,
  and also after the browser restarts the extension.
- **A site that answers with junk no longer breaks the panel**: an empty,
  cut-off, `null` or wrongly shaped answer (a title that is not text, files
  without a path) shows "The site sent an answer that could not be read"
  or loads what can be read, instead of an error or a page that never
  loads. One broken post in a creator's list no longer ends the list early.
- **A site that never answers gives up** after 30 seconds on the panel (two
  minutes for downloads) with "The server took too long to answer" and a
  Retry button, instead of loading forever. Errors say what happened, as in
  the desktop app: not on the server (404), not allowed (401/403), asked to
  slow down (429) or a server problem (5xx).
- **Watched creators**: "Download new" queued twice when clicked twice or
  from two tabs, automatic downloads could queue a post again when the
  check ran at the same time, and a creator added during a check was not
  checked.

## [1.1.2] - 2026-12-01

Mega links whose key is written after them work, alongside desktop app
2.1.2, which fixes Mega downloads that came out as unusable files.

### Changed

- Updated components: Svelte 5.59.2, and the test and lint tools.

### Fixed

- **Mega links with the key written after them work**: posts often give a
  Mega link and its key apart (`mega.nz/file/ID #KEY`, or "Key: KEY" next
  to it). The key is now joined to the link, so the Links tab, `links.txt`
  and the desktop app get a link that opens, and the copy without its key is
  left out.

## [1.1.1] - 2026-11-25

Reliability fixes from a full audit: a failed first watchlist check no longer
floods you with "new" posts, posts that could not be loaded are retried
instead of lost, a wrong file picked as settings no longer resets them, and
a pairing removed in the desktop app is noticed.

### Fixed

- **A failed first watchlist check no longer floods you with "new" posts**:
  when the first check of a creator failed (offline, the site down), the next
  good one reported their whole first page as new, and with automatic
  download on, downloaded it all. It now takes the starting point instead.
- **Posts that could not be loaded are not lost**: when none of the posts of
  a download could be loaded (offline, the site down), it finished as
  "nothing found" and Retry could do nothing; new posts of a watched creator
  were lost that way. It now fails, and Retry looks them up again.
- **Importing a file that is not settings no longer resets everything**: a
  backup or favorites file picked by mistake reset every setting to its
  default. It is now refused, and a settings file from an older version keeps
  the settings it does not name.
- **A download removed from the browser's list no longer blocks the queue**:
  its file stayed "downloading" for good and held one of the download slots.
- **Removed in the desktop app, paired here no more**: when the app no longer
  knows this browser, the extension says so ("Pair again in Settings")
  instead of claiming the app is not running, and forgets the old pairing.
- **A post with nothing to save says so**: no file picked and "Save post
  text" unticked no longer queues an empty download.
- **Creator pictures that cannot load show initials** on a color made from
  the name, and a missing banner no longer shows a broken-image symbol.
- **Search fields show focus around the whole field**, clear button
  included, not around the text only.
- **The same message shows once** instead of stacking copies.
- Messages to the background are matched to its own handlers only.

## [1.1.0] - 2026-11-24

Files deleted from disk are downloaded again, tooltips float above the panel
instead of being cut off, icons sit evenly in their badges, and the desktop
app can show which browser is connected.

### Changed

- **Icons sit in the middle of their badges**: the icons were drawn as Nerd
  Font text, whose glyphs are wider than their monospace cell, placed
  differently each and snapped to pixel rows, so icons in round and square
  badges looked unevenly placed. They are now drawn as SVG from the same
  font's outlines, each centered on its own shape, with the same look and
  size, in the popup, the settings and the panel on the site
  (`scripts/icon-paths.py`).
- **Tooltips float above everything**: they are drawn once per page, above
  every container, wrap long text and stay inside the window, like the
  desktop app's. Before, they were part of each button and were cut off by
  the panel and by scrolling lists, and long ones ran off the edge. On the
  site they live in the extension's own layer, so the page cannot hide them.
- **The desktop app shows which browser is connected**: while paired, the
  extension checks in with the app once a minute (a local request on this
  computer), so the app's Settings > Browser extension can show "Connected to
  Microsoft Edge". Pairing names Brave, Opera and Vivaldi correctly instead of
  calling them Chrome, and unpairing here removes the browser in the app too.

### Fixed

- **Deleted files were never downloaded again**: once a file was downloaded
  it was skipped forever, even after it was deleted from the folder, until
  the history was cleared. The extension now asks the browser whether each
  file is still on disk (the browser's download list re-checks its files) and
  downloads the missing ones again. Files whose download was cleared from the
  browser's list cannot be checked and still count as there; files downloaded
  before this version are treated the same way.

### Security

- **Safer post text**: HTML entities in post text and file names are decoded
  in one pass, so text that shows `&amp;lt;` is no longer turned into `<`, and
  tags are removed until none is left, so pieces like `<<b>script>` cannot form
  a new one (three code scanning alerts). An entity with an impossible number
  (such as `&#99999999;`) or a file link with broken percent-encoding no
  longer stops a post's preview-only files from being found.

## [1.0.0] - 2026-11-20

First release of the rebuilt extension, the browser companion to the
[Pawchive Downloader](https://github.com/VoxDroid/PawchiveDownloader) desktop
app. Nothing is shared with the earlier single-file version; settings and
history start fresh.

### Added

- Pawchive, Kemono and Coomer, with their old `kemono.su`, `coomer.su` and
  `.party` links. Services carry their site as in the desktop app
  (`patreon@kemono`), and a `{site}` name token puts each site in its own
  folder (the default folder template).
- Hand downloads to the desktop app: pair with the six-digit code it shows,
  then downloads, the watchlist and the app's queue (pause, resume, retry) go
  through it while it runs; with the app closed the extension downloads
  itself.
- `links.txt` with a post's outside links (Mega, Google Drive, Dropbox and
  more) and archive passwords, a Links tab listing them, `comments.txt` with
  replies, and the creator's announcements once per download.
- A check of Kemono and Coomer media servers before a download, with the
  choice to cancel, save thumbnails instead, or queue the full files; files
  that keep failing on the server's side are saved as thumbnails.
- Failed files go back in the queue by themselves after a chosen time, up to
  three times.
- Favorites with notes, import and export in the desktop app's format; read
  markers (Seen badges) on posts opened before; linked accounts on creator
  panels; one-file backup and restore of settings, watchlist, favorites,
  history and read markers.
- Blur previews and private notifications.
- Download panel on every Pawchive post, creator and list page, opened from a
  floating button, the toolbar popup, the context menu or `Alt+Shift+D`.
- File picking with thumbnails, category filters, select all, invert and
  Shift-click ranges.
- Whole-creator downloads with a searchable, virtualized post list filtered by
  title, date range, files and download state.
- Selection boxes on the site's own post cards, with Shift-click ranges, and
  "Saved" badges on posts already downloaded.
- Separate files or ZIP archives. Archives are streamed in the browser, split
  into numbered parts below the ZIP limit, and keep videos and very large
  files beside them.
- Full files for preview-only posts through the temporary links on the post
  page.
- Post text as `content.txt` and/or `content.html`, and `post.json` metadata.
- Duplicate skipping by content hash across posts and creators.
- Folder, file and ZIP name templates with tokens, presets and a live example.
- Download queue with pause, resume, cancel, retry, live speed and time left;
  jobs survive browser restarts.
- History with search, filters, show in folder, download again and CSV or
  JSON export.
- Watchlist that checks creators on a schedule, notifies about new posts and
  can download them automatically.
- Logs page with level filters, search, copy and save.
- Dashboard, toolbar popup, six themes plus Match system, accent colors and
  reduced motion support, all in JetBrains Mono Nerd Font.
- Nine languages: English, Japanese, Korean, Simplified Chinese, Spanish,
  Brazilian Portuguese, Russian, German and French.
- Chrome, Edge and Firefox builds from one code base (Manifest V3).
- A hand-drawn cartoon paw icon, inked procedurally in Blender
  (`scripts/draw-icon.py`), with a bolder drawing for toolbar sizes.
- Request pacing that follows Pawchive's rules: at most five downloads at
  once, one new request per second, and shared cooldowns on rate limits.

[Unreleased]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.4.0...HEAD
[1.4.0]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.1.2...v1.2.0
[1.1.2]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/releases/tag/v1.0.0
[#16]: https://github.com/VoxDroid/PawchiveDownloader-BrowserExtension/issues/16
