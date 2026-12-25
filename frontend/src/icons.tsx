// The mockup's stroke icons (docs/mockups/header-for-agents-1fcdb6/app.js). Decorative: aria-hidden.
import type { ReactNode } from 'react';

type IconProps = { className?: string; size?: number };

function icon(name: string, strokeWidth: number, paths: ReactNode, extra?: { linecap?: boolean; linejoin?: boolean }) {
  const Icon = ({ className, size }: IconProps) => (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap={extra?.linecap ? 'round' : undefined}
      strokeLinejoin={extra?.linejoin ? 'round' : undefined}
      aria-hidden="true"
      focusable="false"
    >
      {paths}
    </svg>
  );
  Icon.displayName = name;
  return Icon;
}

export const BackIcon = icon('BackIcon', 2.4, <path d="M15 5l-7 7 7 7" />, { linecap: true, linejoin: true });
export const ChevronIcon = icon('ChevronIcon', 2.4, <path d="M9 5l7 7-7 7" />, { linecap: true });
export const ChevronDownIcon = icon('ChevronDownIcon', 2.4, <path d="M6 9l6 6 6-6" />, { linecap: true });
export const ChatIcon = icon('ChatIcon', 1.8, <path d="M4 5h16v11H9l-5 4z" />, { linejoin: true });
export const TasksIcon = icon(
  'TasksIcon',
  1.8,
  <>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 7.5V12l3 2" />
  </>,
  { linecap: true },
);
export const MemoryIcon = icon(
  'MemoryIcon',
  1.8,
  <>
    <path d="M6 3h9l4 4v14H6z" />
    <path d="M9 11h7M9 15h7" />
  </>,
  { linejoin: true },
);
export const BrowserIcon = icon(
  'BrowserIcon',
  1.8,
  <>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18" />
  </>,
);
export const SettingsIcon = icon(
  'SettingsIcon',
  1.8,
  <>
    <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
    <circle cx="16" cy="7" r="2" />
    <circle cx="10" cy="17" r="2" />
  </>,
  { linecap: true },
);
export const ApprovalsIcon = icon(
  'ApprovalsIcon',
  1.8,
  <>
    <path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z" />
    <path d="M9 12l2 2 4-4" />
  </>,
  { linecap: true, linejoin: true },
);
export const CheckIcon = icon('CheckIcon', 2.6, <path d="M5 12l5 5 9-10" />, { linecap: true, linejoin: true });
export const CrossIcon = icon('CrossIcon', 2.6, <path d="M6 6l12 12M18 6L6 18" />, { linecap: true });
export const UsageIcon = icon('UsageIcon', 1.8, <path d="M5 20V11M12 20V4M19 20v-6" />, { linecap: true });
export const PlusIcon = icon('PlusIcon', 2, <path d="M12 5v14M5 12h14" />, { linecap: true });
export const LockIcon = icon(
  'LockIcon',
  1.8,
  <>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </>,
  { linejoin: true },
);

export const MicIcon = icon(
  'MicIcon',
  1.8,
  <>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </>,
  { linecap: true },
);
export const XIcon = icon('XIcon', 2.2, <path d="M6 6l12 12M18 6L6 18" />, { linecap: true });
