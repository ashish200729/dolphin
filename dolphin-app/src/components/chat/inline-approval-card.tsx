import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Appear } from '@/components/ui/motion';
import { StatusBadge } from '@/components/ui/status-badge';
import { Text } from '@/components/ui/text';
import {
  approveAction,
  listApprovals,
  type PendingAction,
  rejectAction,
} from '@/lib/connectors/api';
import type { Message } from '@/lib/message';

interface InlineApprovalCardProps {
  userId?: string;
  replyId?: string;
  replyStatus: string | null;
  onDecided?: () => void;
}

/**
 * Compact approval popup anchored directly above the chat composer whenever a connector
 * action (send, reply, forward, trash, spam, bulk change) waits for user approval.
 * Keeps the authenticated tap-to-approve guarantee while letting users act without leaving chat.
 */
export function InlineApprovalCard({
  userId,
  replyId,
  replyStatus,
  onDecided,
}: InlineApprovalCardProps) {
  const [pending, setPending] = useState<PendingAction[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<Message | null>(null);
  const [feedback, setFeedback] = useState<Message | null>(null);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(new Set());

  const refresh = useCallback(async () => {
    if (!userId) return;
    try {
      const items = await listApprovals(userId, 'pending');
      setPending(items);
    } catch {
      // Quiet background check; /approvals remains the source of truth.
    }
  }, [userId]);

  useEffect(() => {
    void refresh();
  }, [refresh, replyId, replyStatus]);

  // Also refresh once a second for a brief moment when a reply finishes in case tool creation lagged.
  useEffect(() => {
    if (replyStatus !== 'finished' || !userId) return;
    const t = setTimeout(() => void refresh(), 800);
    return () => clearTimeout(t);
  }, [replyId, replyStatus, userId, refresh]);

  // Clear transient feedback after 4 seconds.
  useEffect(() => {
    if (!feedback) return;
    const t = setTimeout(() => setFeedback(null), 4_000);
    return () => clearTimeout(t);
  }, [feedback]);

  const visible = pending.filter((item) => !dismissedIds.has(item.id));
  const current = visible[0];

  async function handleDecide(actionId: string, decision: 'approve' | 'reject') {
    if (!userId) return;
    setError(null);
    setFeedback(null);
    setBusyId(actionId);
    try {
      const updated =
        decision === 'approve'
          ? await approveAction(userId, actionId)
          : await rejectAction(userId, actionId);
      setPending((prev) => prev.filter((a) => a.id !== actionId));
      setFeedback({
        title:
          decision === 'reject'
            ? 'Action cancelled. Nothing was changed.'
            : updated.status === 'executed'
              ? `${updated.preview.title} completed.`
              : updated.status === 'unknown'
                ? 'Result unknown — please check your Sent folder before retrying.'
                : 'Could not complete the action.',
      });
      onDecided?.();
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not update approval.' });
      await refresh();
    } finally {
      setBusyId(null);
    }
  }

  if (!current && !feedback && !error) return null;

  return (
    <View className="gap-2 pb-3">
      {error ? <Alert tone="destructive" message={error} /> : null}
      {feedback && !current ? <Alert tone="success" message={feedback} /> : null}

      {current ? (
        <Appear className="gap-2.5 rounded-[20px] border border-border bg-card p-3.5 shadow-dock">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <StatusBadge icon="clock" label="Approval" tone="warning" />
              <Text variant="title" numberOfLines={1} className="flex-1">
                {current.preview.title}
              </Text>
            </View>
            {visible.length > 1 ? (
              <Button
                title={`All (${visible.length})`}
                onPress={() => router.push('/approvals' as never)}
              />
            ) : null}
          </View>

          <ScrollView className="max-h-44" showsVerticalScrollIndicator={false}>
            <View className="gap-1.5">
              {current.preview.fields.map((field) => (
                <View key={`${field.label}-${field.value}`} className="flex-row gap-2">
                  <Text variant="note" tone="muted" className="w-14 shrink-0">
                    {field.label}
                  </Text>
                  <Text selectable variant="small" className="flex-1">
                    {field.value}
                  </Text>
                </View>
              ))}

              {current.preview.originalContext ? (
                <Text variant="note" tone="muted" className="pt-0.5">
                  {current.preview.originalContext}
                </Text>
              ) : null}

              {current.preview.attachments && current.preview.attachments.length > 0 ? (
                <Text variant="note" tone="muted">
                  Attachments: {current.preview.attachments.join(', ')}
                </Text>
              ) : null}

              {current.preview.body !== undefined ? (
                <View className="mt-1 rounded-xl border border-border px-3 py-2">
                  <Text selectable variant="small">
                    {current.preview.body || '(Empty message body)'}
                  </Text>
                </View>
              ) : null}
            </View>
          </ScrollView>

          <View className="flex-row items-center gap-2 pt-0.5">
            <Button
              title="Approve"
              busyTitle={busyId === current.id ? 'Approving…' : undefined}
              disabled={busyId !== null}
              onPress={() => handleDecide(current.id, 'approve')}
            />
            <Button
              title="Reject"
              busyTitle={busyId === current.id ? 'Rejecting…' : undefined}
              disabled={busyId !== null}
              onPress={() => handleDecide(current.id, 'reject')}
            />
            <View className="flex-1" />
            <Button
              title="Later"
              disabled={busyId !== null}
              onPress={() =>
                setDismissedIds((prev) => new Set([...prev, current.id]))
              }
            />
          </View>
        </Appear>
      ) : null}
    </View>
  );
}
