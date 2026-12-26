import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import { waitUntil } from "@prisma/compute";

import { tool as aiTool, type ToolSet } from "ai";

import { classifyFailure, estimateTokens, isNearlyFull, runAgent } from "../agent-core/index.ts";
import { ToolRegistry } from "../connectors/platform/tool-registry.service.ts";
import { AttachmentService } from "../files/attachment.service.ts";
import { JobService } from "../jobs/job.service.ts";
import { toWriterInput } from "../jobs/reports.ts";
import { MemoryService } from "../memory/memory.service.ts";
import {
  type AssistantMessage,
  type ChatMessage,
  type MessageRow,
  progressOf,
  toChatMessage,
  toHistory,
  toReply,
} from "./chat-message.ts";
import { ChatStore, MAX_HISTORY_ROWS, type NewMessage } from "./chat.store.ts";
import { CompactionService } from "./compaction.service.ts";
import { type ReplyEvent, ReplyRun } from "./reply-run.ts";
import { keepSaving, type RunOutcome, saveEnd } from "./run-lease.ts";

const LOOK_FOR_ABANDONED_EVERY_MS = 5_000;
const CHECK_OTHER_SERVER_EVERY_MS = 1_000;
/** The host sleeps when nobody is connected, unless we keep it awake. No reply takes this long. */
const LONGEST_AWAKE_MS = 15 * 60_000;
/** A reply that has to wait for a summary goes on without it after this, and leaves out the oldest messages. */
const LONGEST_SUMMARY_WAIT_MS = 90_000;
/** Very short messages can be too many to load before they are too much for the model. */
const MANY_MESSAGES = MAX_HISTORY_ROWS * 0.75;

/**
 * Writes replies in the background, so a reply does not depend on the app staying connected.
 * The database is always at most half a second behind, and holds all another server needs to go on.
 */
@Injectable()
export class ChatService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(ChatService.name);
  private readonly runs = new Map<string, ReplyRun>();
  private readonly changes = new Map<string, Promise<unknown>>();
  private recoveryTimer: NodeJS.Timeout | undefined;
  private isStopping = false;

  constructor(
    @Inject(ChatStore) private readonly store: ChatStore,
    @Inject(JobService) private readonly jobs: JobService,
    @Inject(CompactionService) private readonly compaction: CompactionService,
    @Inject(MemoryService) private readonly memory: MemoryService,
    @Inject(AttachmentService) private readonly attachments: AttachmentService,
    @Inject(ToolRegistry) private readonly connectorTools: ToolRegistry,
  ) {}

  onApplicationBootstrap(): void {
    void this.recover();
    this.recoveryTimer = setInterval(() => void this.recover(), LOOK_FOR_ABANDONED_EVERY_MS);
    this.recoveryTimer.unref();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.isStopping = true;
    clearInterval(this.recoveryTimer);
    await Promise.all([...this.runs.values()].map((run) => this.suspend(run)));
  }

  async page(userId: string, options: { before?: number; limit: number }) {
    const { rows, nextBefore } = await this.store.page(userId, options);
    return { messages: rows.map((row) => this.describe(row)), nextBefore };
  }

  async find(userId: string, id: string): Promise<ChatMessage | null> {
    const row = await this.store.find(userId, id);
    return row && this.describe(row);
  }

  send(userId: string, message: NewMessage): Promise<ChatMessage[]> {
    return this.change(userId, async () => {
      const runId = randomUUID();
      const rows = await this.store.send(userId, message, runId);
      await this.stopLostRuns(userId);
      return rows.map((row) => this.startIfOurs(row, runId));
    });
  }

  pause(userId: string, id: string): Promise<ChatMessage> {
    return this.change(userId, async () => {
      const paused = await this.store.pause(userId, id);
      await this.stopLostRuns(userId);
      // The run has saved its last words by now, or finished just before the pause.
      return toChatMessage((await this.store.find(userId, id)) ?? paused);
    });
  }

  resume(userId: string, id: string): Promise<ChatMessage> {
    return this.change(userId, async () => {
      const runId = randomUUID();
      const row = await this.store.resume(userId, id, runId);
      await this.stopLostRuns(userId);
      return this.startIfOurs(row, runId);
    });
  }

  replace(userId: string, id: string, newId: string): Promise<ChatMessage> {
    return this.change(userId, async () => {
      const runId = randomUUID();
      const row = await this.store.replace(userId, id, newId, runId);
      await this.stopLostRuns(userId);
      return this.startIfOurs(row, runId);
    });
  }

  /** The longer work that is under way, and the newest message, so the app can tell that one came by itself. */
  async work(userId: string) {
    // In this order: a job that is delivered in between then shows as a message, or still as work.
    const work = await this.jobs.list(userId);
    const latest = await this.store.latest(userId);
    return { work, latestId: latest?.id ?? null };
  }

  /** To the user it is one Dolphin that works, so all of it stops. */
  async stopWork(userId: string) {
    await this.jobs.stop(userId);
    return this.work(userId);
  }

  /** Everything that happens to a reply until it is no longer being written, on any server. */
  async *follow(userId: string, id: string, signal: AbortSignal): AsyncGenerator<ReplyEvent> {
    let last: AssistantMessage | null = null;

    while (!this.isStopping) {
      const run = this.runs.get(id);
      if (run?.userId === userId) {
        yield* run.follow(signal);
        last = null;
        continue;
      }

      const row = await this.store.find(userId, id);
      if (!row) return;
      const reply = toReply(row, progressOf(row));
      const added = last && addedText(last, reply);
      if (added === null) yield { type: "reply", reply };
      else if (added) yield { type: "text", text: added };
      if (row.status !== "working") return;
      last = reply;
      await delay(CHECK_OTHER_SERVER_EVERY_MS, undefined, { signal });
    }
  }

  private describe(row: MessageRow): ChatMessage {
    const run = this.runs.get(row.id);
    return run && isWrittenBy(row, run) ? run.snapshot() : toChatMessage(row);
  }

  /** Another server may be writing the reply already, when the app sent its request twice. */
  private startIfOurs(row: MessageRow, runId: string): ChatMessage {
    if (row.runId === runId && !this.isStopping) this.start(row, runId);
    return this.describe(row);
  }

  private start(row: MessageRow, runId: string): void {
    const run = new ReplyRun(row, runId);
    this.runs.set(run.id, run);
    run.done = this.write(run).finally(() => {
      this.runs.delete(run.id);
      run.end();
      // An answer may have waited for this reply to end.
      waitUntil(this.jobs.look());
    });
    waitUntil(run.done, { signal: AbortSignal.timeout(LONGEST_AWAKE_MS) });
  }

  private async write(run: ReplyRun): Promise<void> {
    const startedAt = Date.now();
    const tokens = { input: 0, output: 0 };
    let outcome: RunOutcome | null = null;
    let isFull = false;
    let taggedConnectionId: string | undefined;
    const stopSaving = keepSaving(
      run,
      (changed) => this.store.save(run, changed),
      (error) => this.logger.warn(`Could not save reply ${run.id} yet: ${String(error)}`),
    );

    try {
      const { summary, rows: unread } = await this.store.history(run.row);
      const rows = await this.attachments.readAll(unread, run.controller.signal);
      const history = toHistory(rows, summary);
      isFull = rows.length >= MANY_MESSAGES || isNearlyFull(estimateTokens(history));
      const userRows = rows.filter((row) => row.role === "user");
      const { timeZone, memoryContext, memoryAccess } = await this.memory.prepareReplyContext(
        run.userId,
        { currentUserMessageId: userRows.at(-1)?.id, saidAt: userRows.at(-1)?.createdAt, previousUserMessage: userRows.at(-2)?.text, replyId: run.id },
      );
      const { progress, userId, controller } = run;
      const runtimeConnectorTools: ToolSet = {};
      for (const def of this.connectorTools.listTools()) {
        runtimeConnectorTools[def.name] = aiTool({
          description: def.description,
          inputSchema: def.inputSchema,
          execute: async (input) => {
            // userId comes strictly from the authenticated session, never from model args.
            const res = await def.execute({ userId }, input);
            if (res.sourceConnectionId) {
              taggedConnectionId = res.sourceConnectionId;
            }
            return res.data;
          },
        });
      }
      const events = runAgent({
        history,
        progress,
        userId,
        timeZone,
        memoryContext,
        memoryAccess,
        connectorTools: runtimeConnectorTools,
        signal: controller.signal,
        compact: async () => {
          await this.waitForSummary(run);
          isFull = false;
          const shorter = await this.store.history(run.row);
          return toHistory(shorter.rows, shorter.summary);
        },
        // An answer to longer work is written again from the same reports.
        ...(toWriterInput(history, progress) ?? { desk: () => this.jobs.deskFor(run) }),
      });
      for await (const event of events) {
        run.apply(event);
        switch (event.type) {
          case "step":
            tokens.input += event.usage.inputTokens ?? 0;
            tokens.output += event.usage.outputTokens ?? 0;
            isFull ||= isNearlyFull((event.usage.inputTokens ?? 0) + (event.usage.outputTokens ?? 0));
            break;
          case "retrying":
            this.logger.warn(
              `Reply ${run.id}: ${event.failure.message}. Try ${event.attempt} is next.`,
            );
            break;
          case "failed":
            this.logger.error(`Reply ${run.id} failed: ${event.failure.message}`);
            outcome = { status: "failed", failure: event.failure.reason };
            break;
          case "finished":
            outcome = { status: "finished" };
            break;
        }
      }
    } catch (error) {
      if (!run.controller.signal.aborted) {
        this.logger.error(`Reply ${run.id} broke off`, stackOf(error));
        outcome = { status: "failed", failure: classifyFailure(error).reason };
      }
    }

    await stopSaving();
    if (taggedConnectionId) {
      await this.store.tagSourceConnection(run.id, run.userId, taggedConnectionId).catch((err) => {
        this.logger.warn(`Could not tag source connection on reply ${run.id}: ${String(err)}`);
      });
    }
    await this.saveLast(run, outcome);
    if (outcome?.status === "finished" && !taggedConnectionId) {
      this.memory.onReplyFinished(run.userId, run.id);
    }
    this.logger.log(
      `Reply ${run.id} ${outcome?.status ?? "suspended"} after ${Date.now() - startedAt} ms, ${tokens.input} tokens in, ${tokens.output} out`,
    );
    // Before it has to be, so that hardly any reply ever waits for it.
    if (isFull && !this.isStopping) {
      waitUntil(this.compaction.compact(run.userId), { signal: AbortSignal.timeout(LONGEST_AWAKE_MS) });
    }
  }

  /** Ends early when the reply is paused or stopped. The summary is written all the same. */
  private async waitForSummary({ id, userId, controller }: ReplyRun): Promise<void> {
    this.logger.log(`Reply ${id} waits for a summary of the chat`);
    const isOver = new AbortController();
    const signal = AbortSignal.any([controller.signal, isOver.signal]);
    await Promise.race([
      this.compaction.compact(userId),
      delay(LONGEST_SUMMARY_WAIT_MS, undefined, { signal }),
    ]).finally(() => isOver.abort());
  }

  private saveLast(run: ReplyRun, outcome: RunOutcome | null): Promise<void> {
    return saveEnd(
      async () => {
        const { progress } = run;
        const isSaved = outcome
          ? await this.store.finish(run, progress, outcome)
          : this.isStopping && (await this.store.release(run, progress));
        if (!isSaved) await this.store.saveLastWords(run, progress);
      },
      () => this.isStopping,
      (error) => this.logger.error(`Could not save the end of reply ${run.id}`, stackOf(error)),
    );
  }

  private async recover(): Promise<void> {
    if (this.isStopping) return;
    try {
      const claimed = await this.store.claimAbandoned();
      await Promise.all(
        claimed.map(({ id, userId, runId }) =>
          this.change(userId, async () => {
            // The user may have paused it, or moved on, since we claimed it.
            const row = await this.store.find(userId, id);
            if (!runId || !row || !isWrittenBy(row, { runId })) return;
            // Our own run can lose its lease too, while the database is away.
            await this.stopLostRuns(userId);
            this.logger.warn(`Taking over reply ${id}`);
            this.startIfOurs(row, runId);
          }),
        ),
      );
    } catch (error) {
      this.logger.warn(`Could not look for abandoned replies: ${String(error)}`);
    }
  }

  private async suspend(run: ReplyRun): Promise<void> {
    run.controller.abort();
    await run.done;
  }

  /**
   * Ends our runs whose reply was paused, stopped or given to another run, here or on another server.
   * Each has saved its last words when this returns, so the next run can read them.
   */
  private async stopLostRuns(userId: string): Promise<void> {
    const ours = [...this.runs.values()].filter((run) => run.userId === userId);
    await Promise.all(
      ours.map(async (run) => {
        const row = await this.store.find(userId, run.id);
        if (!row || !isWrittenBy(row, run)) await this.suspend(run);
      }),
    );
  }

  /** One change at a time for each user, so runs start and stop in the order the user asked. */
  private async change<T>(userId: string, apply: () => Promise<T>): Promise<T> {
    const previous = this.changes.get(userId);
    const change = (async () => {
      await previous?.catch(() => {});
      return apply();
    })();
    this.changes.set(userId, change);
    try {
      return await change;
    } finally {
      if (this.changes.get(userId) === change) this.changes.delete(userId);
    }
  }
}

function isWrittenBy(row: MessageRow, { runId }: { runId: string }): boolean {
  return row.status === "working" && row.runId === runId;
}

/** What was written since, or null when more than the text has changed. */
function addedText(before: AssistantMessage, after: AssistantMessage): string | null {
  const isLonger = after.text.startsWith(before.text);
  const isSameOtherwise =
    JSON.stringify({ ...before, text: "" }) === JSON.stringify({ ...after, text: "" });
  return isLonger && isSameOtherwise ? after.text.slice(before.text.length) : null;
}

function stackOf(error: unknown): string | undefined {
  return error instanceof Error ? error.stack : String(error);
}
