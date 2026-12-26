import { useFocusEffect } from 'expo-router';
import type { Metadata } from 'expo-router/server';
import { useCallback, useState } from 'react';
import { View } from 'react-native';

import { SectionScreen } from '@/components/shell/section-screen';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { Text } from '@/components/ui/text';
import {
  actOnReminder,
  listReminders,
  type MemoryItem,
  type ReminderAction,
} from '@/lib/memory/api';
import { describeRepeat } from '@/lib/memory/repeat';
import { useAuth } from '@/providers/auth-provider';

export function generateMetadata(): Metadata {
  return { title: 'Tasks · Dolphin', robots: { index: false } };
}

export default function TasksScreen() {
  const { user } = useAuth();
  const userId = user?.id;
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    setError(null);
    try {
      setItems(await listReminders(userId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load reminders.');
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useFocusEffect(
    useCallback(() => {
      if (!userId) return;
      let cancelled = false;
      listReminders(userId)
        .then((next) => {
          if (!cancelled) {
            setItems(next);
            setError(null);
            setLoading(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Could not load reminders.');
            setLoading(false);
          }
        });
      return () => {
        cancelled = true;
      };
    }, [userId]),
  );

  async function handleAction(id: string, action: ReminderAction) {
    if (!userId) return;
    setBusyId(id);
    setError(null);
    try {
      const updated = await actOnReminder(userId, id, action);
      setItems((prev) => prev.map((item) => (item.id === id ? updated : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update reminder.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <SectionScreen
      title="Tasks"
      intro="Reminders and scheduled tasks from your chat and calls. You can also hand over a job in the chat and go on chatting. The answer comes there too."
    >
      {error ? (
        <Alert
          tone="destructive"
          message={{ title: 'Could not update tasks', advice: error }}
        />
      ) : null}

      <View className="flex-row items-center justify-between">
        <Text variant="small" tone="muted">
          {loading ? 'Loading…' : `${items.length} ${items.length === 1 ? 'item' : 'items'}`}
        </Text>
        <Button
          title="Refresh"
          variant="ghost"
          icon="retry"
          onPress={() => void load()}
          disabled={loading}
        />
      </View>

      {!loading && items.length === 0 ? (
        <View className="gap-2 rounded-[20px] border border-border bg-card p-5">
          <Text variant="title">No reminders or tasks yet</Text>
          <Text variant="small" tone="soft">
            Ask Dolphin to remind you about something or schedule a recurring summary.
          </Text>
        </View>
      ) : (
        <View className="gap-3">
          {items.map((item) => {
            const reminder = item.reminder;
            if (!reminder) return null;
            const isBusy = busyId === item.id;
            const statusTone =
              reminder.status === 'done'
                ? 'success'
                : reminder.status === 'waiting_approval'
                  ? 'warning'
                  : reminder.status === 'cancelled'
                    ? 'neutral'
                    : 'pending';
            // It was sent, which does not say that the user has done it.
            const wasSent = reminder.status === 'done' && reminder.kind === 'remind' && reminder.lastRunAt !== null;
            const statusLabel = wasSent ? 'reminded' : reminder.status.replaceAll('_', ' ');
            const isOpen =
              reminder.status === 'pending' || reminder.status === 'waiting_approval';

            return (
              <View key={item.id} className="gap-3 rounded-[20px] border border-border bg-card p-4">
                <View className="flex-row flex-wrap items-center gap-2">
                  <StatusBadge
                    label={reminder.kind === 'task' ? 'Task' : 'Reminder'}
                    icon={reminder.kind === 'task' ? 'tasks' : 'clock'}
                    tone="neutral"
                  />
                  <StatusBadge
                    label={statusLabel}
                    icon={reminder.status === 'done' ? 'check' : reminder.status === 'waiting_approval' ? 'alert' : 'clock'}
                    tone={statusTone}
                  />
                </View>

                <View className="gap-1">
                  <Text variant="title">{item.content}</Text>
                  <Text variant="small" tone="soft">
                    {reminder.triggerType === 'topic'
                      ? `When ${typeof item.data.trigger === 'string' ? item.data.trigger : 'this topic'} comes up`
                      : reminder.dueAt
                        ? `Due ${new Date(reminder.dueAt).toLocaleString(undefined, {
                            day: 'numeric',
                            month: 'short',
                            hour: 'numeric',
                            minute: '2-digit',
                          })}`
                        : 'No time set'}
                    {reminder.repeatRule ? ` · ${describeRepeat(reminder.repeatRule)}` : ''}
                  </Text>
                </View>

                {isOpen ? (
                  <View className="flex-row flex-wrap items-center gap-2 pt-1">
                    {reminder.status === 'waiting_approval' ? (
                      <Button
                        title="Approve"
                        variant="primary"
                        busyTitle={isBusy ? 'Saving…' : undefined}
                        onPress={() => void handleAction(item.id, 'approve')}
                      />
                    ) : null}
                    {reminder.status === 'waiting_approval' && reminder.repeatRule ? (
                      <Button
                        title="Skip this time"
                        disabled={isBusy}
                        onPress={() => void handleAction(item.id, 'skip')}
                      />
                    ) : null}
                    {reminder.repeatRule ? null : (
                      <Button
                        title="Mark done"
                        busyTitle={isBusy ? 'Saving…' : undefined}
                        onPress={() => void handleAction(item.id, 'complete')}
                      />
                    )}
                    <Button
                      title={reminder.repeatRule ? 'Stop repeating' : 'Cancel'}
                      variant="ghost"
                      disabled={isBusy}
                      onPress={() => void handleAction(item.id, 'cancel')}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </SectionScreen>
  );
}
