import { type ReactNode, useState } from 'react';
import { View } from 'react-native';

import { GmailLogo } from '@/components/gmail-logo';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import type { IconName } from '@/components/ui/icon-paths';
import { Reveal } from '@/components/ui/motion';
import { cn } from '@/components/ui/styles';
import { Text } from '@/components/ui/text';
import { Toggle } from '@/components/ui/toggle';
import type { Connector, ConnectorId } from '@/lib/connectors/api';

const ABOUT: Record<ConnectorId, { logo: ReactNode; does: string }> = {
  gmail: { logo: <GmailLogo />, does: 'Read, write and tidy mail' },
};

/** `unknown`: the server has not said yet how it is. */
export type ShownConnector = Omit<Connector, 'status'> & { status: Connector['status'] | 'unknown' };

interface ConnectorRowProps {
  connector: ShownConnector;
  /** What to say while the user is off to agree, or just back. */
  waitingFor: string | null;
  onConnect: () => void;
  onDisconnect: () => Promise<void>;
  onChangeAlerts: (isOn: boolean) => void;
}

/** One app: what it is for, or whose it is, and the one thing to do about it. */
export function ConnectorRow({
  connector,
  waitingFor,
  onConnect,
  onDisconnect,
  onChangeAlerts,
}: ConnectorRowProps) {
  const { id, name, status, newMailAlerts } = connector;
  const [isOpen, setIsOpen] = useState(false);
  const isConnected = status === 'active';
  const canConnect = status === 'not_connected' || status === 'reconnect' || waitingFor !== null;

  return (
    <View>
      <View className="min-h-16 flex-row items-center gap-3 px-3.5 py-2.5">
        <Tile>{ABOUT[id].logo}</Tile>
        <View className="min-w-0 flex-1">
          <Text variant="title">{name}</Text>
          <Detail connector={connector} />
        </View>
        {isConnected ? (
          <Button title={isOpen ? 'Done' : 'Manage'} variant="ghost" onPress={() => setIsOpen(!isOpen)} />
        ) : canConnect ? (
          <Button
            title={status === 'reconnect' ? 'Reconnect' : 'Connect'}
            variant="primary"
            busyTitle={waitingFor ?? undefined}
            onPress={onConnect}
          />
        ) : null}
      </View>
      <Reveal>
        {status === 'reconnect' || (isConnected && isOpen) ? (
          <View className="ml-[62px] gap-3 border-t border-border py-3 pr-3.5">
            {isConnected ? (
              <View className="flex-row items-center gap-4">
                <View className="flex-1">
                  <Text variant="label">New mail alerts</Text>
                  <Text variant="note" tone="muted">
                    On your phone, for important mail
                  </Text>
                </View>
                <Toggle label="New mail alerts" isOn={newMailAlerts} onChange={onChangeAlerts} />
              </View>
            ) : null}
            <Disconnect onDisconnect={onDisconnect} />
          </View>
        ) : null}
      </Reveal>
    </View>
  );
}

function Detail({ connector: { id, status, account } }: Pick<ConnectorRowProps, 'connector'>) {
  if (status === 'active') {
    return (
      <View className="flex-row items-center gap-1">
        <Icon name="check" size={14} className="text-success" />
        <Text accessibilityLabel={`Connected as ${account}`} variant="note" tone="soft" numberOfLines={1} className="shrink">
          {account}
        </Text>
      </View>
    );
  }
  const [text, tone] =
    status === 'reconnect'
      ? (['Google has signed Dolphin out', 'warning'] as const)
      : ([status === 'unavailable' ? 'Not set up on this server' : ABOUT[id].does, 'muted'] as const);
  return (
    <Text variant="note" tone={tone} numberOfLines={2}>
      {text}
    </Text>
  );
}

/** Asks once more, because connecting it again takes a while. */
function Disconnect({ onDisconnect }: { onDisconnect: () => Promise<void> }) {
  const [step, setStep] = useState<'idle' | 'sure' | 'busy'>('idle');

  async function confirm() {
    setStep('busy');
    await onDisconnect();
    setStep('idle');
  }

  return (
    <View className="flex-row flex-wrap items-center gap-2">
      <Text variant="note" tone="muted" numberOfLines={1} className="min-w-0 flex-1">
        {step === 'idle' ? 'Stop using this account' : 'Are you sure?'}
      </Text>
      {step === 'sure' ? <Button title="Keep" variant="ghost" onPress={() => setStep('idle')} /> : null}
      <Button
        title="Disconnect"
        busyTitle={step === 'busy' ? 'Disconnecting…' : undefined}
        onPress={() => (step === 'idle' ? setStep('sure') : void confirm())}
      />
    </View>
  );
}

/** An app that cannot be connected yet. */
export function NextRow({ icon, name }: { icon: IconName; name: string }) {
  return (
    <View className="ml-[62px] h-14 flex-row items-center border-t border-border pr-3.5">
      <Tile className="absolute left-[-48px]">
        <Icon name={icon} className="text-muted-foreground" />
      </Tile>
      <Text variant="title" tone="muted" className="flex-1">
        {name}
      </Text>
      <Text variant="note" tone="muted">
        Soon
      </Text>
    </View>
  );
}

function Tile({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <View
      className={cn(
        'size-9 items-center justify-center rounded-[10px] border border-border bg-background',
        className,
      )}>
      {children}
    </View>
  );
}
