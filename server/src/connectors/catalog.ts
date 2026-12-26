/** The apps that a user can connect. `toolkit` is what Composio calls them. */
export const CONNECTORS = {
  gmail: { name: "Gmail", toolkit: "gmail" },
} as const;

export type ConnectorId = keyof typeof CONNECTORS;

export const CONNECTOR_IDS = Object.keys(CONNECTORS) as [ConnectorId, ...ConnectorId[]];
