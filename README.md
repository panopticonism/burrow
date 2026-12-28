# Burrow

A self-hosted notes app that keeps your notes as plain Markdown files. It has a block editor, databases and sharing like Notion, works on an Obsidian vault, and runs from a single binary of about 10 MB.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img alt="Burrow: the sidebar with folders and pages, and a page with a database table and a card gallery" src="docs/screenshot-light.png">
</picture>

## Why

Notion is pleasant to use, but your notes live in someone else's database. Obsidian keeps them as files, but sharing a page with someone who doesn't use it is hard. Burrow is both: an editor you can share from, on top of a folder you own.

## What it does

- **Block editor:** a `/` menu, Markdown shortcuts, tables with spreadsheet formulas, synced blocks, diagrams and math.
- **Databases:** table, card and list views of your pages, with relations, rollups and formulas. The values you fill in are saved in the pages themselves.
- **Sharing:** share a page or folder with a person or by link, to view or to edit, with an expiry and a password if you want. People get accounts and a private space of their own.
- **Connected Burrows:** two people who each run their own server can share pages between them.
- **Comments, mentions and reminders,** with push notifications.
- **Version history and trash:** compare any earlier version and restore it.
- **Phone and offline:** installs as an app, and keeps your edits until the server is back.
- **Claude:** a built-in MCP server lets Claude search, read and write your notes, with a token you can revoke. It can't delete your pages or share anything.

The [guide](docs/guide.md) covers each of these in detail.

## Run it

```sh
git clone https://github.com/panopticonism/burrow.git && cd burrow
cp .env.example .env      # set UID and GID to yours: `id -u`, `id -g`
mkdir notes backups       # so the folders are owned by you, not root
docker compose up -d
docker compose logs burrow   # shows the generated password, once
```

Open http://localhost:8080 and log in. To use an Obsidian vault, point the `notes` volume at it.

Without Docker:

```sh
cargo build --release
BURROW_PASSWORD=change-me ./target/release/burrow
```

Before you share links outside your network, put Burrow behind a reverse proxy with HTTPS. [Self-hosting](docs/self-hosting.md) covers that, along with updates, backups and every setting.

## How it's built

A Rust server (axum on tokio) and a frontend in plain JavaScript modules. A few decisions shaped it:

- **Files, not a database.** Every page is a `.md` file and every folder a directory, so you can back them up, put them in git or open them in another editor. Pages you don't edit stay byte-for-byte the same.
- **Obsidian's formats wherever one exists.** Links, callouts, properties, `.base` files and even rollups are saved the way Obsidian reads them, so moving in or out needs no export.
- **No frontend build step.** There's no framework or bundler, and the web app is compiled into the binary. The Docker image is that one file on an empty base image.
- **Other servers aren't trusted.** Connected Burrows only talk to addresses their owner approved, and encrypt and authenticate every message with a key agreed when they were paired. Nothing from the other server is stored except the links.

## Development

```sh
cargo clippy --all-targets -- -D warnings           # lint, no warnings allowed
cargo test                                          # server tests
for t in tests/*.test.mjs; do node "$t"; done       # frontend tests, no dependencies
cargo build && for t in tests/browser/*.test.mjs; do node "$t"; done   # the app in headless Chrome
```

CI runs all four and a Docker build on every push and pull request. [Development notes](docs/development.md) cover faster local builds, releases and icons.

## License

[MIT](LICENSE). Bundled libraries are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) (web) and [THIRD-PARTY-RUST.md](THIRD-PARTY-RUST.md) (server).
