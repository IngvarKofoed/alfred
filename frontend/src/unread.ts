import { api } from './api';

/** Tells the server this chat is on screen now; unread is measured from its clock. */
export function markSeen(agentId: string): Promise<void> {
  return api.markSeen(agentId);
}

/** The home-screen icon number (Badging API); does nothing where it isn't supported. */
export function setBadge(count: number): void {
  try {
    const result = count > 0 ? navigator.setAppBadge?.(count) : navigator.clearAppBadge?.();
    // iOS rejects without notification permission.
    void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Not supported or refused.
  }
}
