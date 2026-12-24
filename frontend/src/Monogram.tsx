import type { CSSProperties } from 'react';
import { agentIcon } from './agentIcons';
import { monogramHue } from './monogramHue';

export { monogramHue };

export type MonogramAgent = { id: string; name: string; icon?: string | null; hue?: number | null };

/**
 * The agent's tile: its chosen Lucide icon, or its coloured initial, on its chosen hue or one hashed
 * from the id (docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md). Decorative: the
 * name always shows beside it. `neutral` is for an agent not created yet, which has no id to hash.
 */
export function Monogram({ agent, size = 'md', neutral = false }: { agent: MonogramAgent; size?: 'xs' | 'sm' | 'md' | 'lg'; neutral?: boolean }) {
  const letter = [...agent.name.trim()][0]?.toUpperCase() ?? '?';
  const Icon = agentIcon(agent.icon);
  const muted = neutral && agent.hue == null;
  const className = ['mono', size !== 'md' && size, muted && 'neutral'].filter(Boolean).join(' ');
  return (
    <span className={className} style={muted ? undefined : ({ '--h': agent.hue ?? monogramHue(agent.id) } as CSSProperties)} aria-hidden="true">
      {Icon ? <Icon strokeWidth={2} aria-hidden /> : letter}
    </span>
  );
}
