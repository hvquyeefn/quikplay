import { forwardRef } from 'react';

interface SearchBarProps {
  value: string;
  onChange: (value: string) => void;
}

export const SearchBar = forwardRef<HTMLInputElement, SearchBarProps>(function SearchBar(
  { value, onChange },
  ref,
) {
  return (
    <div className="relative w-full max-w-xs">
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500">
        🔍
      </span>
      <input
        ref={ref}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search videos..."
        className="w-full rounded-full border border-base-700 bg-base-800 py-2 pl-9 pr-3 text-sm text-neutral-200 placeholder:text-neutral-500 focus:border-accent focus:outline-none"
      />
    </div>
  );
});
