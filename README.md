# QuikPlay

A local, browser-based video player for folders of videos on your computer. No backend, no
upload, no account — everything runs on `localhost` and videos are read straight from disk
via the File System Access API.

![QuikPlay UI Overview](docs/images/ui-overview.jpg)

## Requirements

- **Chrome or Edge on desktop** for direct local folder access via the File System Access API.
- **iPhone / iPad / other devices on the same Wi-Fi**: Supported via built-in LAN streaming mode (reads the shared folder and `.quikplay-db.json` from the host MacBook).
- Node.js 18+.

## Setup

```bash
npm install
npm run dev
```

Then open:

```
http://localhost:6969
```

For a production build and local preview (also served on port `6969`):

```bash
npm run build
npm run preview
```

### Watch on iPhone (Same Wi-Fi)

1. Start `npm run dev` or `npm run preview` on your MacBook (the server listens on all LAN interfaces on port `6969`).
2. Click **Wi-Fi** in the QuikPlay header on your MacBook to view the LAN URLs (e.g. `http://192.168.x.x:6969` or `http://<macbook-name>.local:6969`) and confirm the shared folder.
3. Open that URL in Safari on your iPhone (connected to the same Wi-Fi). Videos stream over HTTP with byte-range seeking, and watch progress, saved subtitles, and settings sync with `.quikplay-db.json` on your MacBook.

## Features & Usage

![QuikPlay Key Features — Hover Preview, Custom Seek & Speed, Auto Mini-Player](docs/images/features-overview.jpg)

### 1. Folder Library & Navigation
- Click **Choose Video Folder** to grant read access and recursively scan a folder for videos and subfolders.
- On reopening the app, click **Allow Access** to re-grant permission to your saved folder, or **Choose Folder Again** to pick a different one.
- Browse nested directories using the **subfolder grid**, **breadcrumb bar** (`← Back`, folder path), and quick **sibling folder pills**.
- Use the header **search bar** to filter folders and videos in the current view.

Supported extensions: `.mp4`, `.webm`, `.mkv`, `.mov`, `.m4v`, `.avi` (actual playback depends on your browser's codec support).

### 2. Video Cards & Hover Previews
- Thumbnails are generated locally (captured at `30s`, or `5%` for videos `≤ 30s`) and cached for fast reloads.
- Hover over a video card to launch a muted **preview**: longer videos cycle through 5 highlight segments (`10%`, `30%`, `50%`, `70%`, `90%`), while shorter clips loop. Move your cursor across the card's bottom bar to scrub through the preview timeline.
- Use the card menu (`⋯`) to **Play video**, **Mark as watched / Unmark watched**, **Reset progress**, or **Delete video** (permanently deletes the file from disk after confirmation, requesting write permission if needed).

### 3. Player, Sizing, Speed & Mini-Player (PiP)
- **Player size**: Open the player's options (`⚙`) menu to switch between `Small` (`480px`), `Medium` (`720px`), `Large` (`960px`), `Full width`, or `Custom` (`320px–1400px` by dragging the right edge of the player).
- **Timeline preview**: Hover or drag along the player seek bar to see a live frame preview at that timestamp.
- **Seek step**: Configure the global seek step (`5s–45s` in `2.5s` increments; presets `5s`, `10s`, `15s`, `20s`, `30s`; default `10s`) from **Seek** in the header.
- **Playback speed**: Set a global speed (`0.25x–4.00x` in `0.05x` steps; presets `1x`, `1.25x`, `1.5x`, `2x`, `3x`) from **Speed** in the header, or override speed per video inside the player's options (`⚙`) menu.
- **Pinned mini-player (PiP)**: Dock the player to the bottom-left corner manually via the PiP button, or let it activate automatically when playing and scrolling past `25%` of the video height. Drag the top, right, or corner handles to resize while preserving aspect ratio.
- **Fullscreen**: Toggle fullscreen with `F` (or your custom fullscreen shortcut) or the fullscreen button; controls auto-hide when idle.

### 4. Progress Autosave & Continue Watching
- Playback progress autosaves every 3 seconds and on pause, seek, end, or switching videos.
- Reopening a partially watched video prompts **Resume** or **Start Over**.
- When no video is active, the header displays a **Continue** bar for the most recently watched unfinished video.
- Video IDs are derived from file metadata (`name`, `size`, `lastModified`), so saved progress stays matched whether you open a subfolder directly or its parent folder.

## Keyboard Shortcuts

All shortcuts can be customized, toggled on/off, or reset to defaults from the **Shortcuts** button in the header (`#/shortcuts`). Conflict detection warns when assigning a key already bound to another action, and reserved browser keys (`Esc`, `Tab`) cannot be bound.

### Default Shortcuts

| Default Key(s)    | Action                   | Description                                                      |
| ----------------- | ------------------------ | ---------------------------------------------------------------- |
| `Space`           | Play / Pause             | Toggle playback or resume on the resume prompt                   |
| `←` / `Q` / `A`   | Seek backward            | Jump backward by the configured seek step (`10s` default)        |
| `→` / `W` / `Z`   | Seek forward             | Jump forward by the configured seek step (`10s` default)         |
| `0`               | Restart video            | Jump back to `0:00` of the current video                         |
| `F`               | Toggle fullscreen        | Enter or exit fullscreen mode for the active player              |
| `P`               | Toggle mini-player (PiP) | Pin or unpin the floating mini-player                            |
| `[`               | Decrease speed           | Slow down global playback speed by `0.25x`                      |
| `]`               | Increase speed           | Speed up global playback speed by `0.25x`                        |
| `\`               | Reset speed to `1.00x`   | Restore normal `1.00x` playback speed                            |
| `/`               | Focus search bar         | Jump cursor to the library search input                          |
| `Esc`             | Close / Cancel           | Close open popups, menus, confirmation modals, or key recording  |

Player shortcut hints on control tooltips update automatically to match your active bindings. Shortcuts are disabled while typing in input fields, editing shortcuts, or confirming a deletion.

## Where Your Data Lives

Everything is stored locally in your browser:

- **IndexedDB (`local-video-player`)** — video metadata, watch progress, cached thumbnails, and the saved root folder handle.
- **localStorage** — UI preferences (player size preset/width, global seek step, global playback speed, and custom keyboard shortcut bindings).

No video content ever leaves your machine.

## Project Structure

```text
src/
├── components/
│   ├── DeleteVideoModal/   Disk deletion confirmation modal
│   ├── FolderBrowser/      Breadcrumb navigation and subfolder cards
│   ├── FolderPicker/       Initial folder picker, permission prompt, and scan/empty states
│   ├── Header/             Top bar with folder button, search, Seek/Speed popups, Shortcuts button, Continue bar
│   ├── Logo/               App icon
│   ├── SearchBar/          Library search input
│   ├── ShortcutsPage/      Customizable keyboard shortcuts manager (#/shortcuts)
│   ├── SpeedPopup/         Shared stepped slider popups for playback speed & seek step
│   ├── VideoCard/          Thumbnail card, hover segment/scrub preview, and action menu
│   ├── VideoGrid/          Responsive video grid
│   └── VideoPlayer/        Main player, PiP mini-player, resume overlay, and timeline preview controls
├── hooks/                  useFolder, useVideoLibrary, useVideoPlayer, useVideoPreview, useVideoProgress
├── services/               fileSystem.ts, indexedDb.ts, thumbnail.ts, videoIdentifier.ts
├── types/                  Shared TypeScript types (video.ts, shortcuts.ts) & supported extensions
├── utils/                  Time formatting (format.ts) and shortcut helpers (shortcuts.ts)
├── App.tsx
├── index.css
└── main.tsx
```
