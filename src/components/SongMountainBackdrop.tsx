export function SongMountainBackdrop({ className = '' }: { className?: string }) {
  return (
    <div className={`cb-mountain ${className}`} aria-hidden>
      <svg
        className="cb-mountain__layer cb-mountain__layer--far"
        viewBox="0 0 680 180"
        preserveAspectRatio="none"
        fill="none"
      >
        <path
          d="M0 180V116C64 88 124 72 192 94C262 116 322 46 410 30C492 15 568 58 680 34V180H0Z"
          fill="currentColor"
          fillOpacity="0.09"
        />
      </svg>
      <svg
        className="cb-mountain__layer cb-mountain__layer--mid"
        viewBox="0 0 680 180"
        preserveAspectRatio="none"
        fill="none"
      >
        <path
          d="M0 180V136C86 112 162 96 248 120C336 144 416 74 514 66C578 60 632 82 680 72V180H0Z"
          fill="currentColor"
          fillOpacity="0.13"
        />
      </svg>
      <svg
        className="cb-mountain__layer cb-mountain__layer--near"
        viewBox="0 0 680 180"
        preserveAspectRatio="none"
        fill="none"
      >
        <path
          d="M0 180V154C108 134 202 126 306 144C398 160 484 114 580 108C624 105 654 114 680 110V180H0Z"
          fill="currentColor"
          fillOpacity="0.17"
        />
      </svg>
    </div>
  );
}
