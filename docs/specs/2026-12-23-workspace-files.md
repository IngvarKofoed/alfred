# Workspace files: a file browser and images in chat

Two ways to see what an agent made on its computer. A **Files** dialog in the Computer section lets you browse the workspace and open or download any file. A new `workspace_show` tool lets the agent put an image from its workspace into its answer. The image is copied into Postgres when it's shown, so it stays in the chat after a Reset or a delete. Both are served by Alfred's own backend with fixed content types and locked-down headers. Nothing an agent writes makes the page load anything from outside. Builds on [agent computers](2026-12-23-agent-computers.md).

## Outcome

**What you get:**

- When the agent makes a chart or picture and shows it, the image appears in its answer, under a "Showed `chart.png`" row. It stays there after a reload, a Reset or a deleted workspace.
- A **Files** button in the Computer section opens a browser of `/workspace`: folders open, images and text files display, and any file can be downloaded.

**How to verify:**

- Ask an agent with a computer to "make a bar chart of 3, 5, 2 with matplotlib and show it". The chart appears in the answer. Reload the page and it's still there. Delete the workspace in settings and it's still there.
- Open Files, go into a folder and click a `.png`, a `.py` and a `.zip`: the image displays, the code shows as plain text, and the zip downloads.
- Write an `.svg` or `.html` file containing a script that would show an alert, then open it from Files and open the chat image's URL in its own tab. No script runs.
- Ask the agent to show a 20 MB image, or a `.txt` file: it gets an error saying the file is too big or not an image, and nothing appears.

## Key decisions

- **Images in chat are copies, not links** (new). `workspace_show` reads the file once through execd and stores its bytes in a new `shown_files` table. The chat shows the image as it was when the agent showed it, even if the file later changes or goes away, and even when the computer is off. A link to the live file would break after a Reset or delete, and could quietly show different content later.
- **The image rides on the activity row** (extends). The tool's `computer` activity row (label "Showed", detail the path) gets a `fileId`. The frontend draws the image under the row. Rows are already stored in the message's parts, so the image survives a reload with no new message mechanism.
- **Content types come from the extension, from a short allowlist** (new). Images: `.png`, `.jpg`/`.jpeg`, `.gif`, `.webp` and `.svg`. Text: a fixed list (`.txt`, `.md`, `.csv`, `.json`, `.py`, `.js`, `.ts`, `.sh`, `.log`, `.yaml`, `.toml`, `.html`, …) sent as `text/plain`. Everything else is `application/octet-stream` and downloads. Never sniffed: `X-Content-Type-Options: nosniff`.
- **SVG and HTML can't run scripts** (new). HTML is only ever `text/plain`. Every file response carries `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`. An SVG shown through `<img>` runs no script and loads nothing anyway. The header covers opening its URL in a tab, where the browser would otherwise render it as a document.
- **Showing isn't reading** (new). `workspace_show` is `read`-level. The model gets back only `{ shown: path, fileId, width, height }`, never the content, so it doesn't count as untrusted content and needs no approval. The image goes to you, not to any outside address. It does check the workspace lock, as `workspace_list` and `workspace_read` do: the width, the height and its errors are facts about the files. In a locked workspace, showing works, and the rest of that answer counts as private.
- **A raw-bytes route in execd** (extends). `POST /files/raw {path}` streams a regular file, resolved as `files/read` resolves paths. The backend pipes it on, with a cap per caller (below). The existing `files/list` serves the browser.
- **The browser needs a running computer** (new). Files lists and opens only while the computer is running. Off, the dialog says to turn it on. The off-computer temporary container that Unlock uses would mean a container per click. Images in chat need no computer: they come from Postgres.

## Goals

- See generated images where you asked for them.
- Get any file out of the workspace without a shell.

## Non-goals

- The model seeing images (sending pictures to the model as input). It shows; it doesn't look.
- Showing in task runs. Task runs don't post into the chat; `notify_user` stays text only.
- Uploading files into the workspace, or editing, renaming or deleting them from the browser.
- Rendering HTML pages, notebooks, PDFs or video. Those download.
- Thumbnails, galleries, or any limit on stored images in total. They're kept for as long as the agent exists, and deleting the agent deletes them; a total limit can follow if the database grows.

## Design

### `workspace_show` (backend, `computer/tools.ts`)

- **Input:** `{ path, caption? }`. The caption is at most 200 characters and shown under the image as plain text.
- **What it does:**
  - Checks the path, and that the extension is on the image allowlist. Otherwise it returns an error naming the allowed types.
  - Reads the file through execd `files/raw`, stopping at **10 MB**. A bigger file returns "too big to show (max 10 MB); make a smaller image".
  - Raster images: reads the width and height from the header with no image library: PNG, GIF and WebP (its three variants) from fixed offsets, JPEG by scanning to the SOF marker. A file whose header doesn't match its extension is refused, so a renamed file can't pass as an image.
  - SVG: has to be UTF-8 text starting, after an optional BOM and whitespace, with `<svg` or `<?xml`, and be at most 2 MB. Width and height are left out.
  - Inserts a `shown_files` row: `id`, `agentId` (cascade delete), `path`, `mime`, `size`, `width`, `height`, `caption`, `bytes` (bytea) and `createdAt`.
  - Returns `{ shown: path, fileId, width, height }` to the model, with a note that the user now sees the image. The row is built from the tool's output, as every workspace row is (`workspaceActivity` in `activity.ts`), so `fileId` travels there. The model knowing it is harmless: markdown images are never loaded, and the route serves only stored rows.
- **When it's offered:** with the other workspace tools, in chat only. Risk level `read`. It runs `checkLock` (in a locked workspace it sets `privateSeen` before running) but no taint step, since it writes nothing.
- **Activity row:** `{ kind: 'computer', label: 'Showed', detail: path, fileId, caption }`. `workspace_show` joins `WORKSPACE_TOOLS`, and `Showed` the row labels. It isn't an untrusted-content tool.

### File routes (backend, `server.ts`)

- `GET /api/agents/:id/shown/:fileId` serves a `shown_files` row: its stored `mime`, `Cache-Control: private, max-age=31536000, immutable`, and the security headers above. A 404 if the row doesn't belong to this agent.
- `GET /api/agents/:id/computer/files?path=` lists a directory through execd `files/list`. This route and the next return 409 when the computer isn't running.
- `GET /api/agents/:id/computer/file?path=&download=1` streams a file through execd `files/raw`.
  - The type comes from the allowlist. `Content-Disposition: attachment` for downloads and for anything that isn't an image or text.
  - Always sent: `Cache-Control: no-store` and the security headers.
  - No size cap on downloads; the stream ends when the file does. It uses a separate streaming method on the execd client, with a connect and headers timeout but no total deadline (the buffered `call()` has a 60 s deadline), and the upstream request is aborted when the browser disconnects.
- Security headers on all three: `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`.

### execd (`agent/execd/files.ts`, `server.ts`)

`POST /files/raw {path}` resolves the path as `files/read` does (symlinks followed, the result must be inside the root), then streams the bytes as `application/octet-stream` with `Content-Length`. Anything that isn't a regular file (a directory, a FIFO, a socket) or doesn't exist returns 400, so a FIFO can't hang the stream.

### Frontend

- **In chat (`AnswerParts.tsx`):** an activity row with a `fileId` draws `<img src="/api/agents/<id>/shown/<fileId>" loading="lazy">` under it, at most the answer's width and 480 px high, with the caption below. Clicking the image opens its URL in a new tab.
- **The file browser (`Computer.tsx`):** a **Files** button, shown while the computer is running, opens a `<dialog>` that:
  - shows a breadcrumb path, then folders first, then files with their size and time, and says so when `files/list` cut the listing at 1,000 entries;
  - opens images as `<img>`, and text as `<pre>` from `GET …/computer/file?path=&text=1`, which the backend serves from execd `files/read` (at most 200,000 characters, streamed UTF-8 decoding, and its NUL-in-the-first-8-KB check). When the preview is cut, the dialog says "Showing the first 200,000 characters; download for the rest". A file without an extension (`Makefile`, `Dockerfile`) is tried as text the same way, and one that turns out binary downloads. Unknown extensions download;
  - has a Download button for every file, and downloads anything else straight away.

The markdown rule doesn't change: images in answer text are still shown as links and never loaded. The only images Alfred loads come from `/api/agents/:id/shown/`, which serves only what `workspace_show` stored.

### Docs

- `docs/MVP.md` gets two bullets under Agent computers.
- ARCHITECTURE §3 gets a line on the file routes, and §5 notes that `workspace_show` is `read` and returns no content to the model.
- The tool description tells the agent to use `workspace_show` when it has made an image the user should see.

## Alternatives considered

- **Link to the live file in chat.** Simpler, with no table, but it breaks after a Reset and needs the computer running. Rejected.
- **Read the volume through Docker's archive endpoint** instead of execd. It avoids an execd route, but needs tar parsing and a container anyway. Rejected.
- **Use the temporary container for the browser when off.** It's consistent with Unlock, but means a container per request. Rejected for now.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 1 chunk.** The lead builds the backend: execd `files/raw`, `shown_files` and its migration, `workspace_show`, the three routes and their tests. It settles the route shapes and the `fileId` on the row first.
- **Then a Sonnet 5.5 subagent** builds the frontend (`AnswerParts.tsx`, `Computer.tsx`, `api.ts`, styles) against those shapes, in parallel with the lead's tests.
- **Opus 5.5 lead.** The header and allowlist rules are the security surface, and they sit in the backend.
