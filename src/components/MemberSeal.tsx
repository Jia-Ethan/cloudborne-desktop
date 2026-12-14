import { normalizeTierCode } from '../membership';

export function MemberSeal({
  tier,
  label,
  size = 'sm',
  variant = 'card',
  className = '',
}: {
  tier?: string | null;
  label: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  variant?: 'card' | 'paper';
  className?: string;
}) {
  const code = normalizeTierCode(tier);
  return (
    <span
      className={`cb-seal cb-seal--${size} ${variant === 'paper' ? 'cb-seal--paper' : ''} ${className}`}
      data-tier={code}
      aria-hidden
    >
      {label}
    </span>
  );
}
