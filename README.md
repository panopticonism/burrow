# burrow

A lightweight, self-hosted notes app. Notes are plain markdown files in a folder you own. Edit them in a block editor, and share any page or folder as a link that others can view or edit.

- **Small:** one ~2 MB binary with the web app built in. Uses about 3–5 MB of memory when idle. No database, no runtime, no external requests.
- **Your files stay files:** every page is a `.md` file and every folder is a directory. You can back them up, sync them, put them in git or edit them in any other editor.
- **Sharing:** give each person their own link and add pages, folders and files to it, each set to *view* or *edit*; or make a one-off link to a page or folder. Links can have an expiry date and a password, and you can revoke them at any time.

## Features

- **Accounts:** people you share with can have a username and password, with a space of their own (**My notes**) next to what you share with them. Settings has your profile, the users, and the server settings in use.
- **Editor:** block editor with a `/` menu and markdown shortcuts: headings 1–6, bullet and numbered lists, checkboxes, toggles, quotes, callouts (`> [!NOTE]`, Obsidian's `> [!tip]+ Title`), code blocks, dividers, tables (fit, full width or extra wide; rows, columns, formats and width from a menu above the table or a right-click), [mermaid](https://mermaid.js.org) diagrams and LaTeX math (`$…$`, `$$…$$`, rendered with [KaTeX](https://katex.org)).
- **Selection and undo:** select text across blocks, copy it as markdown, and undo/redo every change, including block moves and type changes.
- **Links:** inline **bold**, *italic*, ~~strike~~, `code` and links. Link to pages with `[[` or ⌘K; `[[wikilinks]]` resolve like Obsidian, and renaming or moving a page rewrites every link to it.
- **Images and files:** paste or drop files to upload them. `![[image.png]]` shows the image, PDFs get a preview card, and the sidebar lists every attachment with a viewer.
- **Properties and Bases:** front matter shows as an editable properties panel. Obsidian `.base` files render as table, card and list views of your notes, with inline editing.
- **Dashboards:** live blocks computed from the page's tables (see below).
- **Obsidian vaults:** point burrow at an existing vault and untouched notes stay byte-for-byte identical.
- **Sidebar:** folder tree with drag & drop, rename (or edit the page title), new page/folder, upload and search.
- **Saving:** autosave. If someone else changed the page since you opened it, you're asked instead of silently overwriting their work.
- **Print and export:** print a page, or export it as its Markdown file, a self-contained HTML file or a PDF; download a folder as a .zip (see below).
- **Trash:** deleted pages, folders and files go to the Trash in the sidebar. Preview them, restore them to where they were (missing folders are recreated, history comes back too), or delete them forever. They stay until you empty the trash, or for `BURROW_TRASH_DAYS`.
- **Look:** light and dark themes, and a mobile layout.
- **App:** install it on your phone's home screen or as a desktop app (see below).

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

Keys: **Tab** / **Shift+Tab** indent and outdent. **⌘/Ctrl+B / I / E / K** make text bold, italic, inline code or a link; **⌘/Ctrl+Shift+S** strikes it through. **⌘/Ctrl+Enter** ticks a checkbox. **⌘/Ctrl+Z** undoes and **⌘/Ctrl+Shift+Z** redoes. **⌘/Ctrl+S** saves now. Press `?` in the app for the full list.

## Run with Docker

```sh
git clone git@github.com:panopticonism/burrow.git && cd burrow
cp .env.example .env      # set BURROW_PASSWORD, and UID/GID (`id -u`, `id -g`)
mkdir notes               # so the folder is owned by you, not root
docker compose up -d
```

Open http://localhost:8080. The image is built `FROM scratch` and contains only the static binary (~2 MB).
## Run without Docker

```sh
cargo build --release
BURROW_PASSWORD=change-me ./target/release/burrow
```

## Install as an app

Burrow is an installable web app (PWA) with its own icon. On an iPhone or iPad, open it in Safari, tap **Share → Add to Home Screen**. On Android, Chrome's **⋮ → Add to home screen**. On a desktop, Chrome or Edge's install button in the address bar, or Safari's **File → Add to Dock**.

- It opens in its own window and fits around the notch and home indicator.
- The installed app has its own login on iOS (separate from Safari), so you log in once in the app. Sessions last 30 days but live in the server's memory, so restarting the server logs everyone out.
- A small service worker (`/sw.js`) keeps the app shell (the page, its scripts and styles, the icons) so the app still opens offline and says it's offline. It never stores notes, files, API responses or share pages, and it fetches from the network first, so a new server build shows up right away. It needs HTTPS (or `localhost`).
- Installing from a share link opens the app at `/`, which is the owner login.

### Icons

The icons in `web/icons/` are all made from one master, `web/icons/icon.svg`. After changing it, regenerate the rest (favicons, the iOS touch icon, the manifest's regular and maskable icons, Safari's pinned-tab mask) with headless Chrome, then rebuild:

```sh
node scripts/icons.mjs      # CHROME=/path/to/chrome if it isn't in the usual place
```

The script needs only Node and Chrome, and writes palette PNGs of a few KB each.

## Configuration

| Variable | Default | |
|---|---|---|
| `BURROW_PASSWORD` | *(generated)* | Owner password. If unset, one is generated on first start, printed once, and saved to `notes/.burrow/password`. |
| `BURROW_NOTES_DIR` | `./notes` | Where your markdown files live. |
| `BURROW_ADDR` | `127.0.0.1:8080` | Listen address (`0.0.0.0:8080` in Docker). |
| `BURROW_SECURE_COOKIES` | `false` | Set to `true` when serving over HTTPS. |
| `BURROW_MAX_UPLOAD_MB` | `25` | Largest file you can upload. |
| `BURROW_HISTORY_DAYS` | `365` | How long page history is kept (`0` = forever). Recent versions are kept in full, older ones thinned to hourly, daily, then weekly. |
| `BURROW_TRASH_DAYS` | `0` | Delete items from the trash for good once they've been there this many days, checked at startup and daily (`0` = keep until you empty it). |
| `BURROW_TRUST_PROXY` | `0` | Set to `1` only when Burrow sits behind a reverse proxy that sets `X-Forwarded-For` / `X-Real-IP`. Login attempts are then limited per real client; otherwise these headers are ignored (any client could forge them) and the limit is per connecting address. |

Put burrow behind a reverse proxy with HTTPS (Caddy, nginx, Traefik) before sharing links publicly. Share links carry their access token in the URL.

## Sharing

Click **Share** on a page, or **⋯ → Share** on a folder or file. There are two ways to share.

**With people.** Each person gets one link of their own; you add pages, folders and files to it over time.
- In the Share dialog, **People with access** lists who can see the item (directly, or through a folder above it). Pick someone from **Add to someone's link…**, or **New person…** to create a link with a name, default access, optional password and expiry.
- Each item has its own access, **Can view** or **Can edit** (files are always view-only). Change it with the dropdown, or remove it with **×** (with **Undo**).
- The person's link never changes, so they open it once and see everything you share with them later in a sidebar under **Shared with you**. They see only the items' own names, never where they sit in your notes. In an edit folder they can add, rename and delete pages; the items themselves and the top level stay fixed.
- Their edits show in **Version history** under their name.

**Anyone with the link.** A one-off link to a single page or folder, as before. Choose:
- **Can view** or **Can edit**
- an expiry: never, 1 day, 7 days or 30 days
- an optional password

People with such a link see only what you shared:
- **Folder links:** the visitor gets a sidebar with just that folder. With edit access, they can also create, rename and delete pages inside it.
- **Page links:** the page opens on its own.

Manage everything under **Shared links** in the sidebar: a card per person (their link, items and access; **⋯** to rename them or change the default access, expiry or password; **Revoke** to end it all at once), then the one-off links. Links follow the items they point to when you rename or move them. A person's link whose items are all deleted stays (and shows an empty page) until you revoke it.

## Accounts and Settings

Click your name at the bottom of the sidebar to open **Settings**:
- **Profile:** your display name (shown in page history), your username and your password, and **Log out**. Until you pick a username, log in with the password alone (leave the username empty); that keeps working afterwards too. If `BURROW_PASSWORD` is set, change the password there instead.
- **Users** (the owner): who has an account, a switch for **Let people create an account from their link**, and **New user** (name, username, password, and optionally their person link). Each user's **⋯** resets their password or deletes the account; deleting keeps their private notes, which then no one can open.
- **About:** the version and the `BURROW_*` settings in use.

A user logs in with their username and password and gets:
- **My notes**, their own private space. Only they can see it: it isn't in your notes, search, exports or trash, and you can't share it. A new username moves nothing.
- **Shared with you**: everything on their person link, with the same rules as on the link.

Anyone with a person link can turn it into an account from **Create your own space** in the sidebar (unless you switch that off). Their link keeps working as before. Users can't share. What they delete in My notes goes to a trash of their own, not yours; what they delete in a folder you shared with them goes to your trash.

## Printing and export

The **⋯** button in the page's top bar (next to **Share**) has **Print…** and **Export › Markdown (.md) / HTML (.html) / PDF**. Share visitors get it too, for what their link shows; an attachment's menu has **Download**.

- **Print…** and **PDF** wait for images, diagrams, formulas, dashboards and base views to finish rendering, then open the print dialog (for a PDF, choose *Save as PDF*). On paper the page is light even in dark mode, the app around it is hidden, collapsed toggles and folded callouts print open (the page itself doesn't change), properties print as a key/value list, wide tables and dashboards shrink to the paper, code wraps, and a web link's address follows it in small type. A print from the browser's own menu gets the same treatment as far as it can be done without waiting (`web/print.css`).
- **Markdown** downloads the note's file exactly as stored (`GET /api/file?path=…&download=1`).
- **HTML** saves one file that looks like the read-only page: styles inline (light, with a dark variant), images as data URIs up to 10 MB in total (the rest stay links to the file, relative to the note), diagrams as SVG, KaTeX fonts only when the page has math, no scripts. Links to other notes become plain text; files become links next to the note.
- **Export folder (.zip)** in a folder's **⋯** menu in the sidebar (or **Export all notes** in the **⋯** next to the name at the top) downloads the folder with its notes and attachments, without `.burrow`, other dotfiles and symlinks (`GET /api/export/zip?path=`). The zip is streamed, uncompressed (STORE), with UTF-8 names and the files' modification times. It's a plain zip, not ZIP64: a folder over 4 GB or 65,535 files is refused with a message. The owner can export any folder; a folder link (view or edit) its folder; a page link has no zip.

## Tables

Tables are ordinary markdown tables. Cells that start with `=` are spreadsheet formulas (see **Getting started → Formulas** in the sample notes). Table settings are kept in hidden HTML comments on their own line right above the table, so other markdown viewers ignore them:

- `<!-- burrow:wide -->` stretches the table to the text width, `<!-- burrow:extra-wide -->` to the page width (**Width** in the table menu: the **⋯** above a table's top-right corner, or right-click a cell).
- `<!-- burrow:format B=kr:0 C=%:1 D=num:2 -->` gives columns a number format (**Format** in the table menu). Each entry is `COLUMN=KIND[:DECIMALS][:pre|:suf]`, columns by letter (`A`, `B`, …, `AA`):
  - `num`: a number with thousands separators;
  - `%`: a percentage (0.34 shows as `34 %`; a cell written `34 %` is 0.34);
  - a currency: `kr`, `NOK`, `$`, `€` or any other 1–8 characters without spaces that don't start with a digit. A symbol goes before the number (`$1,234`), letters after it (`1.234 kr`); add `:pre` or `:suf` to change that (`NOK:0:pre` shows `NOK 1.234`);
  - `DECIMALS`: `0` to `4`. Without it a number shows as many as it needs, at most 2 (a currency 0 or 2).

  Every number in the column shows in its format, literal or formula result, with the page's separators (`48.000,5` on a page that writes numbers the Norwegian way). As in Excel, a number written with a unit of its own shows in the column's (`$5` in a `kr` column shows `5 kr`). Text, dates and the header row stay as written, a cell shows what is written in it while you edit it, and halves round up. Only the display changes: the file keeps your cells as written and formulas and dashboards use the exact values. A column without a format shows numbers as written (Auto). Moving, inserting or deleting columns updates the letters; deleting a column drops its format.

Both comments can be used together, in either order. A comment burrow can't read (an unknown kind, decimals above 4, a column twice) is left in the file untouched and shows as text.

## Dashboards

A ` ```dashboard <name> ` block is a live, read-only view that burrow calculates in the browser from the tables on the same page. The file stores only your data and the empty block. Calculators live in `web/dashboard-<name>.js` and must be listed in `web/dashboards.js`, so a note can never load arbitrary code.

- `finance`: balances, growth, pension and ASK tables computed from the page's Balances, Salary, Personfradrag, ASK deposits, Expenses, Accounts, Pay and Deposits tables. See **Getting started → Dashboard demo** in the sample notes.

Words after the name that start with `-` leave sections out, in any order: ` ```dashboard finance -budget -ask ` skips the Monthly budget and ASK deposits sections, for pages that keep those as formula tables (see `finance-formulas` below). Everything else is calculated exactly as without the flags.

## Migrations

One-off changes to an existing notes folder are built into the binary, so they run inside the Docker image:

```sh
docker exec burrow /burrow migrate                          # list migrations
docker exec burrow /burrow migrate <name>                   # dry run: shows the changes, writes nothing
docker exec burrow /burrow migrate <name> --apply           # writes; originals go to notes/.burrow/migrations/
```

Migrations are idempotent. `--dir <folder>` points at a folder other than `$BURROW_NOTES_DIR`.

- `dashboard-block`: replaces an earlier app's `<!-- finance-dashboard -->` marker with a ` ```dashboard finance ` block.
- `finance-formulas`: turns the finance dashboard's Monthly budget and ASK deposits sections into ordinary tables with spreadsheet formulas, inserted right after the ` ```dashboard finance ` block, and adds `-budget -ask` to the block. The formulas read the Data tables by heading (Salary, Pay, Personfradrag and Expenses for the budget; ASK deposits, Accounts and Balances for the ASK room) and give the numbers the dashboard showed; the dashboard's fixed defaults (10 % / 5 % pension until a Salary row sets one) go in a small Budget assumptions table. Column formats (`<!-- burrow:format … -->`, see **Tables**) make the tables show amounts and rates the way the dashboard did (`48.000 kr`, `34,0 %`); Budget inputs mixes dates, amounts and rates in one column, so it has none. It writes one budget row per Expenses row and one ASK row per year it finds; for new ones, add a row and fill the formulas down. A page needs a dashboard block without those flags, Salary and Expenses tables for the budget, and an ASK deposits table for the ASK room; a part is skipped when its headings (Monthly budget, Budget assumptions, Budget inputs, Payslip, Budget expenses, Available to save, ASK room) already exist on the page or a Data heading it reads appears twice. Run `dashboard-block` first on an earlier app pages.

## Storage layout

```
notes/
├── Welcome.md
├── Projects/
│   └── Plan.md
└── .burrow/            # app state (hidden from the app)
    ├── shares.json     # share links (passwords stored as salted hashes)
    ├── users.json      # accounts and the sign-up switch (passwords as PBKDF2 hashes)
    ├── password        # only if generated
    └── trash/          # deleted items, each with a <name>.json record of where it came from
```

Toggles are saved as `<details><summary>`, so GitHub and most other markdown viewers show them too.

## Development

```sh
cargo test                  # server tests
node tests/md.test.mjs      # markdown parser/serializer tests
node tests/print.test.mjs   # print and export helpers
node tests/users.test.mjs   # account rules and Settings helpers
```

- The server (`src/`) is axum on tokio.
- The frontend (`web/`) is plain JavaScript modules with no build step, built into the binary at compile time, so rebuild after editing `web/`.
- Mermaid is vendored at `web/vendor/mermaid.min.js.gz` (v11.4.1). It's only downloaded by pages that contain a diagram.
- KaTeX is vendored at `web/vendor/katex/` (v0.19.1, MIT, gzipped js and css plus the woff2 fonts). It's only downloaded by pages that contain math.

## Not yet

- Version history (in progress)
- Live co-editing: when two people edit the same page, the second save is asked to reload or overwrite
- Bases: reordering columns and renaming views from the UI; bases inside single-page share links
