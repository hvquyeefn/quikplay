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
    <div className="relative min-w-0 flex-1 sm:w-56 sm:flex-initial md:w-64">
      <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-neutral-500">
        🔍
      </span>
      <input
        ref={ref}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search videos..."
        className="w-full min-w-0 rounded-full border border-base-700 bg-base-800 py-1.5 pl-7 pr-2.5 text-xs text-neutral-200 placeholder:text-neutral-500 focus:border-neutral-100 focus:outline-none sm:pl-8 sm:pr-3"
      />
    </div>
  );
});
