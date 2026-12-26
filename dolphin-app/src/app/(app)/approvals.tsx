import type { Metadata } from 'expo-router/server';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';

import { SectionScreen } from '@/components/shell/section-screen';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { Text } from '@/components/ui/text';
import {
  approveAction,
  listApprovals,
  type PendingAction,
  rejectAction,
} from '@/lib/connectors/api';
import type { Message } from '@/lib/message';
import { useAuth } from '@/providers/auth-provider';

export function generateMetadata(): Metadata {
  return { title: 'Pending approvals · Dolphin', robots: { index: false } };
}

export default function ApprovalsScreen() {
  const { user } = useAuth();
  const userId = user?.id;

  const [approvals, setApprovals] = useState<PendingAction[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<Message | null>(null);

  const load = useCallback(async () => {
    if (!userId) return;
    setError(null);
    try {
      setApprovals(await listApprovals(userId));
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not load approvals.' });
    } finally {
      setIsLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleDecide(actionId: string, decision: 'approve' | 'reject') {
    if (!userId) return;
    setError(null);
    setBusyId(actionId);
    try {
      const updated =
        decision === 'approve'
          ? await approveAction(userId, actionId)
          : await rejectAction(userId, actionId);
      setApprovals((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not update approval.' });
      await load();
    } finally {
      setBusyId(null);
    }
  }

  const pending = approvals.filter((a) => a.status === 'pending');
  const history = approvals.filter((a) => a.status !== 'pending');

  return (
    <SectionScreen
      title="Approvals"
      intro="Review every send, reply, forward, trash, spam, or bulk action before it runs.">
      {error ? <Alert tone="destructive" message={error} /> : null}

      {isLoading ? (
        <Text tone="soft">Loading pending actions…</Text>
      ) : pending.length === 0 ? (
        <View className="rounded-[20px] border border-border bg-card p-4">
          <Text tone="soft">Nothing is waiting for your approval right now.</Text>
        </View>
      ) : (
        <View className="gap-4">
          {pending.map((item) => (
            <View
              key={item.id}
              className="gap-3 rounded-[20px] border border-border bg-card p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text variant="title" className="flex-1">
                  {item.preview.title}
                </Text>
                <StatusBadge icon="clock" label="Waiting" tone="warning" />
              </View>

              <View className="gap-1.5">
                {item.preview.fields.map((field) => (
                  <View key={`${field.label}-${field.value}`} className="gap-0.5">
                    <Text variant="note" tone="muted">
                      {field.label}
                    </Text>
                    <Text selectable variant="small">
                      {field.value}
                    </Text>
                  </View>
                ))}
              </View>

              {item.preview.originalContext ? (
                <Text variant="note" tone="muted">
                  {item.preview.originalContext}
                </Text>
              ) : null}

              {item.preview.attachments && item.preview.attachments.length > 0 ? (
                <View className="gap-1 rounded-xl border border-border p-3">
                  <Text variant="note" tone="muted">
                    Forwarded attachments (original files carried over)
                  </Text>
                  <Text variant="small">{item.preview.attachments.join(', ')}</Text>
                </View>
              ) : null}

              {item.preview.body !== undefined ? (
                <View className="gap-1 rounded-xl border border-border p-3">
                  <Text variant="note" tone="muted">
                    Message
                  </Text>
                  <Text selectable variant="small">
                    {item.preview.body || '(Empty message body)'}
                  </Text>
                </View>
              ) : null}

              <View className="flex-row gap-2 pt-1">
                <Button
                  title="Approve"
                  busyTitle={busyId === item.id ? 'Working…' : undefined}
                  disabled={busyId !== null}
                  onPress={() => handleDecide(item.id, 'approve')}
                />
                <Button
                  title="Reject"
                  disabled={busyId !== null}
                  onPress={() => handleDecide(item.id, 'reject')}
                />
              </View>
            </View>
          ))}
        </View>
      )}

      {history.length > 0 ? (
        <View className="gap-3">
          <Text variant="title">Recent history</Text>
          {history.map((item) => (
            <View
              key={item.id}
              className="flex-row items-center justify-between gap-3 rounded-[16px] border border-border bg-card px-4 py-3">
              <View className="min-w-0 flex-1">
                <Text variant="small" numberOfLines={1}>
                  {item.preview.title}
                </Text>
                <Text variant="note" tone="muted" numberOfLines={1}>
                  {item.preview.summary}
                </Text>
              </View>
              <StatusBadge
                icon={item.status === 'executed' ? 'check' : 'alert'}
                label={item.status}
                tone={item.status === 'executed' ? 'success' : item.status === 'unknown' ? 'warning' : 'neutral'}
              />
            </View>
          ))}
        </View>
      ) : null}
    </SectionScreen>
  );
}
