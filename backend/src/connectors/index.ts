/**
 * The connector registry (docs/specs/2026-12-23-connectors.md). Registering a connector adds its
 * tools' risk entries to the tool registry (risk.ts), so the stricter-only overrides, the approval
 * gate and the Tool permissions list work unchanged. A duplicate kind or tool name throws.
 */
import { addConnectorRisk } from '../risk.js';
import { email } from './email.js';
import { icloudCalendar } from './icloudCalendar.js';
import type { AnyConnector } from './types.js';

const registry = new Map<string, AnyConnector>();

export function registerConnector(c: AnyConnector): void {
  if (registry.has(c.kind)) throw new Error(`Duplicate connector kind ${c.kind}.`);
  addConnectorRisk(c.kind, c.risk);
  registry.set(c.kind, c);
}

export function connectorList(): AnyConnector[] {
  return [...registry.values()];
}

export function getConnector(kind: string): AnyConnector | undefined {
  return registry.get(kind);
}

/** The connector a tool belongs to (by its name's prefix as registered). */
export function connectorOfTool(toolName: string): AnyConnector | undefined {
  for (const c of registry.values()) if (Object.hasOwn(c.risk, toolName)) return c;
  return undefined;
}

registerConnector(icloudCalendar);
registerConnector(email);
