# QuikPlay

A local, browser-based video player for folders of videos on your computer. No backend, no
upload, no account — everything runs on `localhost` and videos are read straight from disk
via the File System Access API.

## Requirements

- **Chrome or Edge on desktop** (the File System Access API isn't supported on Firefox/Safari).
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

## Features & Usage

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
- **Fullscreen**: Toggle fullscreen with `F` or the fullscreen button; controls auto-hide when idle.

### 4. Progress Autosave & Continue Watching
- Playback progress autosaves every 3 seconds and on pause, seek, end, or switching videos.
- Reopening a partially watched video prompts **Resume** or **Start Over**.
- When no video is active, the header displays a **Continue** bar for the most recently watched unfinished video.
- Video IDs are derived from file metadata (`name`, `size`, `lastModified`), so saved progress stays matched whether you open a subfolder directly or its parent folder.

## Keyboard Shortcuts

| Key             | Action                                           |
| --------------- | ------------------------------------------------ |
| `Space`         | Play / Pause (or Resume on the resume prompt)    |
| `←` / `Q` / `A` | Seek backward by the configured seek step (`10s` default) |
| `→` / `W` / `Z` | Seek forward by the configured seek step (`10s` default)  |
| `F`             | Toggle Fullscreen                                |
| `Esc`           | Close open popups, menus, or confirmation modal  |

Shortcuts are disabled while typing in input fields (such as the search bar).

## Where Your Data Lives

Everything is stored locally in your browser:

- **IndexedDB (`local-video-player`)** — video metadata, watch progress, cached thumbnails, and the saved root folder handle.
- **localStorage** — UI preferences (player size preset/width, global seek step, and global playback speed).

No video content ever leaves your machine.

## Project Structure

```text
src/
├── components/
│   ├── DeleteVideoModal/   Disk deletion confirmation modal
│   ├── FolderBrowser/      Breadcrumb navigation and subfolder cards
│   ├── FolderPicker/       Initial folder picker, permission prompt, and scan/empty states
│   ├── Header/             Top bar with folder button, search, Seek/Speed popups, Continue bar
│   ├── Logo/               App icon
│   ├── SearchBar/          Library search input
│   ├── SpeedPopup/         Shared stepped slider popups for playback speed & seek step
│   ├── VideoCard/          Thumbnail card, hover segment/scrub preview, and action menu
│   ├── VideoGrid/          Responsive video grid
│   └── VideoPlayer/        Main player, PiP mini-player, resume overlay, and timeline preview controls
├── hooks/                  useFolder, useVideoLibrary, useVideoPlayer, useVideoPreview, useVideoProgress
├── services/               fileSystem.ts, indexedDb.ts, thumbnail.ts, videoIdentifier.ts
├── types/                  Shared TypeScript types & supported extensions
├── utils/                  Time formatting helpers
├── App.tsx
├── index.css
└── main.tsx
```
