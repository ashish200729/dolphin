import { guessKind, MOST_BYTES, MOST_FILES, WHAT_CAN_BE_READ } from '@/lib/attachments/file-kind';
import { ChatError, toChatError } from '@/lib/chat/errors';
import { wait } from '@/lib/chat/follow';
import type { Attachment, FileKind } from '@/lib/chat/types';

/** A file as the user picked, dropped or pasted it. */
export interface PickedFile {
  name: string;
  /** Its media type. Often empty. */
  type: string;
  /** In bytes, or null when nobody knows yet. */
  size: number | null;
  /** The file itself on the web, and its address on a phone. */
  source: Blob | string;
}

/** A file as it goes to the server. */
export interface PreparedFile {
  body: Blob;
  name: string;
  /** Where the app can show it from. */
  uri: string;
  width: number | null;
  height: number | null;
}

export interface DraftFile extends Attachment {
  status: 'uploading' | 'ready' | 'failed';
  /** Only for a picture, once it can be shown. */
  uri: string | null;
}

export interface DraftState {
  files: DraftFile[];
  /** Why something that the user wanted to attach is not there. */
  notice: string | null;
}

export interface DraftTools {
  createId: () => string;
  /** Makes a photo small enough to send. Fails when it is none, or one that this device cannot open. */
  prepare: (file: PickedFile, kind: FileKind) => Promise<PreparedFile>;
  upload: (id: string, file: PreparedFile, signal: AbortSignal) => Promise<Attachment>;
  remove: (id: string) => Promise<void>;
  /** The chat shows a picture that was sent from here, and need not load it. */
  keep: (id: string, uri: string) => void;
  forget: (uri: string) => void;
}

interface Entry {
  picked: PickedFile;
  prepared: PreparedFile | null;
  controller: AbortController;
}

const TRIES = 3;
const FIRST_WAIT_MS = 800;
const LONGEST_NAME = 40;

/**
 * The files that wait in the message box, without any React. Each goes to the server as soon as it is there, so
 * that nothing is left to wait for when the user sends the message.
 */
export class AttachmentDraft {
  private state: DraftState = { files: [], notice: null };
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly tools: DraftTools;

  constructor(tools: DraftTools) {
    this.tools = tools;
  }

  getState = (): DraftState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  add = (picked: PickedFile[]): void => {
    if (picked.length === 0) return;
    const problems: string[] = [];
    const files: DraftFile[] = [];
    for (const file of picked) {
      const kind = guessKind(file.name, file.type);
      const problem = problemOf(file, kind);
      if (problem || !kind) {
        problems.push(problem ?? cannotRead(file.name));
      } else if (this.state.files.length + files.length >= MOST_FILES) {
        problems.push(`One message can have up to ${MOST_FILES} files.`);
        break;
      } else {
        const id = this.tools.createId();
        this.entries.set(id, { picked: file, prepared: null, controller: new AbortController() });
        files.push({
          id,
          name: file.name,
          kind,
          size: file.size ?? 0,
          width: null,
          height: null,
          status: 'uploading',
          uri: null,
        });
      }
    }
    // One of several problems is enough to know what to do.
    this.set({ files: [...this.state.files, ...files], notice: problems[0] ?? null });
    for (const { id } of files) void this.send(id);
  };

  /** Says why something did not get as far as being a file here. Null when it no longer matters. */
  tell = (notice: string | null): void => {
    this.set({ notice });
  };

  retry = (id: string): void => {
    if (this.state.files.find((file) => file.id === id)?.status !== 'failed') return;
    this.update(id, { status: 'uploading' });
    void this.send(id);
  };

  remove = (id: string): void => {
    this.drop(id, null);
    // The server also deletes by itself what was never sent, only later.
    this.tools.remove(id).catch(() => {});
  };

  /** Empties the message box, and gives what was in it to the message. */
  take = (): Attachment[] => {
    const { files } = this.state;
    for (const { id, uri } of files) if (uri) this.tools.keep(id, uri);
    this.entries.clear();
    this.set({ files: [], notice: null });
    return files.map(({ id, name, kind, size, width, height }) => ({
      id,
      name,
      kind,
      size,
      width,
      height,
    }));
  };

  /** Goes on where it stopped, so a photo is made smaller only once. */
  private async send(id: string): Promise<void> {
    const entry = this.entries.get(id);
    const kind = this.state.files.find((file) => file.id === id)?.kind;
    if (!entry || !kind) return;
    const { picked, controller } = entry;
    const { signal } = controller;

    if (!entry.prepared) {
      try {
        const prepared = await this.tools.prepare(picked, kind);
        if (signal.aborted) return this.tools.forget(prepared.uri);
        entry.prepared = prepared;
        const { uri, name, width, height, body } = prepared;
        const problem = problemOf({ ...picked, size: body.size }, kind);
        if (problem) return this.drop(id, problem);
        this.update(id, { uri: kind === 'image' ? uri : null, name, width, height, size: body.size });
      } catch {
        if (signal.aborted) return;
        return this.drop(
          id,
          kind === 'image'
            ? `${shortName(picked.name)} could not be opened. Save it as a JPEG or PNG, then try again.`
            : `${shortName(picked.name)} could not be opened.`,
        );
      }
    }

    for (let attempt = 1; ; attempt += 1) {
      let uploaded: Attachment;
      try {
        uploaded = await this.tools.upload(id, entry.prepared, signal);
      } catch (error) {
        if (signal.aborted) return;
        const chatError = toChatError(error);
        const refusal = refusalOf(chatError, picked.name);
        if (refusal) return this.drop(id, refusal);
        if (chatError.kind === 'unreachable' && attempt < TRIES) {
          await wait(FIRST_WAIT_MS * 2 ** (attempt - 1), signal);
          if (signal.aborted) return;
          continue;
        }
        return this.update(id, { status: 'failed' });
      }
      const { kind, size } = uploaded;
      if (!signal.aborted) this.update(id, { kind, size, status: 'ready' });
      return;
    }
  }

  private drop(id: string, notice: string | null): void {
    const entry = this.entries.get(id);
    entry?.controller.abort();
    if (entry?.prepared) this.tools.forget(entry.prepared.uri);
    this.entries.delete(id);
    this.set({ files: this.state.files.filter((file) => file.id !== id), notice });
  }

  private update(id: string, change: Partial<DraftFile>): void {
    this.set({
      files: this.state.files.map((file) => (file.id === id ? { ...file, ...change } : file)),
    });
  }

  private set(change: Partial<DraftState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

function problemOf({ name, size }: PickedFile, kind: FileKind | null): string | null {
  if (!kind) return cannotRead(name);
  if (size === 0) return `${shortName(name)} is empty.`;
  // A photo is made smaller before it goes anywhere.
  if (kind !== 'image' && size !== null && size > MOST_BYTES) {
    return `${shortName(name)} is too large. A file can have up to ${MOST_BYTES / 1024 / 1024} MB.`;
  }
  return null;
}

/** What the server will never take, however often it is asked. */
function refusalOf({ status }: ChatError, name: string): string | null {
  if (status === 415) return cannotRead(name);
  if (status === 413) return `${shortName(name)} is too large.`;
  if (status === 429) return 'You have sent a lot of files today. Try again tomorrow.';
  return null;
}

function cannotRead(name: string): string {
  return `${shortName(name)} cannot be read. ${WHAT_CAN_BE_READ}`;
}

/** Keeps the end, which says what kind of file it is. */
function shortName(name: string): string {
  if (name.length <= LONGEST_NAME) return name;
  return `${name.slice(0, LONGEST_NAME - 12)}…${name.slice(-10)}`;
}
