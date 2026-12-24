/**
 * The web tools an agent gets for one answer (docs/specs/2026-12-22-web-access.md):
 * the provider's own search plus our `fetch_page`, or Google's `urlContext` for Gemini
 * models that can't combine built-in tools with ours.
 */
import { anthropic, anthropicModelCapabilities } from '@ai-sdk/anthropic';
import { google, googleModelCapabilities } from '@ai-sdk/google';
import { openai } from '@ai-sdk/openai';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Agent } from './db/schema.js';
import { fetchPage } from './fetchPage.js';

/** The `tools` capabilities of a model's language endpoint in the SDK catalog, if listed. */
function catalogTools(caps: unknown): Record<string, unknown> | undefined {
  const endpoints = (caps as { endpoints?: Record<string, unknown> } | undefined)?.endpoints ?? {};
  const language = Object.values(endpoints).find(
    (e) => (e as { operation?: string } | undefined)?.operation === 'language',
  ) as { capabilities?: { tools?: Record<string, unknown> } } | undefined;
  return language?.capabilities?.tools;
}

/**
 * Whether the model can combine provider tools with our function tools. Only Gemini models
 * whose catalog entry says `tools.mixed: true` can; other providers always can.
 */
export function canMixTools(provider: string, model: string): boolean {
  if (provider !== 'google') return true;
  return catalogTools(googleModelCapabilities(model))?.mixed === true;
}

const fetchPageTool = tool({
  description:
    'Downloads a web page and returns its main content as Markdown. Use it to read a specific URL, ' +
    'e.g. one the user gave you or one found by web search. Only public internet addresses work.',
  inputSchema: z.object({ url: z.string().url().describe('The http(s) URL to read') }),
  execute: async ({ url }, { abortSignal }) => fetchPage(url, abortSignal),
});

/**
 * The agent's web tools. With `zone` (a screened agent, docs/specs/2026-12-24-safe-zone-for-screened-agents.md),
 * only `fetch_page`, on every provider: provider search and `urlContext` can't be screened, so they
 * aren't offered, and the agent searches through its browser.
 */
export function toolsFor(agent: Pick<Agent, 'provider' | 'model' | 'webAccess'>, opts: { zone?: boolean } = {}): ToolSet | undefined {
  if (!agent.webAccess) return undefined;
  if (opts.zone) return { fetch_page: fetchPageTool };
  switch (agent.provider) {
    case 'anthropic': {
      // Search is left out only when the catalog explicitly says it isn't supported.
      const search = catalogTools(anthropicModelCapabilities(agent.model))?.webSearch !== false;
      return {
        ...(search ? { web_search: anthropic.tools.webSearch_20260318({ maxUses: 10 }) } : {}),
        fetch_page: fetchPageTool,
      };
    }
    case 'openai':
      // OpenAI's catalog has no search flag: every Responses model gets search.
      return { web_search: openai.tools.webSearch(), fetch_page: fetchPageTool };
    case 'google': {
      const caps = catalogTools(googleModelCapabilities(agent.model));
      const search = caps?.googleSearch !== false;
      // Built-in tools mix with ours only when the catalog says exactly `true`.
      const mixed = caps?.mixed === true;
      return {
        ...(search ? { web_search: google.tools.googleSearch({}) } : {}),
        ...(mixed ? { fetch_page: fetchPageTool } : { url_context: google.tools.urlContext({}) }),
      };
    }
    default:
      return undefined;
  }
}
