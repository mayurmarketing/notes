# Slate

A small, private, Obsidian-style notes app that runs as a static site and keeps your notes in **your own private GitHub repo**.

- The site carries no data. It is just the app.
- Notes are markdown files in a private repo (`notes-vault` by default), read and written straight from the browser with a personal access token you paste once per device.
- Nothing you write is published anywhere.

## What is in it

- Markdown notes in folders, with an editor and a reading view
- `[[wiki links]]`, backlinks and `![[embeds]]`
- Graph view of how notes connect
- Canvases for maps, trees and flowcharts (`.canvas` files)
- `#tags` and full-text search
- Works on phone (add to home screen) and desktop

## Setup

1. Open the site and paste a GitHub personal access token with the `repo` scope.
2. Set owner / repo / branch (defaults: `mayurmarketing`, `notes-vault`, `main`).
3. Connect. The token is kept in that browser's local storage only.

To use it on another device, open the same link and paste a token again.

## Notes

- Files are plain `.md` and `.canvas`, so they open in Obsidian too if you ever point Obsidian at the same repo.
- Saving is automatic with a short debounce. A conflict (same note edited on two devices at once) retries once, then reports the error.
