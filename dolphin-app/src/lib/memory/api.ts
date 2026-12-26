import { authorizedJson } from '@/lib/authorized-json';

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
