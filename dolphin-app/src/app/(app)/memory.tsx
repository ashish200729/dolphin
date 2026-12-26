import { useFocusEffect } from 'expo-router';
import type { Metadata } from 'expo-router/server';
import { useCallback, useState } from 'react';
import { View } from 'react-native';

import { SectionScreen } from '@/components/shell/section-screen';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { StatusBadge } from '@/components/ui/status-badge';
import { Text } from '@/components/ui/text';
import {
  deleteMemory,
  listMemories,
  type MemoryItem,
  type MemoryType,
} from '@/lib/memory/api';
import { describeRepeat } from '@/lib/memory/repeat';
import { useAuth } from '@/providers/auth-provider';

type TabValue = 'all' | MemoryType;

const TABS: { value: TabValue; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'semantic', label: 'Facts' },
  { value: 'episodic', label: 'Events' },
  { value: 'procedural', label: 'Rules' },
  { value: 'prospective', label: 'Due' },
];

const TYPE_LABELS: Record<MemoryType, string> = {
  semantic: 'Fact',
  episodic: 'Event',
  procedural: 'Rule',
  prospective: 'Reminder',
};

export function generateMetadata(): Metadata {
  return { title: 'Memory · Dolphin', robots: { index: false } };
}

export default function MemoryScreen() {
  const { user } = useAuth();
  const userId = user?.id;
  const [tab, setTab] = useState<TabValue>('all');
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    setError(null);
    try {
      const next = await listMemories(userId, tab === 'all' ? undefined : tab);
      setItems(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load memories.');
    } finally {
      setLoading(false);
    }
  }, [userId, tab]);

  useFocusEffect(
    useCallback(() => {
      if (!userId) return;
      let cancelled = false;
      listMemories(userId, tab === 'all' ? undefined : tab)
        .then((next) => {
          if (!cancelled) {
            setItems(next);
            setError(null);
            setLoading(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Could not load memories.');
            setLoading(false);
          }
        });
      return () => {
        cancelled = true;
      };
    }, [userId, tab]),
  );

  async function handleDelete(id: string) {
    if (!userId) return;
    if (confirmingId !== id) {
      setConfirmingId(id);
      return;
    }
    setDeletingId(id);
    setError(null);
    try {
      await deleteMemory(userId, id);
      setItems((prev) => prev.filter((item) => item.id !== id));
      setConfirmingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete memory.');
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <SectionScreen
      title="Memory"
      intro="View what Dolphin remembers by type. Deleting a memory removes it permanently and stops its source messages from being sent to the AI.">
      <Segmented label="Memory type" options={TABS} value={tab} onChange={(next) => {
        setConfirmingId(null);
        setLoading(true);
        setTab(next);
      }} />

      {error ? (
        <Alert
          tone="destructive"
          message={{ title: 'Could not update memory', advice: error }}
        />
      ) : null}

      <View className="flex-row items-center justify-between">
        <Text variant="small" tone="muted">
          {loading ? 'Loading…' : `${items.length} ${items.length === 1 ? 'memory' : 'memories'}`}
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
          <Text variant="title">Nothing saved here yet</Text>
          <Text variant="small" tone="soft">
            Chat with Dolphin as usual. Facts, rules, events, and reminders appear here automatically.
          </Text>
        </View>
      ) : (
        <View className="gap-3">
          {items.map((item) => (
            <MemoryCard
              key={item.id}
              item={item}
              isConfirming={confirmingId === item.id}
              isDeleting={deletingId === item.id}
              onDelete={() => void handleDelete(item.id)}
              onCancel={() => setConfirmingId(null)}
            />
          ))}
        </View>
      )}
    </SectionScreen>
  );
}

function MemoryCard({
  item,
  isConfirming,
  isDeleting,
  onDelete,
  onCancel,
}: {
  item: MemoryItem;
  isConfirming: boolean;
  isDeleting: boolean;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const detail = formatDetail(item);
  const title = item.type === 'episodic' && typeof item.data.title === 'string'
    ? item.data.title
    : null;

  return (
    <View className="gap-3 rounded-[20px] border border-border bg-card p-4">
      <View className="flex-row flex-wrap items-center gap-2">
        <StatusBadge
          label={TYPE_LABELS[item.type]}
          icon={item.type === 'prospective' ? 'clock' : item.type === 'procedural' ? 'sliders' : 'bookmark'}
          tone={item.pinned ? 'success' : 'neutral'}
        />
        {item.pinned && item.type === 'semantic' ? (
          <StatusBadge label="Always loaded" icon="check" tone="pending" />
        ) : null}
        {item.reminder?.status === 'waiting_approval' ? (
          <StatusBadge label="Needs approval" icon="alert" tone="warning" />
        ) : null}
      </View>

      <View className="gap-1">
        {title ? <Text variant="title">{title}</Text> : null}
        <Text>{item.content}</Text>
        {detail ? (
          <Text variant="small" tone="soft">
            {detail}
          </Text>
        ) : null}
      </View>

      <View className="flex-row items-center justify-between gap-2 pt-1">
        <Text variant="note" tone="muted">
          {formatDate(item.updatedAt)}
        </Text>
        <View className="flex-row items-center gap-2">
          {isConfirming ? (
            <Button title="Cancel" variant="ghost" onPress={onCancel} disabled={isDeleting} />
          ) : null}
          <Button
            title={isConfirming ? 'Confirm delete' : 'Delete'}
            busyTitle={isDeleting ? 'Deleting…' : undefined}
            variant={isConfirming ? 'primary' : 'secondary'}
            onPress={onDelete}
          />
        </View>
      </View>
    </View>
  );
}

function formatDetail(item: MemoryItem): string | null {
  const parts: string[] = [];
  if (item.type === 'semantic') {
    if (typeof item.data.key === 'string') parts.push(`Key: ${item.data.key}`);
    if (typeof item.data.category === 'string') parts.push(item.data.category);
  }
  if (item.type === 'procedural' && typeof item.data.trigger === 'string') {
    parts.push(`When: ${item.data.trigger}`);
  }
  if (item.type === 'episodic' && typeof item.data.outcome === 'string') {
    parts.push(`Outcome: ${item.data.outcome}`);
  }
  if (item.reminder) {
    parts.push(item.reminder.kind === 'task' ? 'Task' : 'Reminder');
    if (item.reminder.dueAt) parts.push(`Due ${formatDateTime(item.reminder.dueAt)}`);
    if (item.reminder.repeatRule) parts.push(describeRepeat(item.reminder.repeatRule));
    if (item.reminder.triggerType === 'topic') {
      parts.push(`When ${typeof item.data.trigger === 'string' ? item.data.trigger : 'its topic'} comes up`);
    }
    parts.push(`Status: ${item.reminder.status.replaceAll('_', ' ')}`);
  }
  if (item.expiresAt) {
    parts.push(`Expires ${formatDate(item.expiresAt)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return iso;
  }
}

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}
