import type { PickedFile } from '@/lib/attachments/draft';
import type { FileSource } from '@/lib/attachments/pick';

/** Phones offer their photos and the camera for these as well. */
const ACCEPTED = 'image/*,text/*,.pdf,.docx,.xlsx,.pptx,.csv,.md,.json';

export class PickError extends Error {}

export function toPickedFiles(files: Iterable<File>): PickedFile[] {
  return Array.from(files, (file) => ({
    name: file.name || 'Pasted file',
    type: file.type,
    size: file.size,
    source: file,
  }));
}

function pickFiles(): Promise<PickedFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = ACCEPTED;
    input.hidden = true;
    const finish = () => {
      input.remove();
      resolve(toPickedFiles(input.files ?? []));
    };
    input.addEventListener('change', finish);
    input.addEventListener('cancel', finish);
    // Safari forgets an input that is not on the page.
    document.body.append(input);
    input.click();
  });
}

/** The browser has one window for everything. */
export const FILE_SOURCES: FileSource[] = [{ icon: 'file', title: 'Files', pick: pickFiles }];

export async function pickedBefore(): Promise<PickedFile[]> {
  return [];
}
