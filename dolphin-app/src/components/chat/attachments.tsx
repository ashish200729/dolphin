import { Image, View } from 'react-native';

import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { aboutFile } from '@/lib/attachments/file-kind';
import type { Attachment } from '@/lib/chat/types';
import { usePicture } from '@/providers/attachments-provider';

/** Both fit beside the edge of the smallest phone, and are as wide as two small ones with their gap. */
const LARGE = { width: 220, minHeight: 90, maxHeight: 300 };
const SMALL = 107;

/** What the user sent with a message, above their words. Each has its place before it has loaded. */
export function MessageFiles({ files }: { files: Attachment[] }) {
  const pictures = files.filter(({ kind }) => kind === 'image');
  const others = files.filter(({ kind }) => kind !== 'image');

  return (
    <View className="gap-1.5">
      {pictures.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5" style={{ maxWidth: LARGE.width }}>
          {pictures.map((file) => (
            <Picture key={file.id} file={file} isAlone={pictures.length === 1} />
          ))}
        </View>
      ) : null}
      {others.map((file) => (
        <FileLine key={file.id} file={file} />
      ))}
    </View>
  );
}

function Picture({ file: { id, name, width, height }, isAlone }: { file: Attachment; isAlone: boolean }) {
  const source = usePicture(id);
  const ownHeight = width && height ? (LARGE.width * height) / width : LARGE.width;
  const size = isAlone
    ? {
        width: LARGE.width,
        height: Math.round(Math.min(LARGE.maxHeight, Math.max(LARGE.minHeight, ownHeight))),
      }
    : { width: SMALL, height: SMALL };

  return (
    <View className="items-center justify-center overflow-hidden rounded-[14px] bg-muted" style={size}>
      {source ? (
        <Image accessibilityLabel={name} alt={name} resizeMode="cover" source={source} style={size} />
      ) : source === null ? (
        <View accessible accessibilityLabel={`${name} could not be loaded`}>
          <Icon name="image" size={20} className="text-soft-foreground" />
        </View>
      ) : null}
    </View>
  );
}

function FileLine({ file }: { file: Attachment }) {
  return (
    <View accessible className="max-w-[260px] flex-row items-center gap-2.5 rounded-[14px] bg-card p-2 pr-3.5">
      <View className="size-9 items-center justify-center rounded-[10px] bg-muted">
        <Icon name="file" size={18} className="text-soft-foreground" />
      </View>
      <View className="shrink">
        <Text variant="label" numberOfLines={1} ellipsizeMode="middle">
          {file.name}
        </Text>
        <Text variant="note" tone="soft" numberOfLines={1}>
          {aboutFile(file)}
        </Text>
      </View>
    </View>
  );
}
