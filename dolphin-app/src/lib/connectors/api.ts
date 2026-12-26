import { authorizedJson } from '@/lib/authorized-json';

export type ConnectorId = 'gmail';

export interface Connector {
  id: ConnectorId;
  name: string;
  /** `unavailable`: this server cannot connect anything. `reconnect`: Google has ended it. */
  status: 'unavailable' | 'not_connected' | 'active' | 'reconnect';
  account: string | null;
  newMailAlerts: boolean;
}

/** What the page that the user agreed on sends back with them. */
export type ReturnParams = { attempt?: string; session_uri?: string; status?: string };

export async function listConnectors(userId: string): Promise<Connector[]> {
  const { connectors } = await authorizedJson<{ connectors: Connector[] }>(userId, '/connectors');
  return connectors;
}

/** Gives the page where the user agrees. It leads back to `returnUrl`. */
export async function startConnector(userId: string, id: ConnectorId, returnUrl: string): Promise<string> {
  const { url } = await authorizedJson<{ url: string }>(userId, `/connectors/${id}/start`, {
    method: 'POST',
    body: { returnUrl },
  });
  return url;
}

/** Null when nobody has come back from anywhere. */
export async function completeConnector(
  userId: string,
  { attempt, session_uri: sessionUri, status }: ReturnParams,
): Promise<Connector | null> {
  if (status === 'failed') throw new Error('It was not connected. Try again, and allow what Google asks.');
  if (!attempt && !sessionUri) return null;
  const { connector } = await authorizedJson<{ connector: Connector }>(userId, '/connectors/complete', {
    method: 'POST',
    body: sessionUri ? { sessionUri } : { attempt },
  });
  return connector;
}

export async function setNewMailAlerts(userId: string, id: ConnectorId, isOn: boolean): Promise<Connector> {
  const { connector } = await authorizedJson<{ connector: Connector }>(userId, `/connectors/${id}`, {
    method: 'PATCH',
    body: { newMailAlerts: isOn },
  });
  return connector;
}

export function disconnectConnector(userId: string, id: ConnectorId): Promise<{ isRevoked: boolean }> {
  return authorizedJson(userId, `/connectors/${id}`, { method: 'DELETE' });
}
