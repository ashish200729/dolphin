import { randomUUID } from "node:crypto";

import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { or } from "@prisma/orm-postgres/orm-client";

import type { ReplyProgress } from "../agent-core/index.ts";
import { takeFiles } from "../files/attachment.store.ts";
import { type JobRow, stopJobsOf, takeAnswers } from "../jobs/job.store.ts";
import { reportsIn } from "../jobs/reports.ts";
import { PrismaService } from "../prisma.service.ts";
import { changeForUser, type Orm, type Transaction } from "../prisma/user-lock.ts";
import {
  type ChatSummary,
  type MessageRow,
  progressOf,
  type ReplyFailure,
  toStorable,
  withoutReasoning,
} from "./chat-message.ts";
import { leaseEnd, type RunKey, type RunOutcome, toColumns } from "./run-lease.ts";

const MAX_RECOVERIES = 5;
/** Hardly any chat has this many before it is too long for the model. */
export const MAX_HISTORY_ROWS = 2_000;
const END_ROWS = 16;
const RECOVERY_BATCH = 10;
/** An answer waits this long for a reply that the user has paused, and may come back to. */
export const PAUSE_MS = 2 * 60_000;
const NOT_RUNNING = { runId: null, leaseExpiresAt: null };

export interface NewMessage {
  id: string;
  replyId: string;
  text: string;
  /** Files that are here already, in the order to show them. */
  attachmentIds?: string[];
}

interface Conversation {
  summary: ChatSummary | null;
  /** Oldest first. */
  rows: MessageRow[];
}

/**
 * Every message, in Postgres. A reply that is being written belongs to one run, named by `runId`:
 * only that run can save to it, so a server that lost its reply cannot overwrite the next one's work.
 * The caller names the run, and starts it only when the reply it gets back carries that name.
 */
@Injectable()
export class ChatStore {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** The newest messages before `before`, oldest first. */
  async page(userId: string, { before, limit }: { before?: number; limit: number }) {
    const rows = await visibleMessages(this.prisma.db, userId)
      .with((messages) => before !== undefined && messages.where((m) => m.position.lt(before)))
      .orderBy((m) => m.position.desc())
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit).reverse();
    return { rows: page, nextBefore: rows.length > limit ? (page[0]?.position ?? null) : null };
  }

  /** What a reply answers: the summary of the old chat, and the newest messages that are not in it. */
  async history({ userId, position }: MessageRow): Promise<Conversation> {
    // In this order: a summary that is saved in between would otherwise leave a gap.
    const summary = await this.summary(userId);
    // What the reply is to is always there, also when it is written again after the user had it forgotten.
    const question = await this.prisma.db.orm.public.ChatMessage.where({ userId, role: "user" })
      .where((m) => m.position.lt(position))
      .select("id")
      .orderBy((m) => m.position.desc())
      .first();
    const rows = await visibleMessages(this.prisma.db, userId)
      .where((m) => (question ? or(m.hiddenFromAi.eq(false), m.id.eq(question.id)) : m.hiddenFromAi.eq(false)))
      .where((m) => m.position.gt(summary?.upTo ?? 0))
      .where((m) => m.position.lt(position))
      .orderBy((m) => m.position.desc())
      .limit(MAX_HISTORY_ROWS)
      .all();
    return { summary, rows: rows.reverse() };
  }

  /** The same for the next summary, which goes on with the oldest messages that are in none. */
  async unsummarized(userId: string): Promise<Conversation> {
    const summary = await this.summary(userId);
    const rows = await visibleMessages(this.prisma.db, userId)
      .where({ hiddenFromAi: false })
      .where((m) => m.sourceConnectionId.isNull())
      .where((m) => m.position.gt(summary?.upTo ?? 0))
      .orderBy((m) => m.position.asc())
      .limit(MAX_HISTORY_ROWS)
      .all();
    return { summary, rows };
  }

  /** Marks a message as containing external connector content (excluded from memory & summaries). */
  async tagSourceConnection(id: string, userId: string, sourceConnectionId: string): Promise<void> {
    await this.prisma.db.orm.public.ChatMessage.where({ id, userId }).updateAndCount({
      sourceConnectionId,
    });
  }

  /**
   * False when `before`, the summary that this one was made from, is no longer the latest: another server
   * has replaced it, or something was taken out of it that the user wants forgotten. The same when that
   * happened to one of the messages it was made from: they are hidden, and the summary of a call is changed.
   */
  saveSummary(
    userId: string,
    before: ChatSummary | null,
    next: ChatSummary,
    messages: Pick<MessageRow, "id" | "text">[],
  ): Promise<boolean> {
    return this.change(userId, async (tx) => {
      const textOf = new Map(messages.map(({ id, text }) => [id, text]));
      const current = await tx.orm.public.ChatMessage.where({ userId })
        .where((m) => m.id.in([...textOf.keys()]))
        .select("id", "text", "hiddenFromAi")
        .all();
      if (current.some(({ id, text, hiddenFromAi }) => hiddenFromAi || text !== textOf.get(id))) return false;
      const values = { text: toStorable(next.text), upTo: next.upTo };
      const latest = await tx.orm.public.ChatSummary.first({ userId });
      if (latest?.upTo !== before?.upTo || latest?.text !== before?.text) return false;
      if (latest) await tx.orm.public.ChatSummary.where({ userId }).updateAndCount(values);
      else await tx.orm.public.ChatSummary.create({ userId, ...values });
      return true;
    });
  }

  private summary(userId: string): Promise<ChatSummary | null> {
    return this.prisma.db.orm.public.ChatSummary.first({ userId });
  }

  /** The last few messages up to this one, with it, for the model. */
  async endOfChat({ userId, position }: MessageRow): Promise<MessageRow[]> {
    const rows = await visibleMessages(this.prisma.db, userId)
      .where({ hiddenFromAi: false })
      .where((m) => m.position.lte(position))
      .orderBy((m) => m.position.desc())
      .limit(END_ROWS)
      .all();
    return rows.reverse();
  }

  latest(userId: string): Promise<LatestMessage | null> {
    return latestMessage(this.prisma.db, userId);
  }

  find(userId: string, id: string): Promise<MessageRow | null> {
    return this.prisma.db.orm.public.ChatMessage.first({ id, userId });
  }

  /** Adds a message and the reply to it. Whatever reply was still open is stopped. */
  send(
    userId: string,
    { id, replyId, text, attachmentIds = [] }: NewMessage,
    runId: string,
  ): Promise<MessageRow[]> {
    return this.change(userId, async (tx) => {
      const sent = await tx.orm.public.ChatMessage.first({ id, userId });
      if (sent) {
        const reply = await tx.orm.public.ChatMessage.first({ id: replyId, userId });
        return reply ? [sent, reply] : [sent];
      }

      // Only the latest reply can still be open.
      const latest = await latestMessage(tx, userId);
      if (latest?.status === "working" || latest?.status === "paused") {
        await stopReply(tx, latest);
      }
      const attachments = await takeFiles(tx, userId, id, attachmentIds);
      const message = await tx.orm.public.ChatMessage.create({
        id,
        userId,
        role: "user",
        text,
        ...(attachments && { attachments }),
      });
      return [message, await createReply(tx, userId, replyId, runId)];
    });
  }

  /** Pauses a reply. One that is already done stays as it is. */
  pause(userId: string, id: string): Promise<MessageRow> {
    return this.change(userId, async (tx) => {
      const paused = await tx.orm.public.ChatMessage.where({ id, userId, status: "working" })
        .updateFirst({ status: "paused", leaseExpiresAt: null });
      return paused ?? (await requireReply(tx, userId, id));
    });
  }

  /** Lets a paused or failed reply go on from where it is. */
  resume(userId: string, id: string, runId: string): Promise<MessageRow> {
    return this.change(userId, async (tx) => {
      const reply = await requireLatestReply(tx, userId, id);
      if (reply.status !== "paused" && reply.status !== "failed") return reply;
      const resumed = await tx.orm.public.ChatMessage.where({ id }).updateFirst({
        status: "working",
        failure: null,
        recoveries: 0,
        runId,
        leaseExpiresAt: leaseEnd(),
      });
      return resumed ?? reply;
    });
  }

  /** Starts another reply in place of the latest one, which is kept but no longer shown. */
  replace(userId: string, id: string, newId: string, runId: string): Promise<MessageRow> {
    return this.change(userId, async (tx) => {
      const replacement = await tx.orm.public.ChatMessage.first({ id: newId, userId });
      if (replacement) return replacement;

      const replaced = await requireLatestReply(tx, userId, id);
      await tx.orm.public.ChatMessage.where({ id }).updateAndCount({
        status: "replaced",
        ...NOT_RUNNING,
      });
      // The new reply decides again whether to start any.
      await stopJobsOf(tx, userId, id);
      // Another answer to longer work is written from the same reports.
      const steps = reportsIn(progressOf(replaced).steps);
      // It says again what the user has had forgotten since, so it is hidden from the model like the first one.
      return createReply(tx, userId, newId, runId, { steps, hiddenFromAi: replaced.hiddenFromAi });
    });
  }

  /**
   * Puts the answers of finished jobs at the end of the chat, unless a reply is open there: only the
   * latest message can be an open reply. The message has the id of its job, so it cannot come twice.
   */
  deliver(userId: string): Promise<JobRow[]> {
    return this.change(userId, async (tx) => {
      const latest = await latestMessage(tx, userId);
      const isPaused = latest?.status === "paused";
      if (latest?.status === "working") return [];
      if (isPaused && Date.now() - latest.updatedAt.getTime() < PAUSE_MS) return [];

      const answers = await takeAnswers(tx, userId);
      if (isPaused && answers.length > 0) await stopReply(tx, latest);
      for (const { job, steps, text, failure } of answers) {
        await tx.orm.public.ChatMessage.create({
          id: job.id,
          userId,
          role: "assistant",
          status: failure === null ? "finished" : "failed",
          failure,
          steps,
          text,
        });
      }
      return answers.map(({ job }) => job);
    });
  }

  /** Saves a run's progress and renews its lease. False when the run should not go on. */
  save({ id, runId }: RunKey, progress: Partial<ReplyProgress>): Promise<boolean> {
    return this.write(
      { id, runId, status: "working" },
      { ...toColumns(progress), leaseExpiresAt: leaseEnd() },
    );
  }

  /**
   * Saves the last of a run. A reply that was finished before a pause reached it is finished, but
   * one that failed by then stays paused. False when the reply no longer takes this outcome.
   */
  finish(
    { id, runId }: RunKey,
    { steps, text }: ReplyProgress,
    outcome: RunOutcome,
  ): Promise<boolean> {
    const isFinished = outcome.status === "finished";
    return this.write(isFinished ? { id, runId } : { id, runId, status: "working" }, {
      ...toColumns({ steps: isFinished ? withoutReasoning(steps) : steps, text }),
      ...outcome,
      ...NOT_RUNNING,
    });
  }

  /** Saves a run that cannot go on here, for the next server to take over at once. */
  release({ id, runId }: RunKey, progress: ReplyProgress): Promise<boolean> {
    return this.write(
      { id, runId, status: "working" },
      { ...toColumns(progress), leaseExpiresAt: new Date() },
    );
  }

  /**
   * Saves the last words of a run whose reply was paused or stopped. The reply keeps its `runId`
   * for this, until another run goes on with it.
   */
  saveLastWords({ id, runId }: RunKey, progress: ReplyProgress): Promise<boolean> {
    return this.write({ id, runId }, toColumns(progress));
  }

  /** Takes over replies whose server is gone, and fails those that keep losing theirs. */
  claimAbandoned(): Promise<MessageRow[]> {
    return this.prisma.db.transaction(async (tx) => {
      const abandoned = await tx.orm.public.ChatMessage.where({ status: "working" })
        .where((m) => m.leaseExpiresAt.lte(new Date()))
        .orderBy((m) => m.leaseExpiresAt.asc())
        .limit(RECOVERY_BATCH)
        .forUpdate({ skipLocked: true })
        .all();

      const claimed: MessageRow[] = [];
      for (const { id, recoveries } of abandoned) {
        const canGoOn = recoveries < MAX_RECOVERIES;
        const row = await tx.orm.public.ChatMessage.where({ id }).updateFirst(
          canGoOn
            ? { recoveries: recoveries + 1, runId: randomUUID(), leaseExpiresAt: leaseEnd() }
            : { status: "failed", failure: "interrupted" satisfies ReplyFailure, ...NOT_RUNNING },
        );
        if (row && canGoOn) claimed.push(row);
      }
      return claimed;
    });
  }

  private async write(
    reply: RunKey & { status?: "working" },
    values: Parameters<
      ReturnType<Orm["orm"]["public"]["ChatMessage"]["where"]>["updateAndCount"]
    >[0],
  ): Promise<boolean> {
    return (await this.prisma.db.orm.public.ChatMessage.where({ ...reply }).updateAndCount(values)) > 0;
  }

  private change<T>(userId: string, apply: (tx: Transaction) => Promise<T>): Promise<T> {
    return changeForUser(this.prisma, userId, apply);
  }
}

function visibleMessages({ orm }: Orm, userId: string) {
  return orm.public.ChatMessage.where({ userId }).where((m) =>
    or(m.status.isNull(), m.status.neq("replaced")),
  );
}

export type LatestMessage = Pick<MessageRow, "id" | "status" | "updatedAt">;

/** Without its steps, because it is asked for every few seconds and they can be long. */
export function latestMessage(tx: Orm, userId: string): Promise<LatestMessage | null> {
  return visibleMessages(tx, userId)
    .select("id", "status", "updatedAt")
    .orderBy((m) => m.position.desc())
    .first();
}

/** One that has finished in the meantime stays finished. */
export function stopReply({ orm }: Orm, { id, status }: LatestMessage): Promise<number> {
  return orm.public.ChatMessage.where({ id, status }).updateAndCount({
    status: "stopped",
    leaseExpiresAt: null,
  });
}

function createReply(
  { orm }: Orm,
  userId: string,
  id: string,
  runId: string,
  { steps = [], hiddenFromAi = false }: { steps?: ReplyProgress["steps"]; hiddenFromAi?: boolean } = {},
): Promise<MessageRow> {
  return orm.public.ChatMessage.create({
    id,
    userId,
    role: "assistant",
    status: "working",
    hiddenFromAi,
    ...toColumns({ steps }),
    runId,
    leaseExpiresAt: leaseEnd(),
  });
}

async function requireReply({ orm }: Orm, userId: string, id: string): Promise<MessageRow> {
  const reply = await orm.public.ChatMessage.first({ id, userId, role: "assistant" });
  if (!reply) throw new NotFoundException("There is no such reply.");
  return reply;
}

async function requireLatestReply(tx: Orm, userId: string, id: string): Promise<MessageRow> {
  const reply = await requireReply(tx, userId, id);
  const latest = await latestMessage(tx, userId);
  if (latest?.id !== id) throw new ConflictException("The chat has moved on from this reply.");
  return reply;
}
