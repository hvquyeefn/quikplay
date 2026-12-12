interface LogoProps {
  className?: string;
}

export function Logo({ className = 'h-6 w-6' }: LogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 100 100"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M47 12a36 36 0 1 0 0 72 36 36 0 1 0 0-72Zm0 13a23 23 0 1 1 0 46 23 23 0 1 1 0-46Z"
      />
      <polygon points="51,63 69,63 86,84 68,84" />
      <polygon points="40,33 40,63 64,48" />
    </svg>
  );
}
