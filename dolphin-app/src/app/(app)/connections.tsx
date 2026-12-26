import * as Linking from 'expo-linking';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import type { Metadata } from 'expo-router/server';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import { Platform, View } from 'react-native';

import { ConnectorRow, NextRow, type ShownConnector } from '@/components/connections/connector-row';
import { SectionScreen } from '@/components/shell/section-screen';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import {
  completeConnector,
  disconnectConnector,
  listConnectors,
  type ReturnParams,
  setNewMailAlerts,
  startConnector,
} from '@/lib/connectors/api';
import type { Message } from '@/lib/message';
import { useAuth } from '@/providers/auth-provider';

/** What is shown until the server has said how it is. */
const NOT_ASKED_YET: ShownConnector[] = [
  { id: 'gmail', name: 'Gmail', status: 'unknown', account: null, newMailAlerts: false },
];

export function generateMetadata(): Metadata {
  return { title: 'Connections · Dolphin', robots: { index: false } };
}

export default function ConnectionsScreen() {
  const { user } = useAuth();
  const userId = user?.id;
  const router = useRouter();
  const { attempt, session_uri, status } = useLocalSearchParams<ReturnParams>();
  const isReturning = Boolean(attempt || session_uri || status);

  const [connectors, setConnectors] = useState(NOT_ASKED_YET);
  const [isLeaving, setIsLeaving] = useState(false);
  const [error, setError] = useState<{ message: Message; canReload: boolean } | null>(null);

  const load = useCallback(async () => {
    if (!userId) return;
    try {
      setConnectors(await listConnectors(userId));
      setError((current) => (current?.canReload ? null : current));
    } catch (cause) {
      setError({ message: messageOf('Could not load your connections', cause), canReload: true });
    }
  }, [userId]);

  useFocusEffect(
    useCallback(() => {
      if (!isReturning) void load();
    }, [isReturning, load]),
  );

  // On the web the page was gone meanwhile, and what came of it is in the address.
  useEffect(() => {
    if (!userId || !isReturning) return;
    completeConnector(userId, { attempt, session_uri, status })
      .then(() => setError(null))
      .catch((cause) => setError(notConnected(cause)))
      // Without it in the address, the screen loads what there is now.
      .then(() => router.replace('/connections'));
  }, [userId, isReturning, attempt, session_uri, status, router]);

  // Going back in the browser shows the page as it was left.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const stay = () => setIsLeaving(false);
    window.addEventListener('pageshow', stay);
    return () => window.removeEventListener('pageshow', stay);
  }, []);

  function replace(next: ShownConnector) {
    setConnectors((all) => all.map((one) => (one.id === next.id ? next : one)));
  }

  async function connect({ id }: ShownConnector) {
    if (!userId) return;
    setError(null);
    setIsLeaving(true);
    try {
      const isWeb = Platform.OS === 'web';
      const returnUrl = isWeb ? `${window.location.origin}/connections` : Linking.createURL('/connections');
      const url = await startConnector(userId, id, returnUrl);
      if (isWeb) {
        window.location.assign(url);
        return;
      }
      const result = await WebBrowser.openAuthSessionAsync(url, returnUrl);
      if (result.type === 'success') {
        const connected = await completeConnector(userId, paramsIn(result.url));
        if (connected) replace(connected);
      }
    } catch (cause) {
      setError(notConnected(cause));
    }
    setIsLeaving(false);
  }

  async function disconnect({ id, name }: ShownConnector) {
    if (!userId) return;
    setError(null);
    try {
      const { isRevoked } = await disconnectConnector(userId, id);
      if (!isRevoked) {
        setError({
          message: {
            title: `${name} is disconnected`,
            advice: 'Google did not confirm it. To be sure, remove Composio under Security in your Google Account.',
          },
          canReload: false,
        });
      }
    } catch (cause) {
      setError({ message: messageOf(`${name} is still connected`, cause), canReload: false });
    }
    await load();
  }

  async function changeAlerts(connector: ShownConnector, isOn: boolean) {
    if (!userId) return;
    replace({ ...connector, newMailAlerts: isOn });
    try {
      replace(await setNewMailAlerts(userId, connector.id, isOn));
      setError(null);
    } catch (cause) {
      replace(connector);
      setError({ message: messageOf('Could not change the alerts', cause), canReload: false });
    }
  }

  return (
    <SectionScreen title="Connections" intro="The apps Dolphin can use for you.">
      {error ? (
        <Alert
          tone="destructive"
          message={error.message}
          action={error.canReload ? <Button title="Try again" onPress={() => void load()} /> : undefined}
        />
      ) : null}
      <View className="gap-3">
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          {connectors.map((connector) => (
            <ConnectorRow
              key={connector.id}
              connector={connector}
              waitingFor={isReturning ? 'Connecting…' : isLeaving ? 'Opening…' : null}
              onConnect={() => void connect(connector)}
              onDisconnect={() => disconnect(connector)}
              onChangeAlerts={(isOn) => void changeAlerts(connector, isOn)}
            />
          ))}
          <NextRow icon="calendar" name="Google Calendar" />
          <NextRow icon="file" name="Google Drive" />
        </View>
        <Text variant="note" tone="soft" className="px-1">
          Google will show the name Composio, the service that keeps your sign-in safe. Dolphin sends mail only when
          you ask it to.
        </Text>
      </View>
    </SectionScreen>
  );
}

function paramsIn(url: string): ReturnParams {
  const { queryParams } = Linking.parse(url);
  const read = (name: string) => {
    const value = queryParams?.[name];
    return typeof value === 'string' ? value : undefined;
  };
  return { attempt: read('attempt'), session_uri: read('session_uri'), status: read('status') };
}

function notConnected(cause: unknown) {
  return { message: messageOf('Gmail is not connected', cause), canReload: false };
}

function messageOf(title: string, cause: unknown): Message {
  return { title, advice: cause instanceof Error ? cause.message : undefined };
}
