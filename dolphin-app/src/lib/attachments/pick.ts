import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import type { PickedFile } from '@/lib/attachments/draft';
import { MOST_FILES } from '@/lib/attachments/file-kind';
import type { IconName } from '@/components/ui/icon-paths';

export interface FileSource {
  icon: IconName;
  title: string;
  /** Opens it, and returns nothing when the user changes their mind. Fails with words for the user. */
  pick: () => Promise<PickedFile[]>;
}

export class PickError extends Error {}

function toPicked({ assets }: ImagePicker.ImagePickerResult): PickedFile[] {
  return (assets ?? []).map(({ uri, fileName, mimeType, fileSize }, index) => ({
    name: fileName ?? `Photo ${index + 1}.jpg`,
    type: mimeType ?? 'image/jpeg',
    size: fileSize || null,
    source: uri,
  }));
}

/** The system shows the photos itself and hands over only those that are picked, so it needs no permission. */
async function pickPhotos(): Promise<PickedFile[]> {
  return toPicked(
    await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: MOST_FILES,
      orderedSelection: true,
      quality: 1,
    }),
  );
}

async function takePhoto(): Promise<PickedFile[]> {
  const { granted } = await ImagePicker.requestCameraPermissionsAsync();
  if (!granted) {
    throw new PickError('Dolphin may not use the camera. You can allow it in the settings of your phone.');
  }
  return toPicked(await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1 }));
}

async function pickFiles(): Promise<PickedFile[]> {
  const { assets } = await DocumentPicker.getDocumentAsync({ multiple: true });
  return (assets ?? []).map(({ uri, name, mimeType, size }) => ({
    name,
    type: mimeType ?? '',
    size: size ?? null,
    source: uri,
  }));
}

export const FILE_SOURCES: FileSource[] = [
  { icon: 'image', title: 'Photos', pick: pickPhotos },
  { icon: 'camera', title: 'Camera', pick: takePhoto },
  { icon: 'file', title: 'Files', pick: pickFiles },
];

/** Android can close the app while the camera is open, and then keeps the photo for when it is back. */
export async function pickedBefore(): Promise<PickedFile[]> {
  if (Platform.OS !== 'android') return [];
  const result = await ImagePicker.getPendingResultAsync();
  return result && 'assets' in result ? toPicked(result) : [];
}
