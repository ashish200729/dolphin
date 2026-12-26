import type { PickedFile, PreparedFile } from '@/lib/attachments/draft';
import { LONGEST_SIDE, PHOTO_QUALITY } from '@/lib/attachments/file-kind';
import type { FileKind } from '@/lib/chat/types';

/** Every photo becomes a JPEG without the place where it was taken. */
export async function prepareFile(
  { name, source }: PickedFile,
  kind: FileKind,
): Promise<PreparedFile> {
  const file = source as Blob;
  // A folder looks like a file until someone reads it.
  if (kind !== 'image') {
    await file.slice(0, 1).arrayBuffer();
    return { body: file, name, uri: '', width: null, height: null };
  }

  const uri = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = uri;
    await image.decode();
    const { naturalWidth, naturalHeight } = image;
    const scale = Math.min(1, LONGEST_SIDE / Math.max(naturalWidth, naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('There is no canvas');
    // What is clear in a PNG would come out black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const body = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', PHOTO_QUALITY),
    );
    if (!body) throw new Error('The picture could not be saved');
    return { body, name, uri: URL.createObjectURL(body), width: canvas.width, height: canvas.height };
  } finally {
    URL.revokeObjectURL(uri);
  }
}

export function forgetUri(uri: string): void {
  URL.revokeObjectURL(uri);
}
