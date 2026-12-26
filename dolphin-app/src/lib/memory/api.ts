import { apiBaseUrl } from '@/lib/api';
import { requireSupabaseClient } from '@/lib/supabase';

export type MemoryType = 'semantic' | 'episodic' | 'procedural' | 'prospective';
export type ReminderStatus = 'pending' | 'waiting_approval' | 'done' | 'cancelled';
export type ReminderAction = 'complete' | 'cancel' | 'approve' | 'skip' | 'reschedule';

export interface ReminderInfo {
  memoryId: string;
  kind: 'remind' | 'task';
  triggerType: 'time' | 'topic';
  dueAt: string | null;
  repeatRule: string | null;
  needsApproval: boolean;
  status: ReminderStatus;
  lastRunAt: string | null;
}

export interface MemoryItem {
  id: string;
  type: MemoryType;
  content: string;
  data: Record<string, unknown>;
  importance: number;
  pinned: boolean;
  status: 'active' | 'replaced';
  replacesId: string | null;
  sourceMessageIds: string[];
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  reminder?: ReminderInfo | null;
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
    throw new Error(text || `Request failed (${response.status})`);
  }

  return (await response.json()) as T;
}

export async function listMemories(userId: string, type?: MemoryType): Promise<MemoryItem[]> {
  const query = type ? `?type=${encodeURIComponent(type)}` : '';
  const result = await authorizedJson<{ memories: MemoryItem[] }>(userId, `/memory${query}`);
  return result.memories;
}

export async function deleteMemory(userId: string, id: string): Promise<void> {
  await authorizedJson<{ deleted: boolean }>(userId, `/memory/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function listReminders(userId: string): Promise<MemoryItem[]> {
  const result = await authorizedJson<{ reminders: MemoryItem[] }>(userId, '/memory/reminders');
  return result.reminders;
}

export async function actOnReminder(
  userId: string,
  id: string,
  action: ReminderAction,
  options: { dueAt?: string; repeatRule?: string } = {},
): Promise<MemoryItem> {
  const result = await authorizedJson<{ reminder: MemoryItem }>(
    userId,
    `/memory/reminders/${encodeURIComponent(id)}/action`,
    {
      method: 'POST',
      body: { action, ...options },
    },
  );
  return result.reminder;
}

export async function registerPushToken(
  userId: string,
  token: string,
  platform: 'android' | 'ios',
): Promise<void> {
  await authorizedJson<{ saved: boolean }>(userId, '/memory/push-tokens', {
    method: 'POST',
    body: { token, platform },
  });
}

export async function unregisterPushToken(userId: string, token: string): Promise<void> {
  await authorizedJson<{ deleted: boolean }>(userId, '/memory/push-tokens', {
    method: 'DELETE',
    body: { token },
  });
}
