import { forwardRef } from 'react';
import { SearchBar } from '../SearchBar/SearchBar';
import type { LibraryVideo, SortOption } from '../../types/video';
import { formatTime } from '../../utils/format';

interface HeaderProps {
  folderName: string | null;
  onChooseFolder: () => void;
  includeSubfolders: boolean;
  onIncludeSubfoldersChange: (value: boolean) => void;
  search: string;
  onSearchChange: (value: string) => void;
  sort: SortOption;
  onSortChange: (value: SortOption) => void;
  continueWatching: LibraryVideo | undefined;
  onContinueWatching: (video: LibraryVideo) => void;
}

const SORT_OPTIONS: { label: string; value: SortOption }[] = [
  { label: 'Name', value: 'name-asc' },
  { label: 'Name Z-A', value: 'name-desc' },
  { label: 'Recently Added', value: 'recently-added' },
  { label: 'Recently Played', value: 'recently-played' },
  { label: 'Duration', value: 'duration' },
  { label: 'Progress', value: 'progress' },
];

export const Header = forwardRef<HTMLInputElement, HeaderProps>(function Header(
  {
    folderName,
    onChooseFolder,
    includeSubfolders,
    onIncludeSubfoldersChange,
    search,
    onSearchChange,
    sort,
    onSortChange,
    continueWatching,
    onContinueWatching,
  },
  searchRef,
) {
  return (
    <header className="sticky top-0 z-20 border-b border-base-800 bg-base-950/95 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h1 className="text-base font-semibold tracking-tight text-neutral-100">
              Local Video Player
            </h1>
            {folderName && (
              <span className="hidden rounded-full bg-base-800 px-2.5 py-1 text-xs text-neutral-400 sm:inline">
                📁 {folderName}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label className="hidden items-center gap-1.5 text-xs text-neutral-400 sm:flex">
              <input
                type="checkbox"
                checked={includeSubfolders}
                onChange={(e) => onIncludeSubfoldersChange(e.target.checked)}
                className="accent-accent"
              />
              Include subfolders
            </label>
            <button
              onClick={onChooseFolder}
              className="rounded-full border border-base-600 px-4 py-1.5 text-xs font-medium text-neutral-200 transition hover:bg-base-800"
            >
              Choose Folder
            </button>
          </div>
        </div>

        {continueWatching && (
          <button
            onClick={() => onContinueWatching(continueWatching)}
            className="flex items-center justify-between gap-3 rounded-card border border-base-700 bg-base-900 px-3 py-2 text-left transition hover:border-accent/60"
          >
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-wide text-neutral-500">
                Continue Watching
              </p>
              <p className="truncate text-sm text-neutral-200">{continueWatching.name}</p>
              <p className="text-[11px] text-neutral-500">
                {Math.round(continueWatching.progress?.progress ?? 0)}% watched ·{' '}
                {formatTime(continueWatching.progress?.currentTime ?? 0)} of{' '}
                {formatTime(continueWatching.progress?.duration ?? 0)}
              </p>
            </div>
            <span className="shrink-0 rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white">
              Continue
            </span>
          </button>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <SearchBar ref={searchRef} value={search} onChange={onSearchChange} />
          <select
            value={sort}
            onChange={(e) => onSortChange(e.target.value as SortOption)}
            className="rounded-full border border-base-700 bg-base-800 px-3 py-2 text-xs text-neutral-200 focus:border-accent focus:outline-none"
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                Sort: {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </header>
  );
});
