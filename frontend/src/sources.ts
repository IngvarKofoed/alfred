/**
 * One link per site on an answer's Sources line (docs/specs/2026-12-24-sources-line-only-cited-links-and-a-tidy.md).
 * The stored list keeps every page; only the display groups them.
 */
import type { Source } from './api';

const GOOGLE_REDIRECT = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/';

function bareHost(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return host ? host.replace(/^www\./, '') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The site a source belongs to: its hostname without `www.`. Gemini's redirect URLs all share one
 * host, so they go by their title (the site's domain), or by the full URL when untitled.
 */
export function siteKey(source: Source): string {
  if (source.url.startsWith(GOOGLE_REDIRECT)) return source.title || source.url;
  return bareHost(source.url) ?? source.url;
}

/** The link text: the title, else the hostname without `www.`. */
export function siteLabel(source: Source): string {
  if (source.title) return source.title;
  if (source.url.startsWith(GOOGLE_REDIRECT)) return 'a Google search result';
  return bareHost(source.url) ?? source.url;
}

/** The first source of each site, in order. */
export function groupBySite(sources: Source[]): Source[] {
  const seen = new Set<string>();
  return sources.filter((s) => {
    const key = siteKey(s);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
