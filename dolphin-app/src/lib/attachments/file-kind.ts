import type { FileKind } from '@/lib/chat/types';

/** The server takes the same. */
export const MOST_FILES = 10;
export const MOST_BYTES = 20 * 1024 * 1024;
/** In pixels. Enough to read a page of small print, and a tenth of what a camera makes. */
export const LONGEST_SIDE = 2048;
export const PHOTO_QUALITY = 0.85;

export const WHAT_CAN_BE_READ =
  'Dolphin reads photos, PDFs, Word, Excel, PowerPoint and text files.';

const KINDS: [ending: RegExp, kind: FileKind][] = [
  [/\.(?:jpe?g|png|webp|gif|bmp|heic|heif|avif|tiff?)$/i, 'image'],
  [/\.pdf$/i, 'pdf'],
  [/\.docx$/i, 'document'],
  [/\.xlsx$/i, 'spreadsheet'],
  [/\.pptx$/i, 'slides'],
];
/** The server would refuse these too, but only after the user has waited for all of it to go there. */
const UNREADABLE =
  /\.(?:mp[34]|m4[av]|mov|avi|mkv|webm|wav|aac|ogg|flac|zip|rar|7z|t?gz|dmg|exe|apk|ipa|iso|doc|xls|ppt|pages|numbers|key|psd)$/i;

/** Null when Dolphin cannot read it. What it calls text can still be something else, and the server finds out. */
export function guessKind(name: string, type: string): FileKind | null {
  if (/^(?:video|audio)\//.test(type) || (UNREADABLE.test(name) && !/^(?:image|text)\//.test(type))) {
    return null;
  }
  const isImage = type.startsWith('image/') && type !== 'image/svg+xml';
  if (isImage) return 'image';
  return KINDS.find(([ending]) => ending.test(name))?.[1] ?? 'text';
}

const NAMES: Record<FileKind, string> = {
  image: 'Photo',
  pdf: 'PDF',
  document: 'Word',
  spreadsheet: 'Excel',
  slides: 'PowerPoint',
  text: 'Text',
};

/** Such as "PDF, 1.2 MB". */
export function aboutFile({ kind, size }: { kind: FileKind; size: number }): string {
  return `${NAMES[kind]}, ${sizeLabel(size)}`;
}

function sizeLabel(bytes: number): string {
  const kilobytes = Math.max(1, Math.round(bytes / 1024));
  if (kilobytes < 1000) return `${kilobytes} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}
