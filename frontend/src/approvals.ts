import type { Approval, ApprovalStatus } from './api';

export type Tone = 'ok' | 'bad' | 'live' | 'neutral';

/** A decided approval's badge label, its full outcome line (with any reason) and its tone. */
export function outcomeOf(
  status: Exclude<ApprovalStatus, 'pending'>,
  reason?: string | null,
): { label: string; text: string; tone: Tone } {
  const withReason = (label: string) => (reason ? `${label}: ${reason}` : label);
  switch (status) {
    case 'approved':
      return { label: 'Approved', text: 'Approved', tone: 'ok' };
    case 'done':
      return { label: 'Done', text: 'Done', tone: 'ok' };
    case 'rejected':
      return { label: 'Rejected', text: withReason('Rejected'), tone: 'bad' };
    case 'failed':
      return { label: 'Failed', text: withReason('Failed'), tone: 'bad' };
    case 'refused':
      return { label: 'Refused', text: withReason('Refused'), tone: 'bad' };
    case 'executing':
      return { label: 'Running…', text: 'Running…', tone: 'live' };
    case 'expired':
      return { label: 'Expired', text: 'Expired', tone: 'neutral' };
    case 'cancelled':
      return { label: 'Cancelled', text: 'Cancelled', tone: 'neutral' };
  }
}

/**
 * Whether "Show raw call" starts open. A call without a details card has only a summary built from
 * the model's own clipped input, so while it waits the raw call shows (ARCHITECTURE §5).
 */
export function rawOpenAtStart(status: ApprovalStatus, details?: Record<string, string> | null): boolean {
  return status === 'pending' && (!details || Object.keys(details).length === 0);
}

/** Pending approvals, oldest first. */
export function sortPending<T extends Pick<Approval, 'createdAt'>>(list: T[]): T[] {
  return [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Decided approvals, newest decision first. */
export function sortDecided<T extends Pick<Approval, 'createdAt' | 'decidedAt'>>(list: T[]): T[] {
  const key = (a: T) => a.decidedAt ?? a.createdAt;
  return [...list].sort((a, b) => key(b).localeCompare(key(a)));
}
