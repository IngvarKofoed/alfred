/** When each agent's chat was last open, kept in this browser. */
const key = (agentId: string) => `alfred.opened.${agentId}`;

export function markOpened(agentId: string, lastMessageAt?: string | null) {
  // The server's clock may be ahead of ours; a message we have seen must not count as unread.
  const seen = Math.max(Date.now(), Date.parse(lastMessageAt ?? '') || 0);
  try {
    localStorage.setItem(key(agentId), String(seen));
  } catch {
    // Storage blocked or full: the dot just stays.
  }
}

export function isUnread(agentId: string, lastMessageAt?: string | null): boolean {
  if (!lastMessageAt) return false;
  let opened = 0;
  try {
    opened = Number(localStorage.getItem(key(agentId))) || 0;
  } catch {
    return false;
  }
  return Date.parse(lastMessageAt) > opened;
}
