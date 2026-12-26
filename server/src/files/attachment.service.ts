import {
  type BeforeApplicationShutdown,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import { waitUntil } from "@prisma/compute";

import { classifyFailure } from "../agent-core/index.ts";
import type { MessageRow } from "../chat/chat-message.ts";
import { type AttachedFile, type FileInfo, filesOf } from "./attached-file.ts";
import { AttachmentStore } from "./attachment.store.ts";
import { type FileKind, kindOf } from "./file-kind.ts";
import { type FileContents, readFile } from "./read-file.ts";

/** Reading one costs money, and keeping one takes room. */
const MOST_FILES_A_DAY = 100;
const NOT_READ: FileContents = { problem: "Something went wrong while it was opened." };

export interface NewFile {
  id: string;
  name: string;
  width: number | null;
  height: number | null;
}

/**
 * Keeps the files that users send, and finds out what is in them. A file is read as soon as it is there, while
 * the user still writes, so a reply hardly ever waits for it. If the server stops, the reply reads it again.
 */
@Injectable()
export class AttachmentService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(AttachmentService.name);
  private readonly reading = new Map<string, Promise<FileContents>>();
  private readonly shutdown = new AbortController();

  constructor(@Inject(AttachmentStore) private readonly store: AttachmentStore) {}

  async beforeApplicationShutdown(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.reading.values());
  }

  /** The app may send a file twice, when it did not hear that the first one arrived. */
  async add(userId: string, { id, name, width, height }: NewFile, bytes: Buffer): Promise<FileInfo> {
    const known = await this.store.info(userId, id);
    if (known) return known;

    const kind = kindOf(bytes);
    if (!kind) throw new UnsupportedMediaTypeException("This kind of file cannot be read.");
    if ((await this.store.countOfToday(userId)) >= MOST_FILES_A_DAY) {
      throw new HttpException("That is enough files for one day.", HttpStatus.TOO_MANY_REQUESTS);
    }
    const size = kind === "image" ? { width, height } : { width: null, height: null };
    const file: FileInfo = { id, name, kind, size: bytes.length, ...size };
    try {
      await this.store.create(userId, file, bytes);
    } catch (error) {
      // The same file arrived twice at the same moment, or the id is taken.
      const other = await this.store.info(userId, id);
      if (other) return other;
      throw new ConflictException("This file could not be kept.", { cause: error });
    }

    waitUntil(Promise.allSettled([this.read(userId, id, { kind, bytes }), this.store.deleteOldDrafts()]));
    return file;
  }

  find(userId: string, id: string) {
    return this.store.bytes(userId, id);
  }

  remove(userId: string, id: string): Promise<void> {
    return this.store.deleteDraft(userId, id);
  }

  /**
   * The same messages, with what is in their files. Throws when the files of the last message of the user cannot
   * be read right now: that is what the reply is about. An older one can be left for later.
   */
  async readAll(rows: MessageRow[], signal: AbortSignal): Promise<MessageRow[]> {
    const latest = rows.filter(({ role }) => role === "user").at(-1);
    return Promise.all(
      rows.map(async (row) => {
        const files = filesOf(row);
        if (files.every(({ contents }) => contents)) return row;
        const read = await Promise.all(
          files.map(async (file): Promise<AttachedFile> => {
            if (file.contents) return file;
            try {
              return { ...file, contents: await unlessAborted(this.read(row.userId, file.id), signal) };
            } catch (error) {
              if (row === latest || signal.aborted) throw error;
              return file;
            }
          }),
        );
        await this.store.saveFiles(row.id, read);
        return { ...row, attachments: JSON.parse(JSON.stringify(read)) };
      }),
    );
  }

  /** Once at a time for each file, however many ask. */
  private read(userId: string, id: string, file?: { kind: FileKind; bytes: Buffer }): Promise<FileContents> {
    const reading =
      this.reading.get(id) ?? this.open(userId, id, file).finally(() => this.reading.delete(id));
    this.reading.set(id, reading);
    return reading;
  }

  private async open(userId: string, id: string, file?: { kind: FileKind; bytes: Buffer }): Promise<FileContents> {
    if (!file) {
      const known = await this.store.contents(id);
      if (known) return known;
      const kept = await this.store.bytes(userId, id);
      if (!kept) return NOT_READ;
      file = { kind: kept.kind as FileKind, bytes: Buffer.from(kept.bytes) };
    }
    const startedAt = Date.now();
    let contents: FileContents;
    try {
      contents = await readFile(file.kind, file.bytes, this.shutdown.signal);
    } catch (error) {
      const { message, isRetryable } = classifyFailure(error);
      this.logger.warn(`Could not read file ${id}: ${message}`);
      if (isRetryable || this.shutdown.signal.aborted) throw error;
      contents = NOT_READ;
    }
    await this.store.saveContents(id, contents);
    this.logger.log(
      `Read file ${id}, ${file.kind} of ${file.bytes.length} bytes, in ${Date.now() - startedAt} ms: ${"text" in contents ? `${contents.text.length} characters` : contents.problem}`,
    );
    return contents;
  }
}

/** The file is still read to the end, for whoever asks next. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
