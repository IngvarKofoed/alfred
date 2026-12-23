# Workspace files: images in chat and a file browser

An agent with a computer can now show an image from its workspace in its answer (`workspace_show`), and the user can browse, open and download workspace files from a Files dialog in the Computer section. Shown images are copied into Postgres (`shown_files`), so they stay in the chat after a Reset, a deleted workspace or a stopped computer. Spec: `docs/specs/2026-12-23-workspace-files.md`.

## Detail
- **Nothing an agent writes makes the page load from outside.** Markdown images still render as links. The only images loaded are `/api/agents/:id/shown/:fileId`, which serves only what `workspace_show` stored, for that agent.
- **File responses never run scripts.**
  - Content types come from an extension allowlist and are never sniffed (`nosniff`).
  - HTML is always `text/plain`; SVG is `image/svg+xml`, but every response has `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and `Cross-Origin-Resource-Policy: same-origin`.
  - Anything that isn't an image or text downloads as an attachment.
- **`workspace_show` is `read`-level, chat only (not task runs), and checks the workspace lock** like `workspace_list` and `workspace_read`, as decided in review. The model gets the image's size and `fileId`, never its content, but sizes and errors are facts about the files: in a locked workspace, showing makes the rest of the answer private.
- **Raster images are checked by their header** (PNG, GIF, the three WebP variants, JPEG by scanning to SOF), so a renamed file can't pass. SVG must start with `<svg` or `<?xml`.
  - Caps: 10 MB per image, 2 MB per SVG. There's no total limit, by the user's choice; images go when the agent is deleted.
- **The browser needs a running computer** (`runningClient`), so it never creates a temporary container per click.
- **Text previews go through execd `files/read`**, so at most 200,000 characters are fetched. Files without an extension are tried as text, using the NUL check.
- **Downloads stream** through a separate execd client method: connect 10 s, headers 30 s, a 120 s idle limit between chunks, and no total deadline. The request upstream is aborted when the browser leaves.
- **execd `POST /files/raw`** follows symlinks only to targets inside the workspace, and refuses anything but regular files, so a FIFO can't hang it.
- **Verified:**
  - 239 backend and 39 execd tests pass.
  - Live on a scratch database with Gemini 4 Hydrogen:
    - a real matplotlib chart was shown and stored byte-exact, and was still served after Delete workspace;
    - the browse and text routes worked, including the 200,000-character cut, binary detection, and paths outside the workspace refused;
    - the headers for SVG, HTML, zip and download were checked;
    - 10 MB and non-image files were refused, and an SVG was shown.
- **Not verified:**
  - the Files dialog and the chat image in a real browser;
  - that a browser runs no script when it opens an SVG's URL directly (only the headers were checked);
  - a real Postgres for the `bytea` column (PGlite only).
- **The image needs a rebuild for `files/raw`:** `sudo scripts/build-image.sh` from the checkout that has the change. A build from an unchanged checkout reuses the cached image.
