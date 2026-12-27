# Self-hosting Burrow

## Run with Docker

```sh
git clone https://github.com/panopticonism/burrow.git && cd burrow
cp .env.example .env      # set UID/GID (`id -u`, `id -g`); BURROW_PASSWORD is optional
mkdir notes backups       # so the folders are owned by you, not root
docker compose up -d
docker compose logs burrow   # with BURROW_PASSWORD empty, the generated password is printed here once
```

Open http://localhost:8080 and log in. The image is built `FROM scratch` and contains only the static binary.

To update, pull and rebuild; your notes and settings live in `notes/` and are untouched:

```sh
git pull && docker compose up -d --build
```

### Prebuilt image

Every release is also published as a ready-made image for x86_64 and arm64, so the server doesn't have to build anything: `ghcr.io/panopticonism/burrow` with tags `0.15.0` (exact), `0.15` (latest patch) and `latest`. To use it, replace `build: .` with the image in `docker-compose.yml`:

```yaml
services:
  burrow:
    image: ghcr.io/panopticonism/burrow:0.15   # instead of build: .
```

Then update with `docker compose pull && docker compose up -d`.

### Nightly backups

Burrow saves a copy of everything each night at 3:00 in `backups/`, next to `notes/`. A folder on another disk is better: make one that belongs to the `UID:GID` in `.env`, and set it there as `BURROW_BACKUP_DIR`.

```sh
sudo mkdir -p /mnt/disk2/burrow && sudo chown 1000:1000 /mnt/disk2/burrow
```

With your own compose file or a Portainer stack, it's one more volume:

```yaml
    volumes:
      - /mnt/disk2/burrow:/backups
```

The first copy is made right away. Burrow keeps one for each of the last 7 days and 4 weeks. **Settings → About** shows the last one and has **Back up now**; if a backup fails, you get a notice in your inbox. To turn backups off, remove the volume.

A copy is a compressed file like `burrow-2026-12-26-0300.tar.gz`. It isn't encrypted and holds private notes and working share links, so keep it somewhere safe.

### Back up and restore

To make a copy yourself, back up the whole `notes/` folder, including the hidden `notes/.burrow/`: it holds history, trash, share links, accounts and everyone's private notes (see **Storage layout**). Burrow can keep running meanwhile:

```sh
sudo tar -czpf burrow-backup.tar.gz notes
```

The archive holds private notes and working share links, so keep it somewhere safe. Keep a copy of `.env` too; a password set there isn't in `notes/`.

To restore it or a nightly copy, on the same server or a new one, unpack it where `docker-compose.yml` is, with Burrow stopped:

```sh
docker compose down
mv notes notes-old            # if there is one
sudo tar -xzpf burrow-backup.tar.gz
sudo chown -R 1000:1000 notes # the UID:GID in .env
docker compose up -d
```

Passwords, links and logins work as before.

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
| `BURROW_BACKUP_DIR` | `backups` next to the notes | Folder for [nightly backups](#nightly-backups). Without Docker, `off` turns them off. |
| `BURROW_FED_LOOPBACK` | `0` | Testing only: `1` lets two Burrows on the same machine connect to each other (see [Between Burrows](guide.md#between-burrows)). Real connections never go to this machine's own address. |
| `TZ` | `UTC` | Time zone for reminders of someone whose browser hasn't told Burrow theirs yet (for example `Europe/Oslo`). Everyone else's reminders follow the time zone of the browser they use Burrow in. |

Logins last 30 days, also across restarts and updates. Changing a password ends that account's other logins; to end everyone's, stop Burrow and delete `notes/.burrow/sessions.json`.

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
    ├── shares.json            # invites and links (passwords as salted hashes)
    ├── grants.json            # what's shared with each account
    ├── locks.json             # locked folders (passwords as salted hashes)
    ├── favorites/             # each account's favorites
    ├── inbox.json, reminders.json, push.json  # inboxes, reminders and notifications
    ├── users.json             # accounts, your profile and the sign-up switch
    ├── sessions.json          # logins (tokens as SHA-256 hashes)
    ├── mcp.json               # Claude connections (tokens as SHA-256 hashes)
    ├── peers.json             # connected Burrows and open invites
    ├── remote-shares.json     # links from connected Burrows added here
    ├── password               # only if generated
    └── migrations/            # originals saved by `migrate --apply`
```

Toggles are saved as `<details><summary>`, so most other markdown viewers show them too.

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
