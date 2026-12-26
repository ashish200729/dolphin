import { Image, ScrollView, View } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';

import { Icon } from '@/components/ui/icon';
import { EASE_OUT, Press, TravelDot } from '@/components/ui/motion';
import { cn, FOCUS_RING } from '@/components/ui/styles';
import { Text } from '@/components/ui/text';
import type { DraftFile } from '@/lib/attachments/draft';
import { aboutFile } from '@/lib/attachments/file-kind';

interface DraftFilesProps {
  files: DraftFile[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}

const ARRIVE = { from: { opacity: 0, transform: [{ scale: 0.9 }] } };

/** The files that go with the next message, in one row that can be scrolled. */
export function DraftFiles({ files, onRemove, onRetry }: DraftFilesProps) {
  const isMotionReduced = useReducedMotion();

  return (
    <ScrollView
      horizontal
      accessibilityLabel="Files to send"
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-2 px-2.5 pb-1 pt-2.5">
      {files.map((file) => (
        <Animated.View
          key={file.id}
          style={
            !isMotionReduced && {
              animationName: ARRIVE,
              animationDuration: '260ms',
              animationTimingFunction: EASE_OUT,
            }
          }>
          {file.kind === 'image' ? <PictureTile file={file} /> : <FileTile file={file} />}
          {file.status === 'failed' ? (
            <Press
              accessibilityLabel={`${file.name} was not uploaded. Try again`}
              accessibilityRole="button"
              onPress={() => onRetry(file.id)}
              className={cn('absolute inset-0 rounded-2xl', FOCUS_RING)}
              surfaceClassName="h-16 rounded-2xl">
              {null}
            </Press>
          ) : null}
          <Press
            accessibilityLabel={`Remove ${file.name}`}
            accessibilityRole="button"
            hitSlop={{ top: 10, right: 6, bottom: 12, left: 12 }}
            onPress={() => onRemove(file.id)}
            pressedScale={0.9}
            className={cn('absolute right-1 top-1 rounded-full', FOCUS_RING)}
            surfaceClassName="size-5 items-center justify-center rounded-full bg-primary web:hover:bg-primary-hover">
            <Icon name="close" size={12} className="text-primary-foreground" />
          </Press>
        </Animated.View>
      ))}
    </ScrollView>
  );
}

function PictureTile({ file: { name, uri, status } }: { file: DraftFile }) {
  return (
    <View
      accessible
      accessibilityLabel={name}
      accessibilityState={{ busy: status === 'uploading' }}
      className="size-16 items-center justify-center overflow-hidden rounded-2xl bg-muted">
      {uri ? (
        <Image
          alt={name}
          resizeMode="cover"
          source={{ uri }}
          style={{ position: 'absolute', width: 64, height: 64, opacity: status === 'ready' ? 1 : 0.45 }}
        />
      ) : null}
      {status === 'uploading' ? <TravelDot /> : null}
      {status === 'failed' ? (
        <View className="size-8 items-center justify-center rounded-full bg-destructive-surface">
          <Icon name="retry" className="text-destructive" />
        </View>
      ) : null}
      {/* A page of paper is as white as what it lies on. */}
      <View className="absolute inset-0 rounded-2xl border border-border" pointerEvents="none" />
    </View>
  );
}

function FileTile({ file }: { file: DraftFile }) {
  const isUploading = file.status === 'uploading';
  const isFailed = file.status === 'failed';

  return (
    <View
      accessible
      accessibilityLabel={`${file.name}. ${aboutFile(file)}`}
      accessibilityState={{ busy: isUploading }}
      className={cn(
        'h-16 w-[216px] flex-row items-center gap-2.5 rounded-2xl pl-3 pr-8',
        isFailed ? 'bg-destructive-surface' : 'bg-muted',
      )}>
      <View className="size-9 items-center justify-center rounded-[10px] bg-card">
        {isUploading ? (
          <TravelDot />
        ) : (
          <Icon
            name={isFailed ? 'retry' : 'file'}
            size={18}
            className={isFailed ? 'text-destructive' : 'text-soft-foreground'}
          />
        )}
      </View>
      <View className="shrink">
        <Text variant="label" numberOfLines={1} ellipsizeMode="middle">
          {file.name}
        </Text>
        <Text variant="note" tone={isFailed ? 'destructive' : 'soft'} numberOfLines={1}>
          {isUploading ? 'Uploading' : isFailed ? 'Try again' : aboutFile(file)}
        </Text>
      </View>
    </View>
  );
}
