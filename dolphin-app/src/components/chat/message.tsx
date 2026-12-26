import { useState } from 'react';
import { Platform, Pressable, View } from 'react-native';

import { MessageFiles } from '@/components/chat/attachments';
import { CallCard } from '@/components/chat/call-card';
import { Reply } from '@/components/chat/reply';
import { ReplyTray, StepList } from '@/components/chat/reply-tray';
import { BUBBLE, BUBBLE_PLACE } from '@/components/chat/rise';
import { TakeOff } from '@/components/chat/take-off';
import { Alert } from '@/components/ui/alert';
import { Button, TextLink } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Appear, Reveal } from '@/components/ui/motion';
import { cn } from '@/components/ui/styles';
import { Text } from '@/components/ui/text';
import { REPLY_FAILURES } from '@/lib/chat/errors';
import { toAgentStep } from '@/lib/chat/labels';
import type { ChatSession } from '@/lib/chat/session';
import type { AssistantMessage, UserMessage } from '@/lib/chat/types';
import { toPlainText } from '@/lib/markdown/plain-text';
import { HAS_TOUCH } from '@/lib/touch';

interface UserMessageViewProps {
  message: UserMessage;
  session: ChatSession;
  /** See `TakeOff`. */
  getDrop: () => number;
}

export function UserMessageView({ message, session, getDrop }: UserMessageViewProps) {
  // Only a message that is on its way now, not one that was there when the chat opened.
  const [isJustSent] = useState(message.delivery === 'sending');
  if (message.call) return <CallCard call={message.call} />;

  const { text, attachments = [] } = message;
  const words = (
    <View aria-label="You" role="article">
      {attachments.length > 0 ? (
        <View className={cn('p-1.5', text && 'pb-0')}>
          <MessageFiles files={attachments} />
        </View>
      ) : null}
      {text ? (
        <View className="px-3.5 py-2">
          <Text selectable variant="message" className="web:wrap-anywhere">
            {text}
          </Text>
        </View>
      ) : null}
    </View>
  );

  return (
    <View className="gap-1.5">
      {isJustSent ? (
        <TakeOff getDrop={getDrop}>{words}</TakeOff>
      ) : (
        <Appear className={cn(BUBBLE_PLACE, BUBBLE)}>{words}</Appear>
      )}
      {message.delivery === 'failed' ? (
        <View accessibilityRole="alert" className="flex-row items-center gap-2 self-end">
          <Icon name="alert" size={14} className="text-destructive" />
          <Text variant="small" tone="destructive">
            Not sent
          </Text>
          <TextLink title="Send again" onPress={() => session.sendAgain(message.id)} />
        </View>
      ) : null}
    </View>
  );
}

interface AssistantMessageViewProps {
  message: AssistantMessage;
  isLatest: boolean;
  isConnectionLost: boolean;
  session: ChatSession;
}

export function AssistantMessageView({
  message,
  isLatest,
  isConnectionLost,
  session,
}: AssistantMessageViewProps) {
  const { status, text, failure } = message;
  const [isPicked, setIsPicked] = useState(false);
  const [isStepsOpen, setIsStepsOpen] = useState(false);
  const steps = message.steps.map(toAgentStep);
  const isShown = isLatest || isPicked;
  // Lets the message it answers land first.
  const [delay] = useState(status === 'working' && !text ? 420 : 0);

  const tray =
    status === 'failed' || (Platform.OS !== 'web' && !isShown) ? null : (
      <ReplyTray
        getText={text ? () => toPlainText(text) : null}
        onRetry={isLatest ? session.retry : null}
        onSteps={steps.length > 0 ? () => setIsStepsOpen(!isStepsOpen) : null}
        isStepsOpen={isStepsOpen}
        isWaiting={!isShown}
      />
    );
  const reply = (
    <Reply message={message} isConnectionLost={isConnectionLost} tray={tray}>
      <Reveal>{isStepsOpen ? <StepList steps={steps} /> : null}</Reveal>
      {status === 'paused' || status === 'stopped' ? (
        <View className="flex-row items-center self-start pl-1.5 pt-0.5">
          <Text variant="note" tone="soft">
            {status === 'paused' ? 'Paused' : 'Stopped'}
          </Text>
          {/* With no bubble there is nothing for the buttons to stand beside. */}
          {text ? null : tray}
        </View>
      ) : null}
      {status === 'failed' ? (
        <View className="max-w-[520px] pt-1">
          <Alert
            tone="destructive"
            message={REPLY_FAILURES[failure ?? 'internal'] ?? REPLY_FAILURES.internal}
            action={
              isLatest ? (
                <Button title="Try again" icon="retry" onPress={session.retry} />
              ) : undefined
            }
          />
        </View>
      ) : null}
    </Reply>
  );

  return (
    <Appear delay={delay}>
      <View aria-label="Dolphin" role="article" className="group">
        {HAS_TOUCH && !isLatest ? (
          <Pressable accessible={false} tabIndex={-1} onPress={() => setIsPicked(!isPicked)}>
            {reply}
          </Pressable>
        ) : (
          reply
        )}
      </View>
    </Appear>
  );
}
