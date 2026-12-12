import type { FolderBreadcrumb } from '../../hooks/useVideoLibrary';
import { getParentPath } from '../../services/fileSystem';
import type { LibraryFolder } from '../../types/video';

interface FolderBreadcrumbsProps {
  breadcrumbs: FolderBreadcrumb[];
  currentFolderPath: string;
  siblingFolders: LibraryFolder[];
  onNavigate: (path: string) => void;
}

export function FolderBreadcrumbs({
  breadcrumbs,
  currentFolderPath,
  siblingFolders,
  onNavigate,
}: FolderBreadcrumbsProps) {
  const parentPath = getParentPath(currentFolderPath);

  return (
    <div className="mb-4 rounded-card border border-base-800 bg-base-900/70">
      <nav aria-label="Folder path" className="flex flex-wrap items-center gap-1.5 px-3 py-2 text-xs">
        {currentFolderPath !== '' && (
          <button
            type="button"
            onClick={() => onNavigate(parentPath)}
            className="mr-1 rounded-md border border-base-700 bg-base-800 px-2 py-1 text-neutral-200 transition hover:border-base-600 hover:bg-base-700"
            title="Go to parent folder"
          >
            ← Back
          </button>
        )}

        {breadcrumbs.map((crumb, index) => {
          const isLast = index === breadcrumbs.length - 1;
          return (
            <div key={crumb.path || 'root'} className="flex items-center gap-1.5">
              {index > 0 && <span className="text-neutral-600">/</span>}
              {isLast ? (
                <span className="flex items-center gap-1 font-medium text-neutral-100">
                  {index === 0 && <span aria-hidden="true">📁</span>}
                  <span>{crumb.name}</span>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onNavigate(crumb.path)}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-neutral-400 transition hover:bg-base-800 hover:text-neutral-100"
                >
                  {index === 0 && <span aria-hidden="true">📁</span>}
                  <span>{crumb.name}</span>
                </button>
              )}
            </div>
          );
        })}
      </nav>

      {siblingFolders.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-base-800/80 px-3 py-2">
          <span className="mr-1 text-[11px] font-medium uppercase tracking-wide text-neutral-500">
            Folders:
          </span>
          {siblingFolders.map((folder) => {
            const isCurrent = folder.relativePath === currentFolderPath;
            return (
              <button
                key={folder.relativePath}
                type="button"
                onClick={() => onNavigate(folder.relativePath)}
                aria-current={isCurrent ? 'location' : undefined}
                title={folder.relativePath}
                className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                  isCurrent
                    ? 'border-neutral-100 bg-white/15 font-medium text-white'
                    : 'border-base-700 bg-base-800/80 text-neutral-300 hover:border-neutral-100/60 hover:bg-base-800 hover:text-white'
                }`}
              >
                <span aria-hidden="true">📁</span>
                <span className="max-w-[180px] truncate">{folder.name}</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                    isCurrent ? 'bg-neutral-100/25 text-neutral-100' : 'bg-base-900/80 text-neutral-400'
                  }`}
                >
                  {folder.totalVideoCount}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface FolderGridProps {
  folders: LibraryFolder[];
  onOpenFolder: (relativePath: string) => void;
}

export function FolderGrid({ folders, onOpenFolder }: FolderGridProps) {
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
      {folders.map((folder) => {
        const videoLabel = `${folder.totalVideoCount} ${folder.totalVideoCount === 1 ? 'video' : 'videos'}`;
        const subfolderLabel =
          folder.subfolderCount > 0
            ? ` · ${folder.subfolderCount} ${folder.subfolderCount === 1 ? 'folder' : 'folders'}`
            : '';

        return (
          <button
            key={folder.relativePath}
            type="button"
            onClick={() => onOpenFolder(folder.relativePath)}
            title={folder.relativePath}
            className="group flex items-center gap-3 rounded-card border border-base-800 bg-base-900 p-2.5 text-left transition hover:border-neutral-100/60 hover:bg-base-800"
          >
            <div className="relative flex h-10 w-16 shrink-0 items-center justify-center overflow-hidden rounded bg-base-800">
              {folder.previewThumbnailUrl ? (
                <>
                  <img
                    src={folder.previewThumbnailUrl}
                    alt=""
                    className="h-full w-full object-cover opacity-85 transition group-hover:opacity-100"
                    draggable={false}
                  />
                  <span className="absolute bottom-0.5 left-0.5 rounded bg-black/75 px-1 text-[10px] leading-tight">
                    📁
                  </span>
                </>
              ) : (
                <span className="text-xl" aria-hidden="true">
                  📁
                </span>
              )}
            </div>

            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-neutral-200 group-hover:text-white">
                {folder.name}
              </p>
              <p className="mt-0.5 truncate text-[11px] text-neutral-500">
                {videoLabel}
                {subfolderLabel}
              </p>
            </div>

            <span
              className="shrink-0 text-base text-neutral-600 transition group-hover:translate-x-0.5 group-hover:text-neutral-300"
              aria-hidden="true"
            >
              ›
            </span>
          </button>
        );
      })}
    </div>
  );
}
