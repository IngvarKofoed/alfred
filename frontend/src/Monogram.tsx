import type { CSSProperties } from 'react';
import { monogramHue } from './monogramHue';

export { monogramHue };

/** The agent's coloured initial. Decorative: the name always shows beside it. */
export function Monogram({ agent, size = 'md' }: { agent: { id: string; name: string }; size?: 'md' | 'sm' }) {
  const letter = [...agent.name.trim()][0]?.toUpperCase() ?? '?';
  return (
    <span className={size === 'sm' ? 'mono sm' : 'mono'} style={{ '--h': monogramHue(agent.id) } as CSSProperties} aria-hidden="true">
      {letter}
    </span>
  );
}
