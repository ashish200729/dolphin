import { Inject, Injectable } from "@nestjs/common";
import type { ModelMessage } from "ai";

import { type ChatSummary, type MessageRow, toStorable } from "../chat/chat-message.ts";
import { latestMessage, stopReply } from "../chat/chat.store.ts";
import { leaseEnd, type RunKey, toColumns } from "../chat/run-lease.ts";
import { PrismaService } from "../prisma.service.ts";
import { changeForUser } from "../prisma/user-lock.ts";

const DAY_MS = 24 * 60 * 60_000;
/** The app comes back sooner than this when the server that it talked to is gone. */
const COMES_BACK_WITHIN_MS = 20_000;
const SUMMARY_MS = 60_000;
const BATCH = 10;
const CHAT_ROWS = 12;
const MAX_RECOVERIES = 4;

export interface CallKey extends RunKey {
  userId: string;
}

/** `lost`: it belongs to another run. `waiting`: a reply is being written, so it is not in the chat yet. */
export type Saved = "saved" | "lost" | "waiting";

export interface CallProgress {
  said: ModelMessage[];
  seconds: number;
}

/**
 * A voice call is one message of the user in the chat, so the chat, its summaries and longer work know
 * of it without a table of its own. Like a reply it belongs to one run, and only that run can save to it.
 */
@Injectable()
export class CallStore {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Goes on with a call that lost its server. Null when there is none, or when it is over. */
  takeOver({ userId, id, runId }: CallKey): Promise<MessageRow | null> {
    return this.prisma.db.orm.public.ChatMessage.where({ id, userId })
      .where((m) => m.callSeconds.isNotNull())
      .where((m) => m.runId.isNotNull())
      .updateFirst({ runId, leaseExpiresAt: leaseEnd() });
  }

  async exists(userId: string, id: string): Promise<boolean> {
    return (await this.prisma.db.orm.public.ChatMessage.first({ id, userId })) !== null;
  }

  /** How long the user has talked in the last 24 hours. */
  async secondsToday(userId: string): Promise<number> {
    const calls = await this.prisma.db.orm.public.ChatMessage.where({ userId })
      .where((m) => m.callSeconds.isNotNull())
      .where((m) => m.createdAt.gt(new Date(Date.now() - DAY_MS)))
      .select("callSeconds")
      .all();
    return calls.reduce((sum, { callSeconds }) => sum + (callSeconds ?? 0), 0);
  }

  /** The end of the chat before the call, which the user may speak of. */
  async chatBefore(userId: string, before: Date, limit: number): Promise<{ summary: ChatSummary | null; rows: MessageRow[] }> {
    const { ChatMessage, ChatSummary } = this.prisma.db.orm.public;
    const summary = await ChatSummary.first({ userId });
    const rows = await ChatMessage.where({ userId, hiddenFromAi: false })
      .where((m) => m.position.gt(summary?.upTo ?? 0))
      .where((m) => m.createdAt.lte(before))
      .orderBy((m) => m.position.desc())
      .limit(limit)
      .all();
    return { summary, rows: rows.filter(({ status }) => status !== "replaced").reverse() };
  }

  /**
   * Saves a call, and puts it into the chat the first time. The user can type while they talk, so it waits
   * until no reply is being written, because only the latest message can be an open one.
   */
  save({ userId, id, runId }: CallKey, { said, seconds }: CallProgress): Promise<Saved> {
    const values = { ...toColumns({ steps: said }), callSeconds: Math.round(seconds), leaseExpiresAt: leaseEnd() };
    return changeForUser(this.prisma, userId, async (tx) => {
      const { ChatMessage } = tx.orm.public;
      if ((await ChatMessage.where({ id, userId, runId }).updateAndCount(values)) > 0) return "saved";
      if (await ChatMessage.first({ id })) return "lost";
      const latest = await latestMessage(tx, userId);
      if (latest?.status === "working") return "waiting";
      // As when the user types something instead of going on with it.
      if (latest?.status === "paused") await stopReply(tx, latest);
      await ChatMessage.create({ id, userId, role: "user", runId, ...values });
      return "saved";
    });
  }

  /** What was written in the chat since `since`, besides the call itself. */
  async chatSince(userId: string, callId: string, since: Date): Promise<MessageRow[]> {
    const rows = await this.prisma.db.orm.public.ChatMessage.where({ userId, hiddenFromAi: false })
      .where((m) => m.createdAt.gt(since))
      .where((m) => m.id.neq(callId))
      .orderBy((m) => m.position.desc())
      .limit(CHAT_ROWS)
      .all();
    return rows.filter(({ status, callSeconds }) => status !== "replaced" && callSeconds === null).reverse();
  }

  /**
   * The call is over, and goes to the end of the chat, where the user looks for it. What is left is its
   * summary, for which another server steps in after a while.
   */
  hangUp({ userId, id, runId }: CallKey): Promise<MessageRow | null> {
    return changeForUser(this.prisma, userId, async (tx) => {
      const { ChatMessage } = tx.orm.public;
      const over = await ChatMessage.where({ id, userId, runId }).updateFirst({
        runId: null,
        leaseExpiresAt: new Date(Date.now() + SUMMARY_MS),
      });
      const latest = await latestMessage(tx, userId);
      // A reply that is being written has to stay the last one.
      if (!over || latest?.id === id || latest?.status === "working") return over;
      const { position: _before, ...call } = over;
      await ChatMessage.where({ id }).deleteAndCount();
      return ChatMessage.create(call);
    });
  }

  /** Leaves the call for the server that the app finds next. */
  async release({ userId, id, runId }: CallKey): Promise<void> {
    await this.prisma.db.orm.public.ChatMessage.where({ id, userId, runId }).updateAndCount({
      leaseExpiresAt: new Date(Date.now() + COMES_BACK_WITHIN_MS),
    });
  }

  /**
   * Without a summary, Dolphin reads all that was said. False when there is one already: another try was faster,
   * and something may have been taken out of it since that the user wants forgotten.
   */
  async saveSummary(id: string, text: string): Promise<boolean> {
    const saved = await this.prisma.db.orm.public.ChatMessage.where({ id })
      .where((m) => m.leaseExpiresAt.isNotNull())
      .updateAndCount({ text: toStorable(text), leaseExpiresAt: null });
    return saved > 0;
  }

  /** Calls whose app never came back, or whose summary was not written. They are over now. */
  async claimAbandoned(): Promise<MessageRow[]> {
    const now = new Date();
    const { ChatMessage } = this.prisma.db.orm.public;
    const abandoned = await ChatMessage.where((m) => m.leaseExpiresAt.lte(now))
      .where((m) => m.callSeconds.isNotNull())
      .select("id", "recoveries")
      .limit(BATCH)
      .all();
    const claimed: MessageRow[] = [];
    for (const { id, recoveries } of abandoned) {
      // Without a summary the chat still has the call, and Dolphin all that was said.
      const canGoOn = recoveries < MAX_RECOVERIES;
      const row = await ChatMessage.where({ id })
        .where((m) => m.leaseExpiresAt.lte(now))
        .updateFirst({
          runId: null,
          recoveries: recoveries + 1,
          leaseExpiresAt: canGoOn ? new Date(Date.now() + SUMMARY_MS) : null,
        });
      if (row && canGoOn) claimed.push(row);
    }
    return claimed;
  }

  /**
   * Adds something that Dolphin wrote. False while a reply is being written, because only the latest
   * message can be an open one. It comes once, however often it is tried.
   */
  addMessage(userId: string, id: string, text: string): Promise<boolean> {
    return changeForUser(this.prisma, userId, async (tx) => {
      const { ChatMessage } = tx.orm.public;
      if (await ChatMessage.first({ id })) return true;
      const latest = await latestMessage(tx, userId);
      if (latest?.status === "working") return false;
      await ChatMessage.create({ id, userId, role: "assistant", status: "finished", text: toStorable(text) });
      return true;
    });
  }
}
