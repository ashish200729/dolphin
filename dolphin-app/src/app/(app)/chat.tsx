import type { Metadata } from 'expo-router/server';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, useWindowDimensions, View } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Composer } from '@/components/chat/composer';
import { EmptyState } from '@/components/chat/empty-state';
import { InlineApprovalCard } from '@/components/chat/inline-approval-card';
import { Thread, type ThreadHandle } from '@/components/chat/thread';
import { KeyboardDock } from '@/components/keyboard/keyboard';
import { PageTitle } from '@/components/page-title';
import { useStageHeight } from '@/components/shell/dolphin-stage';
import { Alert } from '@/components/ui/alert';
import { Button, IconButton } from '@/components/ui/button';
import { Fade } from '@/components/ui/fade';
import { Appear, TravelDot } from '@/components/ui/motion';
import { latestReplyOf } from '@/lib/chat/changes';
import { useAuth } from '@/providers/auth-provider';
import { useCall } from '@/providers/call-provider';
import { useChat } from '@/providers/chat-provider';

const ROOMY = { width: 768, height: 600 };
const KEYBOARD_GAP = 8;
const IS_WEB = Platform.OS === 'web';
const ANNOUNCEMENTS = {
  finished: 'Dolphin replied',
  failed: 'Dolphin could not reply',
  paused: 'Reply paused',
  stopped: 'Reply stopped',
  working: null,
};

export function generateMetadata(): Metadata {
  return { title: 'Chat · Dolphin', robots: { index: false } };
}

export default function ChatScreen() {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { isReady, loadError, messages, notice, session, ...thread } = useChat();

  const { user } = useAuth();
  const { state: callState, call, session: callSession } = useCall();
  const isEmpty = isReady && messages.length === 0;
  const stageHeight = useStageHeight();
  const bottomPadding = Math.max(insets.bottom, IS_WEB ? 16 : 12);
  const threadRef = useRef<ThreadHandle>(null);
  const [isAwayFromEnd, setIsAwayFromEnd] = useState(false);
  const [dockHeight, setDockHeight] = useState(0);
  const sharedDockHeight = useSharedValue(0);
  const dock = useMemo(
    () => ({
      height: dockHeight,
      sharedHeight: sharedDockHeight,
      offset: bottomPadding - KEYBOARD_GAP,
    }),
    [bottomPadding, dockHeight, sharedDockHeight],
  );
  const latestReply = latestReplyOf(messages);
  const replyStatus = latestReply?.status ?? null;
  const replyId = latestReply?.id;

  useEffect(() => {
    const announcement = replyStatus && ANNOUNCEMENTS[replyStatus];
    if (announcement) {
      AccessibilityInfo.announceForAccessibility(announcement);
    }
  }, [replyId, replyStatus]);

  return (
    <View
      role="main"
      className="flex-1"
      style={{ paddingLeft: insets.left, paddingRight: insets.right }}>
      <PageTitle>Chat · Dolphin</PageTitle>
      {isEmpty ? (
        <View className="w-full max-w-3xl flex-1 self-center">
          <EmptyState
            isRoomy={width >= ROOMY.width && height >= ROOMY.height}
            top={stageHeight}
            dock={dock}
            onPick={session.send}
          />
        </View>
      ) : isReady ? (
        <Thread
          ref={threadRef}
          top={stageHeight}
          dock={dock}
          messages={messages}
          session={session}
          onAwayFromEnd={setIsAwayFromEnd}
          {...thread}
        />
      ) : (
        <View className="w-full max-w-[520px] flex-1 items-center justify-center self-center px-4">
          {loadError ? (
            <View className="w-full">
              <Alert
                tone="destructive"
                message={loadError}
                action={<Button title="Try again" icon="retry" onPress={session.open} />}
              />
            </View>
          ) : (
            <View accessibilityLabel="Loading your chat">
              <TravelDot />
            </View>
          )}
        </View>
      )}
      <KeyboardDock offset={dock.offset}>
        <Fade to="bottom" className="absolute inset-0" />
        <View
          onLayout={({ nativeEvent }) => {
            const { height: dockHeight } = nativeEvent.layout;
            sharedDockHeight.set(dockHeight);
            // It changes with every frame while the message box grows.
            // An empty chat is short, and needs its height from the start.
            setDockHeight((known) => (IS_WEB || isEmpty || known === 0 ? dockHeight : known));
          }}
          pointerEvents="box-none"
          className="w-full max-w-3xl self-center px-4 pt-3 md:px-6"
          style={{ paddingBottom: bottomPadding }}>
          {isAwayFromEnd && !isEmpty ? (
            <View className="absolute -top-9 self-center">
              <Appear className="rounded-full border border-border bg-card shadow-dock">
                <IconButton
                  icon="arrowDown"
                  label="Go to latest"
                  onPress={() => threadRef.current?.scrollToEnd()}
                />
              </Appear>
            </View>
          ) : null}
          {notice ? (
            <View className="pb-3">
              <Alert tone="destructive" message={notice} />
            </View>
          ) : null}
          <InlineApprovalCard
            userId={user?.id}
            replyId={replyId}
            replyStatus={replyStatus}
            onDecided={() => {
              void session.open();
            }}
          />
          <Composer
            isReady={isReady}
            replyStatus={replyStatus}
            onSend={session.send}
            onPause={session.pause}
            onResume={session.resume}
            isOnCall={callState !== null && callState.phase !== 'ended'}
            onCall={call}
            onHangUp={callSession.hangUp}
          />
        </View>
      </KeyboardDock>
    </View>
  );
}
