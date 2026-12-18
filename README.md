# burrow

A lightweight, self-hosted notes app. Notes are plain markdown files in a folder you own. Edit them in a block editor, share any page or folder with the people you choose, and give them accounts of their own.

- **Small:** one ~4 MB binary with the web app built in; the Docker image is ~4.5 MB. It uses about 3 MB of memory at rest, and under 10 MB with a vault of a hundred-odd notes searched and exported. No database, no runtime, no external requests.
- **Your files stay files:** every page is a `.md` file and every folder is a directory. Back them up, sync them, put them in git or edit them in any other editor.
- **Sharing:** share pages, folders and files with an account by its username, give each person their own link and add items to it, or make a one-off link. Each item is set to *view* or *edit*; links can expire and have a password, and you can revoke anything at any time.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img alt="burrow: the sidebar with folders and pages, and a page with a database table and a card gallery" src="docs/screenshot-light.png">
</picture>

## Features

- **Editor:** blocks with a `/` menu and markdown shortcuts: headings 1–6, bullet and numbered lists, checkboxes, toggles, quotes, callouts (`> [!NOTE]`, foldable `> [!tip]+ Title`), code blocks with highlighting, dividers, tables, [mermaid](https://mermaid.js.org) diagrams and LaTeX math (`$…$`, `$$…$$`, rendered with [KaTeX](https://katex.org)).
- **Selection and undo:** select across blocks, copy as markdown, and undo/redo every change.
- **Block handle:** hover a block for ⋮⋮ at its left: drag it to move the block with what's nested under it, or click it to turn it into another kind of block, duplicate it or delete it.
- **Links:** inline **bold**, *italic*, ~~strike~~, `code`, links, text colours and highlights (from the bar over selected text, or ⌘⇧H; written `==text==` and `<span style="color: …">` as Obsidian reads them). Link to pages with `[[` or ⌘K; renaming or moving a page rewrites every link to it.
- **Search:** ⌘P jumps to any page, file or folder by name; ⌘⇧F searches every note, with highlighted matches and filters (see **Search**).
- **Tables:** fit, full width or extra wide; rows, columns, number formats and width from a menu above the table or a right-click; hover a table for **+** below and to its right to add a row or column at the end, or a small **+** on the edge between two rows or columns to insert one there; cells starting with `=` are spreadsheet formulas (see **Tables**). Start a cell with `[ ]` or `[x]` (or type `[]` and a space) for a checkbox you can click; a cell that is only a checkbox counts as TRUE or FALSE in formulas.
- **Images and files:** paste or drop files (or type `/file` to pick them) to upload them. `![[image.png]]` shows the image, PDFs get a preview, and every attachment opens in a viewer.
- **Pages inside pages:** a folder holding a page or base of its own name (`Ideas/Ideas.md`, `Projects/Projects.base`) shows as one item, like a Notion page or database: it opens on click and folds open to show what's inside. `/page` (or **New page inside**) adds a page inside the open one, and **New database** (or `/database`, right inside a page) makes a table of the pages you add to it. Renaming one renames its folder too. The path at the top of the window links to the parent pages.
- **Synced blocks:** the same block on several pages, edited on any of them. **Copy as synced block** in a block's ⋮⋮ menu copies it (a paragraph, list item with what's nested under it, to-do, table, quote, callout, code or math block, or a heading with its section); pasted on another page, it shows there in place and editable, and every edit goes to the original. It's Obsidian's syntax: the original gets an id at the end of its line (`^contact`, shown as a small ↻), or on the line after a table and the other blocks; a heading needs none. A copy is `![[Page#^contact]]` or `![[Page#Heading]]` on a line of its own. Rename a synced heading and its copies and links follow. Hover a copy for **Open**, **Copy** and **Unsync** (this copy becomes ordinary blocks again). A whole page embedded on a line of its own, `![[Page]]`, shows the same way.
- **Database properties:** renaming a property, from a column's menu or inside one of its pages, renames it in every row and template and wherever the base uses it (columns, sorting, grouping, filters, formulas). Changing its type converts every row's value; values that don't convert are kept. Deleting it (its ✕ in a page, or **Delete property** in the column's menu) asks first, then removes it from every row and template and from the table. Each changed page gets a history entry.
- **Property order:** drag a property by the handle at its left (or focus the handle and use ↑/↓, or **Move up**/**Move down** in its type menu). In a database every row and template takes the new order; the table's columns keep their own order in each view.
- **Templates:** a database's **New ▾** lists the pages in its `Templates` folder; a new row starts as a copy of one, with `{{title}}`, `{{date}}` and `{{time}}` filled in.
- **Journals:** **Journal** in the sidebar’s New menu (or a folder’s ⋯) makes a journal anywhere: a database whose pages are days (`Diary/2026-12-08.md`, shown as "8 Dec 2026", day first, everywhere a page's title appears), newest first. Its **New** makes a page named for today from the journal's template (rename it for another day), and a day's page steps to the days before and after it. In the sidebar the newest month's days come first, and older months and years fold away (the files stay in the one folder); the journal's table groups by month the same way, newest month open. A grouped database's headings fold in any database. A journal is a base with `journal: true`.
- **Properties and bases:** front matter shows as an editable properties panel (text, select, multi-select, list, checkbox, date, links and web addresses); `.base` files render as table, card and list views of your notes, editable in place, with resizable columns. A page in a database uses the database's select columns; any other page keeps a select's options beside it in its front matter (`status.options`). Click a property's icon to change its type; in a database that changes the column too.
- **Pages with the same name:** two rows (or any two pages in a folder) can have the same name. When a name is taken in the folder, the page's file gets a short id (`Kickoff 3c1d.md`) and the name goes in its `aliases`, so Burrow shows "Kickoff" everywhere and Obsidian finds it as `[[Kickoff]]` too (Obsidian's own file list shows the id). Renamed to a free name, it gets a plain file name again.
- **Formulas and totals in databases:** **Insert column → Formula** takes a formula typed the spreadsheet way, naming columns as they're shown: `=Price * Qty`, `=DAYS(Due, TODAY())` (days between two dates), `=IF(Done, "✓", "")`, `=ROUND(Hours / 8, 1)`, with SUM, AVERAGE, MIN, MAX, COUNT, ROUND, ROUNDUP, ROUNDDOWN, INT, ABS, IF, AND, OR, NOT, TODAY, NOW, DAYS, DATEDIF, YEAR, MONTH, DAY, LEN, UPPER, LOWER, TRIM and CONCAT. In a folder's own database (`Projects/Projects.base`), a new column is put in every page of it, and in its templates and new pages, empty until filled in. A formula column there, new or made from an existing column (**Formula** in its **Property type** list), is a property too: Burrow works out each page's value and saves it in the page (`days: 14`), so the page, Obsidian and anything else reading the file see it, and updates it when the page's other properties change (in the table or on the page) and when the table is opened (for `TODAY()`). Its values are read-only, marked ƒ on the page; the formula is kept in the `.base` file (`computed` beside the property). Picking another type makes it a plain property again, with its last values. It shows the first row's result as you type and says what's wrong when something is. It's saved as the Obsidian formula it means, so Obsidian computes the same; a formula typed without `=` is an Obsidian formula, kept as written. The row under a table holds a total per column (Sum, Average, Median, Min, Max, Range, Earliest, Latest, Checked, Filled, Empty, Unique), saved in the view's `summaries` as Obsidian does.
- **Relations and rollups:** a **Relation** column links each row to pages of another database (pick the database when you add it; click a cell to tick pages). It's stored as a plain list of `[[links]]` in the page's front matter. A **Rollup** column (from **Insert column**) works over a relation: **SUM**, **AVERAGE**, **MIN**, **MAX**, **COUNT** pages, **COUNTA** values, **COUNTUNIQUE**, checked count or percentage, or just show the values. It's saved as an ordinary formula in the `.base` file (`list(tasks).map(value.asFile().properties.hours)…`), so Obsidian computes the same numbers; **Edit rollup** in its column menu changes it.
- **Comments:** select text and click **Comment** above it (or press ⌘⇧M / Ctrl+Shift+M) to start a thread; the speech-bubble button at the top opens the comments panel. Replies, **Resolve**/**Reopen**, and editing or deleting your own messages (the owner can delete any). Anyone who can see a page can comment on it: you, users, and people you shared with by name; plain links can't. Comments are kept beside the page in `.burrow/history/`, never in its markdown, so Obsidian doesn't see them; they move, go to the Trash and come back with the page. A thread whose text was deleted is listed under *On text that's no longer on the page*. On a phone, select text and tap **Comment** in the keyboard bar (or at the bottom of the screen on a page you can only view).
- **Mentions and reminders:** type **@** in a page to mention a person (`@sam`; `@owner` is always the owner), a date or a reminder, or to link a page. What you type after it filters the list and is read as a date too: *tomorrow 3pm*, *fri*, *next week*, *dec 10*. A date is written `📅 2026-12-10` and a reminder `⏰ 2026-12-10 15:00`, as the Obsidian Tasks plugin writes them, so the file stays plain markdown; click one to change it. The person you mention gets it in their **Inbox** (in the sidebar) if they can see the page; if they can't, Burrow offers to share it with them. Mentions in comments count too. A reminder goes to whoever set it (and anyone mentioned on its line), at its time in their time zone; reminders written in Obsidian go to the owner of the folder they're in. **Notifications on this device** in the inbox sends them to your phone or computer as well, even while Burrow is closed (Web Push; it needs Burrow on https, and on an iPhone, Burrow added to the Home Screen).
- **Claude:** let Claude Code or Claude Desktop read and write your notes, from any device that can reach your server (see [Connect Claude](#connect-claude)).
- **Dashboards:** live blocks computed from the page's own tables (see **Dashboards**).
- **Version history:** every page keeps earlier versions; compare any of them with the current text and restore it (see **Version history**).
- **Trash:** deleted pages, folders and files go to the Trash. Preview, restore (with their history) or delete them for good.
- **Sidebar:** folder tree with drag & drop, rename, new page/folder and upload. What you share is marked, with who has access in its tooltip.
- **Locked folders:** put a password on a folder from its ⋯ menu. Until it's unlocked in this browser, the folder shows without its pages, and nothing inside is served, searched or listed in tables, for anyone, you included (people you share it with need the password too). It locks again after 15 minutes without use, or with **Lock now**. Files on disk stay plain markdown, so Obsidian and Syncthing are unaffected.
- **Favorites:** pin pages, folders and databases to the top of the sidebar (**Add to Favorites** in their ⋯ menus). Each account has its own, kept on the server. **Duplicate** copies a page beside it.
- **Saving:** autosave. If someone else changed the page since you opened it, you're asked instead of silently overwriting their work.
- **Print and export:** print a page, or export it as Markdown, a self-contained HTML file or a PDF; download a folder as a .zip.
- **Accounts:** people you share with can have a username and password, with a private space of their own next to what you share with them. They can share their own pages with each other, and with you, by username.
- **Look and app:** light and dark themes, a phone layout with a keyboard toolbar, and an installable app that works offline (see **Install as an app**).

### Editor shortcuts

Type `/` to pick a block type from a menu, or type these at the start of a line:

| Type | Get |
|---|---|
| `# ` `## ` `### ` | Heading 1–3 |
| `- ` or `* ` | Bullet list |
| `1. ` | Numbered list |
| `[] ` / `[x] ` | Checkbox |
| `> ` | Toggle |
| `" ` | Quote |
| `--- ` | Divider |
| ```` ``` ```` + space | Code block |
| ```` ```mermaid ```` + Enter | Diagram |
| `$$` + Enter | Math block |
| `\| a \| b \|` + Enter | Table with headers a, b |

Keys: **Tab** / **Shift+Tab** indent and outdent. **⌘/Ctrl+B / I / E / K** make text bold, italic, inline code or a link; **⌘/Ctrl+Shift+S** strikes it through. **⌘/Ctrl+Enter** ticks a checkbox. **⌘/Ctrl+Z** undoes and **⌘/Ctrl+Shift+Z** redoes. **⌘/Ctrl+S** saves now. **⌘/Ctrl+P** opens the quick switcher and **⌘/Ctrl+Shift+F** search. In a table, **⌘/Ctrl+Shift+↑/↓** insert a row. Press `?` in the app for the full list. On a phone, a toolbar above the keyboard has indent, outdent, to-do, the block menu, link, undo, redo and Done.

## Run with Docker

```sh
git clone git@github.com:panopticonism/burrow.git && cd burrow
cp .env.example .env      # set UID/GID (`id -u`, `id -g`); BURROW_PASSWORD is optional
mkdir notes               # so the folder is owned by you, not root
docker compose up -d
docker compose logs burrow   # with BURROW_PASSWORD empty, the generated password is printed here once
```

Open http://localhost:8080 and log in. The image is built `FROM scratch` and contains only the static binary.

To update, pull and rebuild; your notes and settings live in `notes/` and are untouched:

```sh
git pull && docker compose up -d --build
```

### Prebuilt image

Every release is also published as a ready-made image for x86_64 and arm64, so the server doesn't have to build anything: `ghcr.io/panopticonism/burrow` with tags `0.13.4` (exact), `0.13` (latest patch) and `latest`. To use it, replace `build: .` with the image in `docker-compose.yml`:

```yaml
services:
  burrow:
    image: ghcr.io/panopticonism/burrow:0.13   # instead of build: .
```

Then update with `docker compose pull && docker compose up -d`.

**Back up** the whole `notes/` folder, including the hidden `notes/.burrow/`: it holds history, trash, share links, accounts and everyone's private notes (see **Storage layout**).

Put burrow behind a reverse proxy with HTTPS (Caddy, nginx, Traefik) before sharing links publicly, and set `BURROW_SECURE_COOKIES=true` and `BURROW_TRUST_PROXY=1` there. Share links carry their access token in the URL.

## Run without Docker

```sh
cargo build --release
BURROW_PASSWORD=change-me ./target/release/burrow
```

## Configuration

| Variable | Default | |
|---|---|---|
| `BURROW_PASSWORD` | *(generated)* | Owner password. If empty, a strong one is generated on first start, printed once in the logs, and saved to `notes/.burrow/password`; you can then change it in Settings. If set, change it here instead. |
| `BURROW_NOTES_DIR` | `./notes` | Where your markdown files live. |
| `BURROW_ADDR` | `127.0.0.1:8080` | Listen address (`0.0.0.0:8080` in Docker). |
| `BURROW_SECURE_COOKIES` | `false` | Set to `true` when serving over HTTPS. |
| `BURROW_TRUST_PROXY` | `0` | Set to `1` only when burrow sits behind a reverse proxy that sets `X-Forwarded-For` / `X-Real-IP`, so login attempts are limited per real client. Otherwise these headers are ignored (any client could forge them) and limits are per connecting address. |
| `BURROW_MAX_UPLOAD_MB` | `25` | Largest file you can upload. |
| `BURROW_BIND`, `BURROW_PORT` | `127.0.0.1`, `8080` | Docker Compose only: the address and port the container is published on. `127.0.0.1` keeps it local, for a reverse proxy on the same machine. |
| `BURROW_HISTORY_DAYS` | `365` | How long page history is kept (`0` = forever). Recent versions are kept in full, older ones thinned to hourly, daily, then weekly. |
| `BURROW_TRASH_DAYS` | `0` | Delete items from the trash for good once they've been there this many days, checked at startup and daily (`0` = keep until you empty it). |
| `BURROW_FED_LOOPBACK` | `0` | Testing only: `1` lets two Burrows on the same machine connect to each other (see [Between Burrows](#between-burrows)). Real connections never go to this machine's own address. |
| `TZ` | `UTC` | Time zone for reminders of someone whose browser hasn't told Burrow theirs yet (for example `Europe/Oslo`). Everyone else's reminders follow the time zone of the browser they use Burrow in. |

Logins last 30 days, but sessions live in the server's memory: restarting or updating the server logs everyone out.

## Search

**⌘P** (or **⌘O**) opens the quick switcher: type a few letters of a page, file or folder (they don't have to be next to each other) and press Enter. With nothing typed it lists recent pages; **Shift+Enter** creates a page with the name you typed.

**⌘⇧F** (or **Search** in the sidebar) searches every note: titles first, then headings, properties and text, with each match highlighted and a click opening the page at that spot. Accents don't matter. The query takes:

- `"exact phrase"`, and `-word` to leave notes out
- `in:Folder` or `in:"Folder name"` for a folder and its subfolders
- `tag:project` for a tag in properties or a `#tag` in the text (`tag:project` also finds `project/burrow`)
- `status:done`, `status:"in progress"` or `status:` for a property's value, or for having it

The Folder, Tag and Property buttons under the box add these for you. Visitors and users only ever search what they can see.

## Version history

The clock button next to **Share** opens a page's history: earlier versions grouped by day, with who made them. Pick one to see what changed against the current text (or the whole version), and **Restore** it; the text it replaces is kept as a version too. A version is saved before an edit when the last one is over five minutes old or someone else made it. History follows pages when they're renamed or moved, and comes back with them from the trash. Owners and people who can edit a shared folder see history; view-only links don't.

## Install as an app

Burrow is an installable web app (PWA) with its own icon. On an iPhone or iPad, open it in Safari and tap **Share → Add to Home Screen**. On Android, Chrome's **⋮ → Add to home screen**. On a desktop, Chrome or Edge's install button in the address bar, or Safari's **File → Add to Dock**.

- It opens in its own window and fits around the notch and home indicator.
- On iOS the installed app has its own login, separate from Safari, so you log in once in the app.
- It opens on the page you had open last, scrolled to where you were on it (remembered on each device).
- A small service worker (`/sw.js`) keeps the app shell (the page, its scripts and styles, the icons) so the app still opens offline. The page is fetched from the network first, so a new server build shows up right away; the scripts and styles of a build live under `/assets/v-<build>/` and are cached for good. The worker never stores notes, files, API responses or share pages. It needs HTTPS (or `localhost`).
- **Offline:** signed in with an account, the app keeps working without the server. It starts from what this device remembers (your account, the sidebar, copies of the pages you've opened plus your favorites and recent pages), and edits made offline are kept on the device, even if you close the app, until the server is back. A page that changed elsewhere in the meantime keeps both: yours is saved beside it as *Name (offline copy)*. Databases, search, history and sharing need the server. Logging out removes everything stored on the device.
- Scripts and styles are sent gzipped (made at build time with the system's `gzip`).
- Installing from a share link opens the app at `/`, which is the login.

### Icons

The icons in `web/icons/` are all made from one master, `web/icons/icon.svg`. After changing it, regenerate the rest (favicons, the iOS touch icon, the manifest's regular and maskable icons, the pinned-tab mask) with headless Chrome, then rebuild:

```sh
node scripts/icons.mjs      # CHROME=/path/to/chrome if it isn't in the usual place
```

## Sharing

Click **Share** on a page, or **⋯ → Share** on a folder or file. The owner and every user can share what they own: the owner their notes, a user the pages and folders in their **My notes**. There are three ways to share.

**With someone who has an account.** Under **People with access**, type their exact username and press Enter (or **Add**). Burrow shows the name that goes with it so you can check it's the right person, then you pick **Can view** or **Can edit** and **Share**. There's no list of accounts to browse: people you've shared with before, and anyone who made an account from your invite, are suggested as you type, and an unknown username says "No account with that username". What you share shows up in their sidebar under **Shared with you**, grouped by who shared it ("From Maja"). Sharing more with the same person adds to what they already have.

**With an invite.** For someone without an account here: **Invite them** (or **New invite** in **Sharing**) makes a link with a name, default access, optional password and expiry, and you can add more pages to it from **Add to an invite** until it's accepted.
- The invite opens nothing by itself. It says "Anna invited you" and what's on it (the items' own names, never where they sit in your notes or the name you gave them), with **Create account** and **Log in and accept**. Someone already signed in gets **Accept** or **Not now**.
- Accepting uses it up: what was on it becomes a share with their account, in your **Sharing** under People, and the link says "This link has already been claimed" from then on. From then on you share with them by username.
- Personal links made by an older Burrow keep working as before, until `burrow migrate people-and-links` turns them into invites or account shares (see [Migrations](#migrations)).

**Anyone with the link.** A one-off link to a single page or folder: **Can view** or **Can edit**, an expiry (never, 1 day, 7 days or 30 days) and an optional password. A folder link shows just that folder; a page link opens the page on its own. Someone signed in with an account here who opens your link is asked **Add "Rome" to your space?** **Add to my space** claims it: it becomes a share with their account (same access, in their sidebar under **Shared with you**, and in your **Sharing** under People), and the link opens nothing for anyone else from then on ("This link has already been claimed"). **View only** opens it like anyone else would, and the link stays open. You aren't asked about your own links, and the owner isn't asked about users' links. Your **Inbox** tells you when someone claims your link ("Kim added Rome to their space") or accepts your invite ("Kim accepted your invite to Rome and Diary").

The same rules hold for every kind:
- Each item has its own access, **Can view** or **Can edit** (files are always view-only). Change it with the dropdown, or remove it with **×** (with **Undo**).
- In an edit folder, people can add, rename and delete pages; the items themselves stay fixed. Pages someone deletes from your folder go to your trash.
- You share pages, folders and files, never all your notes at once (the owner's whole vault, a user's whole **My notes**). Links made that way by an older Burrow keep working until you revoke them.
- Only the owner of an item can share it. Edit access to someone's folder doesn't let you share it, or anything in it: **Share** says "Only the owner can share this".
- Version history shows each person's display name, and "You" for your own edits. A link visitor shows as "Shared link".
- What users share with each other stays between them. The owner sees only what's shared with the owner.

**Sharing** in the sidebar lists everything you share, and nothing anyone else does: two sections. **People:** those with an account (their items, access, and **Remove**), then invites not accepted yet ("Invited · not accepted yet": the link, items and access; **⋯** to rename it or change the default access, expiry or password; **Revoke** to end it), and **New invite**. **Links:** one-off links. Shares follow the items when you rename or move them, and lose them when you delete them. In your sidebar, items you share carry a small marker (its tooltip says who), and **Share** reads **Shared** on any page someone can see.

## Accounts and Settings

Click your name at the bottom of the sidebar to open **Settings**:
- **Profile:** your display name (shown to others next to your edits and above what you share with them; empty shows "Owner"), username and password, and **Log out**. Leaving the username empty at login also logs you in as the owner.
- **Users** (the owner): who has an account, **New user** (name, username, password, and optionally their person link), and two switches:
  - **Let people create an account from an invite** (on): invites offer **Create account**. Off, only people with an account can accept them.
  - **Let users send invites** (off): users can invite people to their own notes too. Off, they share with people who already have an account.

  Each user's **⋯** resets their password or deletes the account. Deleting keeps their private notes on disk, where no one can open them, and ends everything they shared and everything shared with them.
- **Claude:** connections that let Claude read and write your notes (see [Connect Claude](#connect-claude)).
- **Connected Burrows** (the owner): other people's Burrows this one is connected to, to share between them (see [Between Burrows](#between-burrows)).
- **About:** the version and the `BURROW_*` settings in use.

A user logs in with their username and password and gets:
- **My notes**, a private space of their own. Only they, and the people they share with, can see it: it isn't in your notes, search, exports or trash. What they delete there goes to a trash of their own.
- **Shared with you**: what others shared with their account, and everything on their person link, grouped by who shared it.
- **Sharing**, the same as yours, for what they share from My notes.

Anyone with an invite can make an account with it, as the switches allow; the account gets what's on the invite. Anyone with an older personal link can turn it into an account from **Create your own space** in the sidebar. Either way the link is used up: from then on it opens nothing, for them or anyone else they may have passed it to, and they log in instead. Your **Sharing** list shows it as used, with their username. The same goes for a link you give an account yourself. Passwords are stored as salted PBKDF2-SHA256 hashes, and repeated wrong passwords lock that account's login for a minute. Looking up usernames in the Share dialog is limited to 20 a minute, so it can't be used to list accounts.

When a user shares with you, the owner, it shows up in your sidebar under **Shared with you**, below your notes. These pages live in that user's space, not in your notes folder.

### Between Burrows

Two people who each run a Burrow can share with each other. The owners connect the two Burrows once:
1. One owner opens **Settings → Connected Burrows → Invite**, checks the address the other Burrow reaches theirs at, and sends the invite (`burrow-pair:http://…`) in a message. It works once, for a day.
2. The other owner pastes it under **Join with an invite**. Both Burrows now list each other, and **⋯ → Disconnect** on either side ends it for both.

If a Burrow gets a new address, its owner clicks **Did this Burrow move to a new address?** (under the list) to tell the connected ones; their owners see the new address and click **Use the new address**. An owner can also change it themselves with **⋯ → Change its address**. Either way the other Burrow has to answer at the new address with the key the two agreed on, so the connection can't be moved to some other server.

Then you can share with someone who has an account on the other Burrow: in **Share**, type their username and press Enter. Burrow asks the connected Burrows too, and shows who it found and where ("@bo · Bo's Burrow"); if the username is taken here as well, you pick which one. What you share shows up in their sidebar under **From other Burrows** and in their **Inbox** ("Anna shared Rome with you"). There's no link to send, and none that opens in a browser. Sharing more with them adds to it, and **Remove** in your Sharing list takes it out of their sidebar.

Links work too: anyone with an account on one can open what the other shares with them: make a link there as usual (**Anyone with the link** or an invite) and send it. In your Burrow, **New page ▾ → Link from another Burrow** adds it. That claims it for you: it becomes a share with your account, the same as if they had shared with you by username. It shows in your sidebar under **From other Burrows** (with anything else they share with you), opens in your own Burrow, and can be edited when the link allows it. A password link asks for its password once, and becomes yours once it's unlocked. Whoever shared it sees you under People in their **Sharing** list ("@bo · Bo's Burrow"), and the link opens nothing anywhere else from then on ("This link has already been claimed"). Links added by an older Burrow are claimed for that Burrow instead ("Added to Bo's Burrow"); removing one of those from your sidebar frees it.

How it's kept safe:
- **Connections:** a Burrow only connects to addresses its owner approved, checks them on every request, follows no redirects, and reads only answers sealed with the key the two Burrows agreed on when they connected (XChaCha20-Poly1305; the invite's secret never crosses the network). Old or repeated requests are refused.
- **Storage:** nothing from the other Burrow is stored, only the links.
- **What a link can do:** it can do no more than in a browser, and only the share's own pages are reachable through it.
- **Files** are served the way Burrow serves its own: typed by their name, never shown as web pages, SVGs sandboxed.

Pages from other Burrows work like your own in most ways:
- **Search** and the **quick switcher** find them too, under "From Anna's Burrow".
- You can add them to your **Favorites**.
- You can **comment** on them. Edits and comments show there as "Bo · Bo's Burrow".
- **Mentions** reach across: when Anna types `@bo` on a page she shares with Bo's account, or in a comment on it, Bo gets it in his Inbox (and as a push notification), and it opens the page in his Burrow. The `@` picker lists him as "@bo · Bo's Burrow". Accounts on your own Burrow come first if a username is taken in both.

Burrows connect over plain http for now, so connect ones on your home network or tailnet. Offline copies leave pages from other Burrows out for now, and uploads to them are limited to 5 MB.

## Connect Claude

Burrow is an MCP server, so Claude can search, read and write your notes. Under **Settings → Claude**, **New connection** gives you an access token, once, for one device. Name it after the device, so you can tell them apart, and choose **Can read and edit** or **Read only**.

- **Claude Code:** the connection shows the command to run on the device:
  `claude mcp add --transport http burrow http://192.168.1.20:8080/mcp --header "Authorization: Bearer burrow_…"`
- **Claude Desktop:** **Download extension** gives `burrow.mcpb`. Open it with Claude Desktop and paste the token when it asks.

Each runs on the device and talks to Burrow directly, so a server on your home network (`http://192.168.x.x:8080`) works. claude.ai and the Claude phone apps can't use it: they connect from Anthropic's servers, which can't reach your network.

A connection acts as the account that made it, with limits:
- **It can** search, list and read what the account can see, create pages (and the folders on the way), add to the end of a page or of one of its sections, and replace an exact piece of a page's text. A heading it renames takes the links to it along, as in the editor.
- **It knows databases:** it can make a folder a database, add a row from one of the database's templates (filled in as **New ▾** does, `{{title}}`, `{{date}}` and `{{time}}` included), and add templates to its `Templates` folder. It renames, retypes, deletes or reorders a database's properties in every row and in the table at once, as the web app does. It reads a database's table (a view's rows, filtered and sorted as the view shows them) to answer questions about it.
- **It can also** move and rename pages, folders, databases and files (links follow, and a page with pages inside or a database goes with its folder), find what links to a page, look at images and read text attachments (CSV, TXT), read, add, reply to and resolve comments, and list, read and restore a page's earlier versions.
- **It can't** delete or share anything, rewrite a whole page, or open a password-locked folder (even one you've unlocked in your browser).
- **Every change is in the page's history**, marked "via" the connection's name, and the text from before a connection's first change is always kept.
- **@mentions it writes notify people**, as yours do.

**⋯** on a connection renames it, switches it between read only and editing, or revokes it; a revoked token stops working at once. Tokens are stored as SHA-256 hashes in `.burrow/mcp.json`, and deleting an account revokes its connections. Burrow speaks MCP 2026-07-28 and the earlier versions back to 2025-03-26 at `POST /mcp`.

## Printing and export

The **⋯** button in the page's top bar has **Print** and **Export › Markdown / HTML / PDF**. Visitors get it too, for what their link shows; an attachment's menu has **Download**.

- **Print** and **PDF** wait for images, diagrams, formulas, dashboards and base views to finish, then open the print dialog (for a PDF, choose *Save as PDF*). On paper the page is light even in dark mode, the app around it is hidden, collapsed toggles and folded callouts print open, properties print as a list, wide tables shrink to the paper and code wraps.
- **Markdown** downloads the note's file exactly as stored.
- **HTML** saves one file that looks like the read-only page: styles inline, images embedded (up to 10 MB in total), diagrams as SVG, math fonts only when the page has math, no scripts. Links to other notes become plain text.
- **Export folder (.zip)** in a folder's **⋯** menu (or **Export all notes** in the **⋯** next to the name at the top) downloads the folder with its notes and attachments, without `.burrow` and other hidden files. A folder link can export its folder; a page link can't.

## Tables

Tables are ordinary markdown tables. Cells that start with `=` are formulas: `=B2*C2`, `=SUM(D2:D9)`, `=IF(D7>300, "Over", "OK")`, references to other tables on the page by name (`=SUM(Trips!B2:B4)`, `='Weekly shopping'!D7`): a table's own name from its **⋯** menu → **Name** (kept as `<!-- burrow:name Trips -->` above it), else the heading above it, and the usual functions (SUM, AVERAGE, IF, SUMIFS, XLOOKUP, INDEX/MATCH, ROUND, dates and text). Write `\=` for a cell that should start with a literal `=`.

Table settings are kept in hidden HTML comments on their own line right above the table, so other markdown viewers ignore them:

- `<!-- burrow:wide -->` stretches the table to the text width, `<!-- burrow:extra-wide -->` to the page width (**Width** in the table menu: the **⋯** above a table's top-right corner, or right-click a cell).
- `<!-- burrow:format B=kr:0 C=%:1 D=num:2 -->` gives columns a number format (**Format** in the table menu). Each entry is `COLUMN=KIND[:DECIMALS][:pre|:suf]`, columns by letter (`A`, `B`, …, `AA`):
  - `num`: a number with thousands separators;
  - `%`: a percentage (0.34 shows as `34 %`; a cell written `34 %` is 0.34);
  - a currency: `kr`, `NOK`, `$`, `€` or any other 1–8 characters without spaces that don't start with a digit. A symbol goes before the number (`$1,234`), letters after it (`1.234 kr`); add `:pre` or `:suf` to change that;
  - `DECIMALS`: `0` to `4`. Without it a number shows as many as it needs, at most 2.

  Every number in the column shows in its format, literal or formula result, with the page's separators (`48.000,5` on a page that writes numbers that way). Only the display changes: the file keeps your cells as written, and formulas and dashboards use the exact values. Moving, inserting or deleting columns updates the letters.

Both comments can be used together, in either order. A comment burrow can't read is left in the file untouched and shows as text.

## Dashboards

A ` ```dashboard <name> ` block is a live, read-only view that burrow calculates in the browser from the tables on the same page. The file stores only your data and the empty block. Calculators live in `web/dashboard-<name>.js` and must be listed in `web/dashboards.js`, so a note can never load arbitrary code.

- `finance`: balances over time, growth per year and account, a monthly budget, deposit room and a projection, computed from the page's data tables (Accounts, Balances, Salary, Pay, Expenses, Deposits and more).

Words after the name that start with `-` leave sections out: ` ```dashboard finance -budget -ask ` skips the monthly budget and the deposit-room section, for pages that keep those as formula tables instead.

## Coming from Obsidian

Point `BURROW_NOTES_DIR` at an existing Obsidian vault: notes you don't edit stay byte-for-byte identical, and the formats carry over:
- `[[wikilinks]]` (resolved the way Obsidian does, by name or path), `![[embeds]]` with sizes, and Markdown links;
- callouts with titles and fold markers (`> [!tip]- Title`);
- front matter, as editable properties;
- `.base` files, as table, card and list views (filters, formulas, sorting, grouping);
- `$math$` and ` ```mermaid ` blocks.

The `.obsidian` folder is ignored, and burrow keeps its own state in `.burrow`, which Obsidian ignores in turn.

## Migrations

One-off changes to an existing notes folder ship inside the binary, so they run inside the Docker image:

```sh
docker exec burrow /burrow migrate                          # list migrations
docker exec burrow /burrow migrate <name>                   # dry run: shows the changes, writes nothing
docker exec burrow /burrow migrate <name> --apply           # writes; originals go to notes/.burrow/migrations/
```

Migrations are idempotent, and `--dir <folder>` points at a folder other than `$BURROW_NOTES_DIR`.

**`people-and-links`** (from 0.13.0) moves personal links to the new sharing: a personal link someone made an account with becomes a share with that account (added to one they already have; an expiry is dropped, as account shares don't expire), and one nobody has claimed becomes an invite at the same address. Links added to a connected Burrow are listed and left as they are. It changes Burrow's own state rather than notes, so stop Burrow while applying it:

```sh
docker exec burrow /burrow migrate people-and-links                  # dry run
docker compose stop burrow
docker compose run --rm burrow migrate people-and-links --apply      # backs up .burrow/shares.json and grants.json
docker compose start burrow
```

Until it's run, personal links keep working the old way.

## Storage layout

```
notes/
├── Welcome.md                 # your notes and folders, as you organise them
├── Projects/
│   └── Plan.md
└── .burrow/                   # burrow's own state (hidden from the app)
    ├── history/               # earlier versions, mirroring your folders
    ├── trash/                 # deleted items, each with a .json record of where it came from
    ├── spaces/<user id>/      # each user's private My notes
    ├── spaces-trash/<user id>/# what a user deleted from their own notes
    ├── shares.json            # account shares, invites and links (passwords as salted hashes)
    ├── users.json             # accounts, your profile and the sign-up switch
    ├── mcp.json               # Claude connections (tokens as SHA-256 hashes)
    ├── peers.json             # connected Burrows and open invites
    ├── remote-shares.json     # links from connected Burrows added here
    ├── password               # only if generated
    └── migrations/            # originals saved by `migrate --apply`
```

Toggles are saved as `<details><summary>`, so most other markdown viewers show them too.

## Development

```sh
cargo clippy --all-targets -- -D warnings           # lint (no warnings allowed)
cargo test                                          # server tests
for t in tests/*.test.mjs; do node "$t"; done       # frontend tests (no dependencies)
```

CI runs all three plus a Docker build on every push and pull request. Pushing a `v*` tag publishes the image to GHCR (`.github/workflows/release.yml`); it can also be run by hand for an existing tag.

- For local work, `cargo build --profile fast` rebuilds in about a second after a change (no whole-program optimisation; the binary is ~0.4 MB larger). `cargo build --release`, used for releases and the Docker image, takes ~30 s because it optimises the whole program.
- The server (`src/`) is axum on tokio, with no database.
- The frontend (`web/`) is plain JavaScript modules with no build step, built into the binary at compile time, so rebuild after editing `web/`.
- Mermaid is vendored at `web/vendor/mermaid.min.js.gz` (v11.4.1) and KaTeX at `web/vendor/katex/` (v0.19.1, MIT). Each is only downloaded by pages that use it.

## License

[MIT](LICENSE). Bundled third-party libraries (mermaid, KaTeX) are MIT-licensed too; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
