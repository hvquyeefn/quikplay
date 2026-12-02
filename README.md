# Local Video Player

A local, browser-based video player for a folder of videos on your computer. No backend, no
upload, no account — everything runs on `localhost` and videos are streamed straight from disk
via the File System Access API.

## Requirements

- **Chrome or Edge on desktop** (the File System Access API isn't supported on Firefox/Safari yet).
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

## How to use

1. Click **Choose Video Folder** and pick a folder containing your videos.
2. Click a video in the grid to start playing it. The player sits centered above the list.
3. Use the toolbar to resize the player (Small / Medium / Large / Full width / Custom — drag the
   right edge of the player), search, and sort the list.
4. Close or reload the page whenever — progress autosaves every few seconds and on
   pause/seek. Next time you open a video you'll be asked to resume or start over.
5. On reopening the app, if the browser needs permission to be re-granted for the saved folder,
   click **Allow Access** (or **Choose Folder Again** if it was moved/deleted).

Supported formats: `.mp4`, `.webm`, `.mkv`, `.mov`, `.m4v`, `.avi` (playback depends on your
browser's codec support — unsupported files will simply fail to play).

## Keyboard shortcuts

| Key             | Action        |
| --------------- | ------------- |
| `Space`         | Play / Pause  |
| `←` / `Q` / `A` | Seek -10s      |
| `→` / `W` / `Z` | Seek +10s      |
| `↑`             | Volume +      |
| `↓`       | Volume -      |
| `M`       | Mute          |
| `F`       | Fullscreen    |

Shortcuts are disabled while typing in the search box.

## Where your data lives

Everything is stored locally in the browser:

- **IndexedDB** — video metadata, watch progress, cached thumbnails, and the saved folder handle.
- **localStorage** — small UI preferences (player size, include-subfolders toggle).

No video content ever leaves your machine.

## Project structure

```
src/
├── components/     UI components (player, controls, grid, card, header, folder picker...)
├── hooks/          useFolder, useVideoLibrary, useVideoPlayer, useVideoProgress
├── services/       indexedDb.ts, fileSystem.ts, thumbnail.ts, videoIdentifier.ts
├── types/          shared TypeScript types
├── utils/          formatting helpers
├── App.tsx
└── main.tsx
```
