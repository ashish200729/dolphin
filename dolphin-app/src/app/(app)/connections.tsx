import * as Linking from 'expo-linking';
import { router, useLocalSearchParams } from 'expo-router';
import type { Metadata } from 'expo-router/server';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import { Platform, View } from 'react-native';

import { SectionScreen } from '@/components/shell/section-screen';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Segmented } from '@/components/ui/segmented';
import { StatusBadge } from '@/components/ui/status-badge';
import { Text } from '@/components/ui/text';
import { Toggle } from '@/components/ui/toggle';
import {
  completeConnector,
  type ConnectorSettings,
  disconnectConnector,
  getConnectorSettings,
  listApprovals,
  listConnectors,
  startConnector,
  updateConnectorSettings,
  type UserConnection,
} from '@/lib/connectors/api';
import type { Message } from '@/lib/message';
import { useAuth } from '@/providers/auth-provider';

export function generateMetadata(): Metadata {
  return { title: 'Connections · Dolphin', robots: { index: false } };
}

const INTERVAL_OPTIONS: { value: '3' | '4'; label: string }[] = [
  { value: '3', label: 'Every 3 hours' },
  { value: '4', label: 'Every 4 hours' },
];

export default function ConnectionsScreen() {
  const { user } = useAuth();
  const params = useLocalSearchParams<{ session_uri?: string }>();
  const userId = user?.id;

  const [connections, setConnections] = useState<UserConnection[]>([]);
  const [settingsById, setSettingsById] = useState<Record<string, ConnectorSettings>>({});
  const [pendingCount, setPendingCount] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<'connecting' | 'disconnecting' | null>(null);
  const isBusy = busyAction !== null;
  const [error, setError] = useState<Message | null>(null);
  const [notice, setNotice] = useState<Message | null>(null);

  const load = useCallback(async () => {
    if (!userId) return;
    setError(null);
    try {
      const [data, approvals] = await Promise.all([
        listConnectors(userId),
        listApprovals(userId, 'pending').catch(() => []),
      ]);
      setConnections(data.connections);
      setPendingCount(approvals.length);

      const nextSettings: Record<string, ConnectorSettings> = {};
      await Promise.all(
        data.connections.map(async (conn) => {
          try {
            nextSettings[conn.id] = await getConnectorSettings(userId, conn.id);
          } catch {
            // Ignore settings load error for individual connection.
          }
        }),
      );
      setSettingsById(nextSettings);
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not load connections.' });
    } finally {
      setIsLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Complete OAuth flow when redirected back with single-use session_uri.
  useEffect(() => {
    const sessionUri = typeof params.session_uri === 'string' ? params.session_uri.trim() : '';
    if (!userId || !sessionUri) return;

    let cancelled = false;
    (async () => {
      setBusyAction('connecting');
      setError(null);
      setNotice(null);
      try {
        await completeConnector(userId, sessionUri, 'gmail');
        if (!cancelled) {
          setNotice({ title: 'Gmail is now connected. Routines stay off until you turn them on below.' });
          router.setParams({ session_uri: undefined });
          await load();
        }
      } catch (err) {
        if (!cancelled) {
          setError({
            title: err instanceof Error ? err.message : 'Could not verify the connection.',
          });
        }
      } finally {
        if (!cancelled) setBusyAction(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [params.session_uri, userId, load]);

  async function handleConnectGmail() {
    if (!userId) return;
    setError(null);
    setNotice(null);
    setBusyAction('connecting');
    try {
      const returnUrl =
        Platform.OS === 'web' && typeof window !== 'undefined'
          ? `${window.location.origin}/connections`
          : Linking.createURL('/connections');
      const { authorizationUrl } = await startConnector(userId, 'gmail', returnUrl);

      if (Platform.OS === 'web') {
        window.location.assign(authorizationUrl);
        return;
      }

      const result = await WebBrowser.openAuthSessionAsync(authorizationUrl, returnUrl);
      if (result.type === 'success' && result.url) {
        const parsed = Linking.parse(result.url);
        const sessionUri =
          typeof parsed.queryParams?.session_uri === 'string'
            ? parsed.queryParams.session_uri
            : undefined;
        if (sessionUri) {
          await completeConnector(userId, sessionUri, 'gmail');
          setNotice({
            title: 'Gmail is now connected. Routines stay off until you turn them on below.',
          });
          await load();
        }
      }
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not start connection.' });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnect(connectionId: string) {
    if (!userId) return;
    setError(null);
    setNotice(null);
    setBusyAction('disconnecting');
    try {
      const res = await disconnectConnector(userId, connectionId);
      setNotice({
        title:
          res.warning ??
          'Gmail disconnected. Cached emails, pending approvals, and email reminders were deleted.',
      });
      await load();
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not disconnect.' });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateSettings(
    connectionId: string,
    patch: Parameters<typeof updateConnectorSettings>[2],
  ) {
    if (!userId) return;
    setError(null);
    try {
      const updated = await updateConnectorSettings(userId, connectionId, patch);
      setSettingsById((prev) => ({ ...prev, [connectionId]: updated }));
    } catch (err) {
      setError({ title: err instanceof Error ? err.message : 'Could not update settings.' });
    }
  }

  const gmailConnection = connections.find((c) => c.connectorId === 'gmail');
  const gmailSettings = gmailConnection ? settingsById[gmailConnection.id] : undefined;

  return (
    <SectionScreen title="Connections" intro="The apps Dolphin can use for you.">
      {error ? <Alert tone="destructive" message={error} /> : null}
      {notice ? <Alert tone="success" message={notice} /> : null}

      <View className="flex-row items-center justify-between rounded-[20px] border border-border bg-card p-4">
        <View className="flex-1 gap-0.5 pr-3">
          <Text variant="title">Pending approvals</Text>
          <Text variant="small" tone="soft">
            {pendingCount === 0
              ? 'Nothing is waiting for your approval.'
              : `${pendingCount} action${pendingCount === 1 ? '' : 's'} waiting for your tap to approve.`}
          </Text>
        </View>
        <Button title="Review" onPress={() => router.push('/approvals' as never)} />
      </View>

      <View className="gap-4 rounded-[20px] border border-border bg-card p-4">
        <View className="flex-row items-start gap-3">
          <View className="pt-1">
            <Icon name="mail" className="text-foreground" />
          </View>
          <View className="flex-1 gap-1">
            <View className="flex-row items-center justify-between gap-2">
              <Text variant="title">Gmail</Text>
              {gmailConnection ? (
                <StatusBadge
                  icon={gmailConnection.status === 'active' ? 'check' : 'alert'}
                  label={
                    gmailConnection.status === 'active' ? 'Connected' : 'Reconnect required'
                  }
                  tone={gmailConnection.status === 'active' ? 'success' : 'warning'}
                />
              ) : (
                <StatusBadge icon="clock" label="Not connected" tone="neutral" />
              )}
            </View>
            <Text variant="small" tone="soft">
              Search, read, draft, organize, and send emails. Sending, replying, forwarding,
              trashing, spam, and bulk changes always wait for your approval.
            </Text>
          </View>
        </View>

        {gmailConnection ? (
          <View className="gap-4 border-t border-border pt-4">
            <View className="flex-row items-center justify-between gap-3">
              <View className="min-w-0 flex-1">
                <Text variant="note" tone="muted">
                  Connected account
                </Text>
                <Text selectable variant="small" numberOfLines={1}>
                  {gmailConnection.externalAccount}
                </Text>
              </View>
              <View className="flex-row gap-2">
                {gmailConnection.status === 'reconnect_required' ? (
                  <Button
                    title="Reconnect"
                    busyTitle={busyAction === 'connecting' ? 'Opening…' : undefined}
                    disabled={isBusy}
                    onPress={handleConnectGmail}
                  />
                ) : null}
                <Button
                  title="Disconnect"
                  busyTitle={busyAction === 'disconnecting' ? 'Disconnecting…' : undefined}
                  disabled={isBusy}
                  onPress={() => handleDisconnect(gmailConnection.id)}
                />
              </View>
            </View>

            {gmailSettings ? (
              <View className="gap-4 border-t border-border pt-4">
                <View className="flex-row items-center gap-4">
                  <View className="flex-1">
                    <Text variant="title">Check new email automatically</Text>
                    <Text variant="small" tone="soft">
                      Read-only polling. Off until you turn it on.
                    </Text>
                  </View>
                  <Toggle
                    label="Check new email automatically"
                    isOn={gmailSettings.routinesEnabled}
                    onChange={(next) =>
                      handleUpdateSettings(gmailConnection.id, { routinesEnabled: next })
                    }
                  />
                </View>

                {gmailSettings.routinesEnabled ? (
                  <>
                    <View className="gap-2">
                      <Text variant="small" tone="soft">
                        Check interval
                      </Text>
                      <Segmented
                        label="Check interval"
                        options={INTERVAL_OPTIONS}
                        value={String(gmailSettings.checkIntervalHours) as '3' | '4'}
                        onChange={(next) =>
                          handleUpdateSettings(gmailConnection.id, {
                            checkIntervalHours: next === '4' ? 4 : 3,
                          })
                        }
                      />
                    </View>

                    <View className="flex-row items-center gap-4">
                      <View className="flex-1">
                        <Text variant="title">Urgent notifications</Text>
                        <Text variant="small" tone="soft">
                          Generic push alerts with no sender, subject, or body.
                        </Text>
                      </View>
                      <Toggle
                        label="Urgent notifications"
                        isOn={gmailSettings.urgentNotifications}
                        onChange={(next) =>
                          handleUpdateSettings(gmailConnection.id, {
                            urgentNotifications: next,
                          })
                        }
                      />
                    </View>

                    <View className="flex-row items-center gap-4">
                      <View className="flex-1">
                        <Text variant="title">Daily summary</Text>
                        <Text variant="small" tone="soft">
                          Reminder at {gmailSettings.dailySummaryTime} ({gmailSettings.timezone}).
                        </Text>
                      </View>
                      <Toggle
                        label="Daily summary"
                        isOn={gmailSettings.dailySummaryEnabled}
                        onChange={(next) =>
                          handleUpdateSettings(gmailConnection.id, {
                            dailySummaryEnabled: next,
                          })
                        }
                      />
                    </View>
                  </>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : (
          <View className="gap-3 border-t border-border pt-4">
            <Text variant="small" tone="soft">
              Personal @gmail.com accounts only. On Google’s consent screen you will see
              Composio’s name because Dolphin connects through Composio. Email content passes
              through Composio when fetched, is never stored in Dolphin’s mailbox copy or memory,
              and is never sent without your approval.
            </Text>
            <Button
              title={isLoading ? 'Loading…' : 'Connect Gmail'}
              busyTitle={busyAction === 'connecting' ? 'Connecting…' : undefined}
              disabled={isLoading || isBusy}
              onPress={handleConnectGmail}
            />
          </View>
        )}
      </View>

      <View className="overflow-hidden rounded-[20px] border border-border bg-card">
        {[
          {
            icon: 'calendar' as const,
            title: 'Google Calendar',
            detail: 'Coming later on the same shared connector layer.',
          },
          {
            icon: 'plug' as const,
            title: 'Google Drive & more',
            detail: 'Coming later with the same approval and privacy rules.',
          },
        ].map(({ icon, title, detail }, index) => (
          <View key={title} className="flex-row gap-3.5 pl-4">
            <View className="pt-[17px]">
              <Icon name={icon} className="text-muted-foreground" />
            </View>
            <View
              className={
                index > 0
                  ? 'flex-1 border-t border-border py-3.5 pr-4'
                  : 'flex-1 py-3.5 pr-4'
              }>
              <Text variant="title">{title}</Text>
              <Text variant="small" tone="soft">
                {detail}
              </Text>
            </View>
          </View>
        ))}
      </View>
    </SectionScreen>
  );
}
