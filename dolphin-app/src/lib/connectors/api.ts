import { apiBaseUrl } from '@/lib/api';
import { requireSupabaseClient } from '@/lib/supabase';

export type ConnectionState = 'active' | 'reconnect_required' | 'revoking' | 'disconnected';

export interface AvailableConnector {
  id: string;
  capability: string;
  displayName: string;
  description: string;
  maxConnectionsPerUser: number;
}

export interface UserConnection {
  id: string;
  connectorId: string;
  capability: string;
  displayName: string;
  externalAccount: string;
  status: ConnectionState;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ConnectorSettings {
  connectionId: string;
  connectorId: string;
  routinesEnabled: boolean;
  checkIntervalHours: 3 | 4;
  urgentNotifications: boolean;
  dailySummaryEnabled: boolean;
  dailySummaryTime: string;
  timezone: string;
  lastCheckedAt: string | null;
}

export type PendingActionStatus =
  | 'pending'
  | 'approved'
  | 'executing'
  | 'executed'
  | 'failed'
  | 'unknown'
  | 'rejected'
  | 'expired';

export interface ActionPreview {
  title: string;
  summary: string;
  fields: { label: string; value: string }[];
  attachments?: string[];
  body?: string;
  originalContext?: string;
}

export interface PendingAction {
  id: string;
  connectionId: string;
  capability: string;
  connectorId: string;
  action: string;
  preview: ActionPreview;
  status: PendingActionStatus;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  createdAt: string;
}

async function authorizedJson<T>(
  userId: string,
  path: string,
  init: { method?: string; body?: object } = {},
): Promise<T> {
  if (!apiBaseUrl) {
    throw new Error('Missing API URL configuration. Set EXPO_PUBLIC_API_URL in dolphin-app/.env.');
  }
  const { auth } = requireSupabaseClient();
  const { data } = await auth.getSession();
  if (data.session?.user.id !== userId) {
    throw new Error('You are signed out. Sign in again to continue.');
  }

  const doFetch = (token: string) =>
    fetch(`${apiBaseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    });

  let response = await doFetch(data.session.access_token);
  if (response.status === 401) {
    const refreshed = await auth.refreshSession();
    if (!refreshed.data.session || refreshed.data.session.user.id !== userId) {
      throw new Error('Your session expired. Sign in again.');
    }
    response = await doFetch(refreshed.data.session.access_token);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) throw new Error(parsed.message);
    } catch (e) {
      if (e instanceof Error && e.message && e.message !== text && !e.message.startsWith('Unexpected')) {
        throw e;
      }
    }
    throw new Error(text || `Request failed (${response.status})`);
  }

  return (await response.json()) as T;
}

export async function listConnectors(
  userId: string,
): Promise<{ connections: UserConnection[]; available: AvailableConnector[] }> {
  return authorizedJson(userId, '/connectors');
}

export async function startConnector(
  userId: string,
  connectorId: string,
  returnUrl: string,
): Promise<{ authorizationUrl: string; attemptId: string }> {
  return authorizedJson(userId, `/connectors/${encodeURIComponent(connectorId)}/start`, {
    method: 'POST',
    body: { returnUrl },
  });
}

export async function completeConnector(
  userId: string,
  sessionUri: string,
  connectorId?: string,
): Promise<UserConnection> {
  const result = await authorizedJson<{ connection: UserConnection }>(
    userId,
    '/connectors/complete',
    {
      method: 'POST',
      body: { sessionUri, ...(connectorId ? { connectorId } : {}) },
    },
  );
  return result.connection;
}

export async function disconnectConnector(
  userId: string,
  connectionId: string,
): Promise<{ disconnected: boolean; revoked: boolean; warning?: string }> {
  return authorizedJson(userId, `/connectors/${encodeURIComponent(connectionId)}`, {
    method: 'DELETE',
  });
}

export async function getConnectorSettings(
  userId: string,
  connectionId: string,
): Promise<ConnectorSettings> {
  const result = await authorizedJson<{ settings: ConnectorSettings }>(
    userId,
    `/connectors/${encodeURIComponent(connectionId)}/settings`,
  );
  return result.settings;
}

export async function updateConnectorSettings(
  userId: string,
  connectionId: string,
  patch: Partial<{
    routinesEnabled: boolean;
    checkIntervalHours: 3 | 4;
    urgentNotifications: boolean;
    dailySummaryEnabled: boolean;
    dailySummaryTime: string;
    timezone: string;
  }>,
): Promise<ConnectorSettings> {
  const result = await authorizedJson<{ settings: ConnectorSettings }>(
    userId,
    `/connectors/${encodeURIComponent(connectionId)}/settings`,
    {
      method: 'PUT',
      body: patch,
    },
  );
  return result.settings;
}

export async function listApprovals(
  userId: string,
  status?: PendingActionStatus,
): Promise<PendingAction[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  const result = await authorizedJson<{ approvals: PendingAction[] }>(
    userId,
    `/approvals${query}`,
  );
  return result.approvals;
}

export async function approveAction(userId: string, actionId: string): Promise<PendingAction> {
  const result = await authorizedJson<{ approval: PendingAction }>(
    userId,
    `/approvals/${encodeURIComponent(actionId)}/approve`,
    { method: 'POST' },
  );
  return result.approval;
}

export async function rejectAction(userId: string, actionId: string): Promise<PendingAction> {
  const result = await authorizedJson<{ approval: PendingAction }>(
    userId,
    `/approvals/${encodeURIComponent(actionId)}/reject`,
    { method: 'POST' },
  );
  return result.approval;
}

export async function registerDeviceToken(
  userId: string,
  token: string,
  platform: 'android' | 'ios' | 'web',
): Promise<void> {
  await authorizedJson<{ saved: boolean }>(userId, '/devices', {
    method: 'POST',
    body: { token, platform },
  });
}
