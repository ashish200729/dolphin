import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';

import { type AttachmentApi, createAttachmentApi } from '@/lib/attachments/api';
import { AttachmentDraft, type DraftState } from '@/lib/attachments/draft';
import { pickedBefore } from '@/lib/attachments/pick';
import { type PictureSource, Pictures } from '@/lib/attachments/pictures';
import { forgetUri, prepareFile } from '@/lib/attachments/prepare';
import { createUuid } from '@/lib/uuid';

interface Attachments {
  draft: AttachmentDraft;
  pictures: Pictures;
}

const AttachmentsContext = createContext<Attachments | null>(null);

function create(api: AttachmentApi, userId: string): Attachments {
  const pictures = new Pictures(api, userId);
  const draft = new AttachmentDraft({
    createId: createUuid,
    prepare: prepareFile,
    upload: api.upload,
    remove: api.remove,
    keep: pictures.keep,
    forget: forgetUri,
  });
  return { draft, pictures };
}

/** Holds the files that wait in the message box, so that they can be dropped on every screen. */
export function AttachmentsProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const [attachments] = useState(() => create(createAttachmentApi(userId), userId));

  useEffect(() => {
    pickedBefore().then(attachments.draft.add, console.warn);
  }, [attachments]);

  return <AttachmentsContext value={attachments}>{children}</AttachmentsContext>;
}

function useAttachments(): Attachments {
  const attachments = useContext(AttachmentsContext);
  if (!attachments) throw new Error('Files must be used within an AttachmentsProvider.');
  return attachments;
}

export function useDraft(): AttachmentDraft {
  return useAttachments().draft;
}

export function useDraftState(): DraftState {
  const { subscribe, getState } = useDraft();
  return useSyncExternalStore(subscribe, getState, getState);
}

/** Where a picture of the chat can be shown from. Undefined while it loads, and null when it cannot be had. */
export function usePicture(id: string): PictureSource | null | undefined {
  const { pictures } = useAttachments();
  const [source, setSource] = useState<PictureSource | null | undefined>(() => pictures.known(id));

  useEffect(() => {
    let isGone = false;
    const show = (next: PictureSource | null) => {
      if (!isGone) setSource(next);
    };
    pictures.load(id).then(show, () => show(null));
    return () => {
      isGone = true;
    };
  }, [id, pictures]);

  return source;
}
