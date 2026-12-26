import { type ComponentRef, memo, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Platform, Pressable, TextInput, type TextInputKeyPressEvent, View } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';

import { DraftFiles } from '@/components/chat/draft-files';
import { SEND_BUTTON_ID } from '@/components/chat/take-off';
import { IconButton, type IconButtonProps } from '@/components/ui/button';
import { Glass } from '@/components/ui/glass';
import { Icon } from '@/components/ui/icon';
import { EASE_OUT, Press, Reveal, SPRING } from '@/components/ui/motion';
import { cn, FOCUS_RING, HOVER } from '@/components/ui/styles';
import { Text } from '@/components/ui/text';
import { MOST_FILES } from '@/lib/attachments/file-kind';
import { FILE_SOURCES, type FileSource, PickError } from '@/lib/attachments/pick';
import type { Attachment, ReplyStatus } from '@/lib/chat/types';
import { forgetFirstTask, readFirstTask } from '@/lib/first-task';
import { useDraft, useDraftState } from '@/providers/attachments-provider';

interface ComposerProps {
  isReady: boolean;
  replyStatus: ReplyStatus | null;
  onSend: (text: string, attachments: Attachment[]) => void;
  onPause: () => void;
  onResume: () => void;
  isOnCall: boolean;
  onCall: () => void;
  onHangUp: () => void;
}

/** The server allows the same. */
const MAX_LENGTH = 20_000;
/** The button is 36px in 8px of space, so its curve runs along the corner of the glass. */
const RADIUS = 26;
const LINE_HEIGHT = 40;

/**
 * iOS puts all the extra room of a line height above the text, and Android none of it around the
 * placeholder. So there the text keeps its own height, 1.22 of its size, with the same room around it.
 */
const CENTERED = Platform.OS !== 'web' && {
  paddingVertical: (LINE_HEIGHT - 16 * 1.22) / 2,
  includeFontPadding: false,
  textAlignVertical: 'center' as const,
};

const HAS_KEYBOARD =
  Platform.OS === 'web' &&
  typeof window !== 'undefined' &&
  window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/** Remembered, because the screen renders again with each word of a reply. */
export const Composer = memo(function Composer({
  isReady,
  replyStatus,
  onSend,
  onPause,
  onResume,
  isOnCall,
  onCall,
  onHangUp,
}: ComposerProps) {
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const isMotionReduced = useReducedMotion();
  // A visitor can type their first task before they have an account.
  const [text, setText] = useState(readFirstTask);
  const [isFocused, setIsFocused] = useState(false);
  const [height, setHeight] = useState(LINE_HEIGHT);
  const draft = useDraft();
  const { files, notice } = useDraftState();
  const [isPicking, setIsPicking] = useState(false);
  /** The user has sent the message, and a file of it is still on its way to the server. */
  const [isWaiting, setIsWaiting] = useState(false);
  const trimmedText = text.trim();
  const hasContent = trimmedText !== '' || files.length > 0;
  const excess = trimmedText.length - MAX_LENGTH;
  const failed = files.filter(({ status }) => status === 'failed').length;
  const isUploading = files.some(({ status }) => status === 'uploading');
  const canSend = isReady && hasContent && excess <= 0 && failed === 0 && !isWaiting;

  useEffect(forgetFirstTask, []);

  function deliver() {
    onSend(trimmedText, draft.take());
    setText('');
    setIsPicking(false);
  }

  function handleSend() {
    if (!canSend) return;
    if (!isUploading) return deliver();
    draft.tell(null);
    setIsWaiting(true);
  }

  const sendOnceThere = useEffectEvent(() => {
    const { files, notice } = draft.getState();
    setIsWaiting(false);
    // Without a file that the server refused, it would not be the message that the user meant.
    const isWhole = notice === null && files.every(({ status }) => status === 'ready');
    if (isWhole && excess <= 0 && (trimmedText || files.length > 0)) deliver();
  });
  useEffect(() => {
    if (!isWaiting) return;
    let isOver = false;
    const check = () => {
      if (isOver || draft.getState().files.some(({ status }) => status === 'uploading')) return;
      // Sending it empties the draft, which would call this again.
      isOver = true;
      sendOnceThere();
    };
    const unsubscribe = draft.subscribe(check);
    // The last file may have arrived just before this listens.
    queueMicrotask(check);
    return () => {
      isOver = true;
      unsubscribe();
    };
  }, [draft, isWaiting]);

  async function pickFrom({ pick }: FileSource) {
    setIsPicking(false);
    try {
      draft.add(await pick());
    } catch (error) {
      console.warn(error);
      draft.tell(error instanceof PickError ? error.message : 'This could not be opened. Try again.');
    }
  }

  function handlePlus() {
    if (FILE_SOURCES.length === 1) void pickFrom(FILE_SOURCES[0]);
    else setIsPicking(!isPicking);
  }

  /** One button for the whole chat: it always does what makes sense now, or stays away. */
  function mainAction(): Pick<IconButtonProps, 'icon' | 'label' | 'onPress' | 'disabled'> {
    if (!hasContent && replyStatus === 'working') {
      return { icon: 'pause', label: 'Pause', onPress: onPause };
    }
    if (!hasContent && replyStatus === 'paused') {
      return { icon: 'play', label: 'Resume', onPress: onResume };
    }
    if (!hasContent && isOnCall) return { icon: 'hangUp', label: 'Hang up', onPress: onHangUp };
    if (!hasContent) return { icon: 'phone', label: 'Call Dolphin', onPress: onCall, disabled: !isReady };
    return { icon: 'arrowUp', label: 'Send', onPress: handleSend, disabled: !canSend };
  }

  function handleKeyPress(event: TextInputKeyPressEvent) {
    const { key, keyCode, shiftKey, isComposing } = event.nativeEvent as unknown as KeyboardEvent;
    // Safari says with the key code alone that Enter only picked a suggested word.
    const isPickingWord = isComposing || keyCode === 229;
    if (HAS_KEYBOARD && key === 'Enter' && !shiftKey && !isPickingWord) {
      event.preventDefault();
      handleSend();
    }
  }

  const action = mainAction();
  const isButtonShown = !action.disabled || hasContent;
  const problem =
    excess > 0
      ? `Too long to send. Shorten it by ${excess.toLocaleString()} characters.`
      : failed > 0
        ? `${failed === 1 ? 'A file' : `${failed} files`} did not upload. Try again, or remove it.`
        : notice;

  return (
    <View>
      <Glass radius={RADIUS} isFocused={isFocused}>
        <Reveal>
          {files.length > 0 ? (
            <DraftFiles files={files} onRemove={draft.remove} onRetry={draft.retry} />
          ) : null}
        </Reveal>
        <Reveal>
          {isPicking ? <SourcePicker onPick={(source) => void pickFrom(source)} /> : null}
        </Reveal>
        <Pressable
          accessible={false}
          onPress={() => inputRef.current?.focus()}
          tabIndex={-1}
          className="flex-row items-end px-[7px] py-[5px] web:cursor-text web:outline-none">
          <View className="my-0.5 mr-1.5">
            <IconButton
              icon={isPicking ? 'close' : 'plus'}
              label={isPicking ? 'Close' : 'Attach photos and files'}
              onPress={handlePlus}
              disabled={!isPicking && files.length >= MOST_FILES}
            />
          </View>
          <Animated.View
            style={[
              { flex: 1, height, overflow: 'hidden' },
              !isMotionReduced && {
                transitionProperty: 'height',
                transitionDuration: '200ms',
                transitionTimingFunction: EASE_OUT,
              },
            ]}>
            <TextInput
              ref={inputRef}
              accessibilityLabel="Message Dolphin"
              autoFocus={HAS_KEYBOARD}
              multiline
              onBlur={() => setIsFocused(false)}
              onChangeText={setText}
              onFocus={() => setIsFocused(true)}
              onKeyPress={handleKeyPress}
              onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
              placeholder="Ask in any language"
              placeholderTextColorClassName="accent-muted-foreground"
              className="absolute inset-x-0 top-0 max-h-[168px] min-h-10 pr-3 font-sans text-[16px] text-foreground web:py-2 web:leading-6 web:field-sizing-content web:resize-none web:caret-foreground web:outline-none"
              {...(Platform.OS === 'web' && { rows: 1 })}
              {...(Platform.OS === 'ios' && { selectionColorClassName: 'accent-foreground' })}
              style={CENTERED}
              value={text}
            />
          </Animated.View>
          <Animated.View
            nativeID={SEND_BUTTON_ID}
            pointerEvents={isButtonShown ? 'auto' : 'none'}
            style={[
              { marginVertical: 2 },
              { opacity: isButtonShown ? 1 : 0, transform: [{ scale: isButtonShown ? 1 : 0.5 }] },
              !isMotionReduced && {
                transitionProperty: ['opacity', 'transform'],
                transitionDuration: isButtonShown ? ['160ms', '420ms'] : ['120ms', '160ms'],
                transitionTimingFunction: [EASE_OUT, isButtonShown ? SPRING : EASE_OUT],
              },
            ]}>
            <IconButton variant="primary" {...action} />
          </Animated.View>
        </Pressable>
      </Glass>
      <Reveal>
        {problem ? (
          <Text
            accessibilityLiveRegion="polite"
            variant="note"
            tone="destructive"
            className="pt-2 text-center tabular-nums">
            {problem}
          </Text>
        ) : null}
      </Reveal>
    </View>
  );
});

/** On a phone, where photos, the camera and files are three different places. */
function SourcePicker({ onPick }: { onPick: (source: FileSource) => void }) {
  return (
    <View className="flex-row gap-2 px-2.5 pb-1 pt-2.5">
      {FILE_SOURCES.map((source) => (
        <Press
          key={source.title}
          accessibilityRole="button"
          onPress={() => onPick(source)}
          className={cn('flex-1 rounded-2xl', FOCUS_RING)}
          surfaceClassName={cn('h-16 items-center justify-center gap-1 rounded-2xl bg-muted', HOVER)}>
          <Icon name={source.icon} size={20} className="text-foreground" />
          <Text variant="status">{source.title}</Text>
        </Press>
      ))}
    </View>
  );
}
