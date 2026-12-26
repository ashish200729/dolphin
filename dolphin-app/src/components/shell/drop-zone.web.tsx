import { usePathname, useRouter } from 'expo-router';
import { useEffect, useEffectEvent, useState } from 'react';
import { View } from 'react-native';

import { Icon } from '@/components/ui/icon';
import { Appear } from '@/components/ui/motion';
import { Text } from '@/components/ui/text';
import { WHAT_CAN_BE_READ } from '@/lib/attachments/file-kind';
import { toPickedFiles } from '@/lib/attachments/pick.web';
import { useDraft } from '@/providers/attachments-provider';

/** Browsers say again and again that something is held over the page, and not always that it has left. */
const GONE_AFTER_MS = 700;

/**
 * Files can be dropped anywhere in the window, on every screen, and pasted in the chat. Without this the browser
 * would open a dropped file in place of the app.
 */
export function DropZone() {
  const draft = useDraft();
  const router = useRouter();
  const isInChat = usePathname() === '/chat';
  const [isOver, setIsOver] = useState(false);

  const attach = useEffectEvent((files: File[]) => {
    if (files.length === 0) return;
    draft.add(toPickedFiles(files));
    if (!isInChat) router.navigate('/chat');
  });
  const tellAboutFolder = useEffectEvent(() => {
    draft.tell('A folder cannot be attached. Open it, and drop the files that are in it.');
    if (!isInChat) router.navigate('/chat');
  });
  const paste = useEffectEvent((event: ClipboardEvent) => {
    const data = event.clipboardData;
    // Word and Excel put a picture of the text beside the text, and the text is what is meant.
    if (!isInChat || !data || data.files.length === 0 || data.types.includes('text/plain')) return;
    event.preventDefault();
    attach([...data.files]);
  });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A picture of the page itself looks like a file to the browser.
    let isFromHere = false;
    const isFile = (event: DragEvent) =>
      !isFromHere && event.dataTransfer !== null && event.dataTransfer.types.includes('Files');
    const leave = () => {
      clearTimeout(timer);
      setIsOver(false);
    };
    const start = () => {
      isFromHere = true;
    };
    const end = () => {
      isFromHere = false;
      leave();
    };
    const over = (event: DragEvent) => {
      if (!isFile(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      clearTimeout(timer);
      timer = setTimeout(leave, GONE_AFTER_MS);
      setIsOver(true);
    };
    const drop = (event: DragEvent) => {
      leave();
      if (!isFile(event) || !event.dataTransfer) return;
      event.preventDefault();
      // Both lists are empty once this function has returned.
      const items = [...event.dataTransfer.items].filter(({ kind }) => kind === 'file');
      const isFolder = (item: DataTransferItem) => item.webkitGetAsEntry?.()?.isDirectory === true;
      const files = items
        .filter((item) => !isFolder(item))
        .flatMap((item) => item.getAsFile() ?? []);
      attach(files);
      if (files.length < items.length && items.some(isFolder)) tellAboutFolder();
    };
    const pasteFiles = (event: ClipboardEvent) => paste(event);

    window.addEventListener('dragstart', start);
    window.addEventListener('dragend', end);
    window.addEventListener('dragenter', over);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', pasteFiles);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('dragstart', start);
      window.removeEventListener('dragend', end);
      window.removeEventListener('dragenter', over);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', pasteFiles);
    };
  }, []);

  if (!isOver) return null;
  return (
    <View
      aria-hidden
      pointerEvents="none"
      className="fixed inset-0 z-50 items-center justify-center bg-background/80 p-3 backdrop-blur-sm">
      <View className="absolute inset-3 rounded-3xl border-2 border-dashed border-control" />
      <Appear className="max-w-[340px] items-center gap-3 px-6">
        <View className="size-12 items-center justify-center rounded-full bg-primary">
          <Icon name="plus" size={20} className="text-primary-foreground" />
        </View>
        <View className="items-center gap-1">
          <Text variant="heading">Drop to attach</Text>
          <Text variant="small" tone="soft" className="text-center">
            {WHAT_CAN_BE_READ}
          </Text>
        </View>
      </Appear>
    </View>
  );
}
