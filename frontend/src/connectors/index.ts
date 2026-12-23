import type { ComponentType } from 'react';
import type { Agent, Connection } from '../api';
import { Email } from './Email';
import { IcloudCalendar } from './IcloudCalendar';

/** What a connector's settings component gets. */
export type ConnectorSettingsProps = {
  agent: Agent;
  /** Missing when the agent hasn't connected an account. */
  connection?: Connection;
  /** Reloads the agent's connections. */
  refresh: () => Promise<void>;
};

/** Each connector has its own settings component, by `kind`. */
export const connectorSettings: Partial<Record<string, ComponentType<ConnectorSettingsProps>>> = {
  icloud_calendar: IcloudCalendar,
  email: Email,
};
