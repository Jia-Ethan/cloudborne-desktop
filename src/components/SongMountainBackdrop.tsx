export function SongMountainBackdrop({ className = '' }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 600 180"
      preserveAspectRatio="none"
      fill="none"
      aria-hidden
    >
      <path
        d="M0 132 Q85 88 175 118 T360 98 T520 122 L600 106 L600 180 L0 180 Z"
        fill="currentColor"
        opacity="0.28"
      />
      <path
        d="M0 148 Q120 102 240 134 T465 112 L600 138 L600 180 L0 180 Z"
        fill="currentColor"
        opacity="0.42"
      />
      <path
        d="M0 162 Q155 128 310 152 T600 140 L600 180 L0 180 Z"
        fill="currentColor"
        opacity="0.58"
      />
    </svg>
  );
}
