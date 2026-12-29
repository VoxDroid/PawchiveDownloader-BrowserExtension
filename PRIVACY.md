# Privacy Policy

Last updated: December 30, 2026

Pawchive Downloader does not collect, sell or share any personal data. It has
no accounts, analytics, tracking or advertising.

## What the extension stores, and where

| Data                                        | Where it lives                                                                                | Why                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Settings                                    | Your browser's extension storage, synced through your browser account if you use browser sync | To remember your preferences                                      |
| Download queue                              | Extension storage on this device                                                              | To resume downloads after a restart                               |
| History and downloaded-file fingerprints    | IndexedDB on this device                                                                      | To show history, skip files you already have and mark saved posts |
| Files that are gone from a site             | Extension storage on this device (for 7 days)                                                 | To not ask for them again and again                               |
| Watchlist and favorites                     | Extension storage on this device                                                              | To check creators you follow and keep your bookmarks              |
| Posts you opened (read markers)             | Extension storage on this device (the last 20,000)                                            | To mark posts you saw before                                      |
| Desktop app pairing                         | Extension storage on this device (a random token)                                             | To send downloads to Pawchive Downloader on this computer         |
| Watch changes the desktop app has not taken | Extension storage on this device (5,000 at most, 90 days at most)                             | To send them when the app runs                                    |
| The newest version number, when looked up   | Extension storage on this device                                                              | To say that there is one                                          |
| Whether you were asked about new versions   | Extension storage on this device                                                              | To ask only once                                                  |
| Logs                                        | Extension storage on this device (last 500 lines)                                             | To help you troubleshoot                                          |

You can clear history and file fingerprints from the History page, remove
watched creators and favorites on their pages, unpair the desktop app and turn
read markers off in Settings, clear logs on the Logs page, and reset settings
from Settings. A backup file holds your settings, watchlist, favorites, history
and read markers and is saved only where you choose. Removing the extension
deletes all of it.

## Network access

The extension contacts only:

- `pawchive.pw`, `kemono.cr` and `coomer.st` (and their old `kemono.su`,
  `kemono.party`, `coomer.su` and `coomer.party` addresses) with their media
  and thumbnail servers, to show and download the posts you choose and to
  check creators on your watchlist. Requests use your browser's normal
  session, exactly like visiting the sites.
- `127.0.0.1` (this computer only). The popup and Settings ask there whether the
  Pawchive Downloader desktop app is running. It is handed downloads, creators
  to watch or stop watching (with the time you chose that), and favorites you
  pick for it, only after you pair it. Nothing leaves your computer this way.
- `api.github.com`, only if you turn on **Look for new versions** or press
  **Check now**: a request for the newest published version. With the switch on
  it asks right away, then about once a day (an hour after one that failed). It
  is off until you turn it on. Each request shows GitHub your internet address,
  your browser and system, and that this extension asks: the browser adds the
  extension's own address, which in Firefox holds a random ID of your
  installation, so GitHub can tell it from other installations. No cookies,
  referrer or language settings are sent.

## The favorites of your account on a site

Only when you press **Read my favorites** in the panel, the extension asks the
site you are on for the favorites of the account you are signed in to. The
request is made from that page, so your browser adds your sign-in itself. The
extension does not read, store, log or send your password, cookies or session.
From the answer it takes only names and the addresses of creators and posts,
and keeps only the ones you then add to a list.

Outside links in posts (Mega, Google Drive and the like) are only listed and
saved to `links.txt`; the extension does not open them unless you click them.

## Permissions

- `downloads`: save files to your downloads folder.
- `storage`, `unlimitedStorage`: keep settings, queue, history, watchlist and favorites.
- `contextMenus`: right-click actions on post and creator links.
- `notifications`: tell you when downloads finish or new posts appear.
- `alarms`: check the watchlist and retry failed files on a schedule.
- `offscreen` (Chrome and Edge only): build ZIP archives.
- Access to Pawchive, Kemono and Coomer: read posts and download their files.
- Access to `127.0.0.1` (optional, asked for when you pair the desktop app).

## Contact

Questions: [izeno.contact@gmail.com](mailto:izeno.contact@gmail.com).
