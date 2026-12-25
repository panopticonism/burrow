# Developing Burrow

```sh
cargo clippy --all-targets -- -D warnings           # lint, no warnings allowed
cargo test                                          # server tests
for t in tests/*.test.mjs; do node "$t"; done       # frontend tests, no dependencies
cargo build && for t in tests/{server,browser}/*.test.mjs; do node "$t"; done   # backups, and the app in headless Chrome
```

CI runs all four plus a Docker build on every push and pull request. Pushing a `v*` tag publishes the image to GHCR (`.github/workflows/release.yml`); it can also be run by hand for an existing tag.

- The browser tests (`tests/browser/`) start Burrow on a scratch folder, use it with real clicks and keys and check the files on disk. They need Node 22 and Chrome; `CHROME` and `BURROW_BIN` point at other binaries, and `SHOTS=folder` keeps the screenshots. `BROWSER=webkit` runs them in Safari's engine instead; the top of `tests/browser/webkit.mjs` says how to install it.
- For local work, `cargo build --profile fast` rebuilds in about a second after a change (no whole-program optimisation; the binary is ~0.4 MB larger). `cargo build --release`, used for releases and the Docker image, takes ~30 s because it optimises the whole program.
- The server (`src/`) is axum on tokio, with no database.
- The frontend (`web/`) is plain JavaScript modules with no build step, built into the binary at compile time, so rebuild after editing `web/`.
- Mermaid is vendored at `web/vendor/mermaid.min.js.gz` (v11.4.1) and KaTeX at `web/vendor/katex/` (v0.19.1, MIT). Each is only downloaded by pages that use it.

## Icons

The icons in `web/icons/` are all made from one master, `web/icons/icon.svg`. After changing it, regenerate the rest (favicons, the iOS touch icon, the manifest's regular and maskable icons, the pinned-tab mask) with headless Chrome, then rebuild:

```sh
node scripts/icons.mjs      # CHROME=/path/to/chrome if it isn't in the usual place
```

## Licences

`THIRD-PARTY-RUST.md` holds the licence texts of the Rust crates in the binary. Regenerate it after changing `Cargo.lock`:

```sh
node scripts/licenses.mjs
```
