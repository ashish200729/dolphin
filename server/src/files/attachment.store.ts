import { ConflictException, Inject, Injectable } from "@nestjs/common";

import type { Models } from "../prisma/contract.d.ts";
import { PrismaService } from "../prisma.service.ts";
import type { Orm } from "../prisma/user-lock.ts";
import { type AttachedFile, type FileInfo, toFileInfo } from "./attached-file.ts";
import type { FileContents } from "./read-file.ts";

type AttachmentRow = Models.public_Attachment;

const DAY_MS = 24 * 60 * 60_000;

/** The files that users send, in Postgres next to the messages they belong to. */
@Injectable()
export class AttachmentStore {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Null when there is no such file. Never loads what is in it. */
  async info(userId: string, id: string): Promise<FileInfo | null> {
    const row = await this.attachments()
      .where({ id, userId })
      .select("id", "name", "kind", "size", "width", "height")
      .first();
    return row && toFileInfo(row as FileInfo);
  }

  async create(userId: string, file: FileInfo, bytes: Buffer): Promise<void> {
    await this.attachments().create({ ...file, userId, bytes: new Uint8Array(bytes) });
  }

  bytes(userId: string, id: string): Promise<Pick<AttachmentRow, "kind" | "name" | "bytes"> | null> {
    return this.attachments().where({ id, userId }).select("kind", "name", "bytes").first();
  }

  async contents(id: string): Promise<FileContents | null> {
    const row = await this.attachments().where({ id }).select("contents").first();
    return (row?.contents ?? null) as FileContents | null;
  }

  async saveContents(id: string, contents: FileContents): Promise<void> {
    await this.attachments().where({ id }).updateAndCount({ contents: { ...contents } });
  }

  /** One that was sent belongs to the chat, and stays. */
  async deleteDraft(userId: string, id: string): Promise<void> {
    await this.attachments().where({ id, userId, messageId: null }).deleteAndCount();
  }

  async deleteOldDrafts(): Promise<void> {
    await this.attachments()
      .where({ messageId: null })
      .where((a) => a.createdAt.lt(new Date(Date.now() - DAY_MS)))
      .deleteAndCount();
  }

  async countOfToday(userId: string): Promise<number> {
    const { count } = await this.attachments()
      .where({ userId })
      .where((a) => a.createdAt.gte(new Date(Date.now() - DAY_MS)))
      .aggregate((all) => ({ count: all.count() }));
    return count;
  }

  /** Lets the message keep what is in its files, so that whoever reads the chat has it at once. */
  async saveFiles(messageId: string, files: AttachedFile[]): Promise<void> {
    await this.prisma.db.orm.public.ChatMessage.where({ id: messageId }).updateAndCount({
      attachments: toJson(files),
    });
  }

  private attachments() {
    return this.prisma.db.orm.public.Attachment;
  }
}

/** Gives the files to the message they are sent with, in the order the user put them. */
export async function takeFiles({ orm }: Orm, userId: string, messageId: string, ids: string[]) {
  if (ids.length === 0) return null;
  const isDraft = { userId, messageId: null };
  const rows = await orm.public.Attachment.where(isDraft)
    .where((a) => a.id.in(ids))
    .select("id", "name", "kind", "size", "width", "height")
    .all();
  const files = ids.flatMap((id) => rows.filter((row) => row.id === id));
  const taken = await orm.public.Attachment.where(isDraft)
    .where((a) => a.id.in(ids))
    .updateAndCount({ messageId });
  if (files.length !== ids.length || taken !== ids.length) {
    throw new ConflictException("Not all of these files are there any more.");
  }
  return toJson(files as FileInfo[]);
}

function toJson(files: AttachedFile[]) {
  return JSON.parse(JSON.stringify(files));
}
