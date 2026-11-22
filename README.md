# burrow

A lightweight, self-hosted notes app. Notes are plain markdown files in a folder you own. Edit them in a block editor, and share any page or folder as a link that others can view or edit.

- **Small:** one ~2 MB binary with the web app built in. Uses about 3–5 MB of memory when idle. No database, no runtime, no external requests.
- **Your files stay files:** every page is a `.md` file and every folder is a directory. You can back them up, sync them, put them in git or edit them in any other editor.
- **Sharing:** links to a page or a whole folder, set to *view* or *edit*, with an optional expiry date and password. You can revoke a link at any time.

## Features

- Block editor with a `/` menu and markdown shortcuts: headings, bullet and numbered lists, checkboxes, toggles, quotes, code blocks, dividers, tables and [mermaid](https://mermaid.js.org) diagrams.
- Select text across blocks, copy it as markdown, and undo/redo every change, including block moves and type changes.
- Inline **bold**, *italic*, ~~strike~~, `code` and links.
- Folder tree with drag & drop, rename (or edit the page title), new page/folder and search.
- Autosave. If someone else changed the page since you opened it, you're asked instead of silently overwriting their work.
- Deleted items go to `notes/.burrow/trash/`, never erased outright.
- Light and dark themes, and a mobile layout.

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

## Configuration

| Variable | Default | |
|---|---|---|
| `BURROW_PASSWORD` | *(generated)* | Owner password. If unset, one is generated on first start, printed once, and saved to `notes/.burrow/password`. |
| `BURROW_NOTES_DIR` | `./notes` | Where your markdown files live. |
| `BURROW_ADDR` | `127.0.0.1:8080` | Listen address (`0.0.0.0:8080` in Docker). |
| `BURROW_SECURE_COOKIES` | `false` | Set to `true` when serving over HTTPS. |

Put burrow behind a reverse proxy with HTTPS (Caddy, nginx, Traefik) before sharing links publicly. Share links carry their access token in the URL.

## Sharing

Click **Share** on a page, or **⋯ → Share** on a folder. Choose:
- **Can view** or **Can edit**
- an expiry: never, 1 day, 7 days or 30 days
- an optional password

People with the link see only what you shared:
- **Folder links:** the visitor gets a sidebar with just that folder. With edit access, they can also create, rename and delete pages inside it.
- **Page links:** the page opens on its own.

Manage all links under **Shared links** in the sidebar. Links follow the item they point to when you rename or move it.

## Dashboards

A ` ```dashboard <name> ` block is a live, read-only view that burrow calculates in the browser from the tables on the same page. The file stores only your data and the empty block. Calculators live in `web/dashboard-<name>.js` and must be listed in `web/dashboards.js`, so a note can never load arbitrary code.

- `finance`: balances, growth, pension and ASK tables computed from the page's Balances, Salary, Personfradrag, ASK deposits, Expenses, Accounts, Pay and Deposits tables. See **Getting started → Dashboard demo** in the sample notes.

## Migrations

One-off changes to an existing notes folder are built into the binary, so they run inside the Docker image:

```sh
docker exec burrow /burrow migrate                          # list migrations
docker exec burrow /burrow migrate <name>                   # dry run: shows the changes, writes nothing
docker exec burrow /burrow migrate <name> --apply           # writes; originals go to notes/.burrow/migrations/
```

Migrations are idempotent. `--dir <folder>` points at a folder other than `$BURROW_NOTES_DIR`.

- `dashboard-block`: replaces an earlier app's `<!-- finance-dashboard -->` marker with a ` ```dashboard finance ` block.

## Storage layout

```
notes/
├── Welcome.md
├── Projects/
│   └── Plan.md
└── .burrow/            # app state (hidden from the app)
    ├── shares.json     # share links (passwords stored as salted hashes)
    ├── password        # only if generated
    └── trash/          # deleted items
```

Toggles are saved as `<details><summary>`, so GitHub and most other markdown viewers show them too.

## Development

```sh
cargo test                  # server tests
node tests/md.test.mjs      # markdown parser/serializer tests
```

- The server (`src/`) is axum on tokio.
- The frontend (`web/`) is plain JavaScript modules with no build step, built into the binary at compile time, so rebuild after editing `web/`.
- Mermaid is vendored at `web/vendor/mermaid.min.js.gz` (v11.4.1). It's only downloaded by pages that contain a diagram.

## Not yet

- Image uploads
- Version history
- Live co-editing: when two people edit the same page, the second save is asked to reload or overwrite
