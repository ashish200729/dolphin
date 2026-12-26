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
import type { ToolResultPart } from "ai";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { z } from "zod";

import { MEMORY_TOOLS } from "../agent-core/tools/index.ts";
import { transcriptOf } from "../calls/transcript.ts";
import { isOpen, progressOf } from "../chat/chat-message.ts";
import { LONGEST_SUMMARY } from "../chat/summary.ts";
import { describeFiles, filesOf } from "../files/attached-file.ts";
import type { Models } from "../prisma/contract.d.ts";
import { runBackgroundJson, runBackgroundText } from "./memory-llm.ts";
import { type DueReminder, type ForgottenRow, MemoryStore, saidIn } from "./memory.store.ts";
import { estimateTextTokens, MEMORY_LIMITS, type MemoryItem, SEMANTIC_CATEGORIES } from "./memory.types.ts";
import { holdsSecret } from "./secrets.ts";

const EXTRACT_QUEUE = "dolphin-memory-extract";
const EPISODES_QUEUE = "dolphin-memory-episodes";
/** How late a reminder can be. */
const CATCH_UP_EVERY_MS = 30_000;
/** What was said matters more than all of a long answer. */
const LONGEST_SAID = 6_000;
/** All that is said in an hour, both sides. */
const LONGEST_CALL = 60_000;
/** How much of the chat is looked through at a time for what has to be forgotten. */
const FORGET_BATCH_TOKENS = 12_000;
const FORGET_BATCH_EPISODES = 20;
/** No job takes this long. The host sleeps when nobody is connected, unless we keep it awake. */
const LONGEST_AWAKE_MS = 10 * 60_000;
/** As often as BullMQ tries them. */
const MOST_TRIES = 3;
const FIRST_RETRY_MS = 2_000;
/** A chat is hardly ever summarized twice in a row, so this is more than it takes. */
const MOST_SCRUBS = 3;
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

const importance = (usual: number) => z.coerce.number().int().min(1).max(5).catch(usual);
/** The model writes null, an empty text or something of its own for what it does not know. */
const optional = <T>(schema: z.ZodType<T>) => schema.optional().catch(undefined);
const action = z.enum(["add", "replace", "skip"]).catch("add");

/** The entries are read one by one, so that one the model got wrong does not cost the others. */
const extractionSchema = z.object({
  semantic: z.array(z.unknown()).default([]),
  procedural: z.array(z.unknown()).default([]),
});
const factSchema = z.object({
  action,
  category: z.enum(SEMANTIC_CATEGORIES).catch("fact"),
  key: z.string().trim().min(1).max(80),
  value: optional(z.string().trim().min(1).max(500)),
  content: z.string().trim().min(1).max(2_000),
  importance: importance(3),
  pinned: optional(z.boolean()),
  expiresAt: optional(z.string()),
});
const ruleSchema = z.object({
  action,
  replaceId: optional(z.uuid()),
  content: z.string().trim().min(1).max(2_000),
  trigger: z.string().trim().min(1).max(200).catch("always"),
  importance: importance(4),
});

const episodesSchema = z.object({ episodes: z.array(z.unknown()).default([]) });
const episodeSchema = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(2_000),
  startedAt: z.string().catch(""),
  endedAt: z.string().catch(""),
  outcome: optional(z.string().trim().max(500)),
  importance: importance(3),
  extendEpisodeId: optional(z.uuid()),
});

const mentionsSchema = z.object({ messages: z.array(z.number().int()).default([]) });
const summarySchema = z.object({ summary: z.string().trim().max(LONGEST_SUMMARY) });
const rewrittenSchema = z.object({ episodes: z.array(z.unknown()).default([]) });
const rewrittenEpisodeSchema = z.union([
  z.object({ id: z.uuid(), remove: z.literal(true) }),
  z.object({
    id: z.uuid(),
    title: z.string().trim().min(1).max(120),
    content: z.string().trim().min(1).max(2_000),
    outcome: optional(z.string().trim().max(500)),
  }),
]);

type ExtractPayload = { userId: string; replyId: string };
type EpisodesPayload = { userId: string };
type MessageRow = Models.public_ChatMessage;

/**
 * Runs background memory jobs with BullMQ + Redis when `REDIS_URL` is configured.
 * Falls back to serialized in-process queues if `REDIS_URL` is not yet set,
 * so development and testing work smoothly before Redis credentials are added.
 */
@Injectable()
export class MemoryJobsService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(MemoryJobsService.name);
  private redis: IORedis | null = null;
  private extractQueue: Queue<ExtractPayload> | null = null;
  private episodesQueue: Queue<EpisodesPayload> | null = null;
  private workers: Worker[] = [];
  private firstTimer: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** What is being done now, so that a slow one is not started again, and does not hold up the others. */
  private readonly underWay = new Set<string>();
  private caughtUpAt = 0;
  /** The messages that were read for what a user has had forgotten, while the chat went on. */
  private readonly readFor = new Map<string, { what: string; isRead: Set<string>; isSummaryDone: boolean }>();
  private readonly localChains = new Map<string, Promise<unknown>>();
  private isStopping = false;
  private readonly shutdown = new AbortController();

  constructor(@Inject(MemoryStore) private readonly store: MemoryStore) {}

  onApplicationBootstrap(): void {
    const redisUrl = (process.env.REDIS_URL || "").trim();
    if (redisUrl) {
      this.startBullMq(redisUrl);
    } else {
      this.logger.warn(
        "REDIS_URL is not set. Memory background jobs will run in-process (serialized per user).",
      );
    }

    // Postgres holds the truth, so looking there shortly after boot and at intervals survives restarts reliably.
    this.firstTimer = setTimeout(() => void this.catchUp(), 2_000);
    this.firstTimer.unref();
    this.timer = setInterval(() => void this.catchUp(), CATCH_UP_EVERY_MS);
    this.timer.unref();
  }

  /** Does whatever is waiting in Postgres: reminders, what has to be forgotten, and what Pinecone is missing. */
  catchUp(): Promise<unknown> {
    this.caughtUpAt = Date.now();
    return Promise.all([
      this.processDueReminders(),
      this.once("forget", () => this.forgetAll()),
      this.once("index", () => this.indexMissing()),
    ]);
  }

  /** The same for a caller that we do not know, and who may call as often as they like. */
  async catchUpForAnyone(): Promise<void> {
    if (Date.now() - this.caughtUpAt >= CATCH_UP_EVERY_MS / 2) await this.catchUp();
  }

  private async once(name: string, work: () => Promise<void>): Promise<void> {
    if (this.underWay.has(name)) return;
    this.underWay.add(name);
    try {
      await work();
    } finally {
      this.underWay.delete(name);
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.isStopping = true;
    // The chat waits for this before it hands its replies to the next server. BullMQ tries a job again.
    this.shutdown.abort();
    clearTimeout(this.firstTimer);
    clearInterval(this.timer);
    await Promise.all(this.workers.map((w) => w.close().catch(() => {})));
    await Promise.all(
      [this.extractQueue, this.episodesQueue]
        .filter((q): q is Queue => Boolean(q))
        .map((q) => q.close().catch(() => {})),
    );
    if (this.redis) {
      await this.redis.quit().catch(() => {});
    }
    await Promise.allSettled([...this.localChains.values()]);
  }

  /** Enqueues post-reply extraction & checks whether there is enough new chat for episodes. */
  async enqueueAfterReply(userId: string, replyId: string): Promise<void> {
    if (this.isStopping) return;
    if (this.extractQueue && this.episodesQueue) {
      await Promise.all([
        this.extractQueue.add(
          "extract",
          { userId, replyId },
          {
            jobId: `extract-${replyId}`,
            attempts: 3,
            backoff: { type: "exponential", delay: 2_000 },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
        this.episodesQueue.add(
          "episodes",
          { userId },
          {
            jobId: `episodes-${userId}`,
            attempts: 3,
            backoff: { type: "exponential", delay: 5_000 },
            removeOnComplete: true,
            // One that stays would keep the next ones of this user out, because they have the same id.
            removeOnFail: true,
          },
        ),
      ]).catch((error) => {
        this.logger.warn(`Failed to enqueue memory job: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }

    // In-process fallback (non-blocking to user reply, serialized per user).
    keepAwake(this.runInProcess(userId, () => this.runExtract({ userId, replyId })));
    keepAwake(this.runInProcess(userId, () => this.runEpisodes({ userId })));
  }

  /** Takes out what a user has just had forgotten. What does not work now, `catchUp` does later. */
  forgetSoon(userId: string): void {
    if (this.isStopping) return;
    keepAwake(this.forgetFor(userId));
  }

  /** Nobody waits for these, so one that fails must not take the server down with it. */
  private async runInProcess(userId: string, work: () => Promise<void>): Promise<void> {
    for (let tries = 1; !this.isStopping; tries += 1) {
      try {
        return await this.runSerialized(userId, work);
      } catch (error) {
        if (this.isStopping) return;
        if (tries === MOST_TRIES) {
          this.logger.warn(`Memory job gave up after ${tries} tries: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        // The other jobs of the user go on meanwhile.
        await delay(FIRST_RETRY_MS * 2 ** (tries - 1), undefined, { signal: this.shutdown.signal }).catch(() => {});
      }
    }
  }

  private startBullMq(redisUrl: string): void {
    try {
      this.redis = new IORedis(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });
      this.redis.on("error", (err) => {
        this.logger.warn(`Redis error: ${err.message}`);
      });

      const connection = this.redis;
      this.extractQueue = new Queue<ExtractPayload>(EXTRACT_QUEUE, { connection });
      this.episodesQueue = new Queue<EpisodesPayload>(EPISODES_QUEUE, { connection });

      this.workers = [
        new Worker<ExtractPayload>(
          EXTRACT_QUEUE,
          (job) => keepAwake(this.runSerialized(job.data.userId, () => this.runExtract(job.data))),
          { connection, concurrency: 2 },
        ),
        new Worker<EpisodesPayload>(
          EPISODES_QUEUE,
          (job) => keepAwake(this.runSerialized(job.data.userId, () => this.runEpisodes(job.data))),
          { connection, concurrency: 1 },
        ),
      ];

      for (const worker of this.workers) {
        worker.on("failed", (job, err) => {
          this.logger.warn(`Memory job ${job?.name} failed: ${err.message}`);
        });
      }
      this.logger.log("BullMQ memory workers started with Redis.");
    } catch (error) {
      this.logger.warn(
        `Could not start BullMQ (${error instanceof Error ? error.message : String(error)}). Falling back to in-process execution.`,
      );
      this.redis = null;
      this.extractQueue = null;
      this.episodesQueue = null;
      this.workers = [];
    }
  }

  /**
   * Guarantees one user's background memory jobs execute strictly one at a time, in order—
   * both in-process and across server replicas when Redis is configured.
   */
  private async runSerialized<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.localChains.get(userId);
    const next = (async () => {
      await prev?.catch(() => {});
      if (!this.redis) {
        return work();
      }
      const lockKey = `dolphin:memory:lock:${userId}`;
      const token = randomUUID();
      const acquired = await this.acquireRedisLock(lockKey, token, 180_000, 15_000);
      if (!acquired) {
        throw new Error(`Memory lock busy for user ${userId}; will retry.`);
      }
      try {
        return await work();
      } finally {
        await this.releaseRedisLock(lockKey, token);
      }
    })();
    this.localChains.set(userId, next);
    try {
      return await next;
    } finally {
      if (this.localChains.get(userId) === next) {
        this.localChains.delete(userId);
      }
    }
  }

  private async acquireRedisLock(
    key: string,
    token: string,
    ttlMs: number,
    waitMs: number,
  ): Promise<boolean> {
    if (!this.redis) return true;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const ok = await this.redis.set(key, token, "PX", ttlMs, "NX");
      if (ok === "OK") return true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  }

  private async releaseRedisLock(key: string, token: string): Promise<void> {
    if (!this.redis) return;
    const script =
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
    await this.redis.eval(script, 1, key, token).catch(() => {});
  }

  private readEntries<T>(entries: unknown[], schema: z.ZodType<T>): T[] {
    return entries.flatMap((entry) => {
      const result = schema.safeParse(entry);
      if (result.success) return [result.data];
      // Without the entry itself, because it is about the user.
      const fields = result.error.issues.map(({ path, code }) => `${path.join(".")}: ${code}`);
      this.logger.warn(`Skipped a memory that cannot be read (${fields.join(", ")})`);
      return [];
    });
  }

  /** Gives Pinecone what it is still missing. On a server that stops, the next one does it. */
  private async indexMissing(): Promise<void> {
    try {
      let after: string | null = null;
      do after = await this.store.indexMissing(after);
      while (after && !this.isStopping);
    } catch (error) {
      this.logger.warn(`Could not index memories: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Post-reply job: extract semantic facts & procedural corrections from the latest exchange, or from a call. */
  async runExtract({ userId, replyId }: ExtractPayload): Promise<void> {
    if (!process.env.LLM_API_KEY) return;
    const exchange = await this.store.getExchange(userId, replyId);
    if (!exchange) return;
    const { userMessages, assistantMessage } = exchange;
    // A call is not hidden when something in it is forgotten, but rewritten, and only then can it be read.
    const waitForForgetting = async () => {
      if (!assistantMessage && (await this.store.hasForgotten(userId))) throw new Error("Something may still have to be forgotten in the call.");
    };
    await waitForForgetting();

    const existing = await this.store.listForExtraction(userId);
    const existingSemanticList = existing.semantic.map((m) => ({
      id: m.id,
      key: m.data.key,
      category: m.data.category,
      value: m.data.value,
      content: m.content,
    }));
    const existingRulesList = existing.procedural.map((m) => ({
      id: m.id,
      trigger: m.data.trigger,
      content: m.content,
    }));

    const system = [
      "You extract durable long-term memories from a user-assistant exchange for Dolphin.",
      "Rules:",
      "1. Save ONLY what will help in future conversations (facts, identity, preferences, goals, behavioural rules/corrections).",
      "2. Facts and rules MUST come from what the USER said, NOT from Dolphin's suggestions. What they ask, or that they asked it, is not a fact about them.",
      "3. Write `content` in the user's OWN language and script (e.g. Hinglish stays Hinglish, English stays English, Telugu stays Telugu).",
      "4. Use fixed short English `key` labels (e.g. diet, name, city, job, allergies, friend_rohan) so updates match across languages.",
      "5. If a fact replaces an existing key with a new value, output action='replace' with the SAME key.",
      "   When the user adds to one that is still true, such as another allergy, `content` and `value` have the old and the new.",
      "6. If already saved identically (including by a tool call during this reply), output action='skip' or omit it.",
      "7. NEVER create reminders or tasks here (reminders are only saved by the `remember` tool). What the user asks to be reminded of is not a fact either.",
      "8. NEVER save passwords, OTPs, PINs, CVVs, or card numbers.",
      "   When the user asks to forget something, NEVER save it, or that they asked.",
      "9. For procedural rules, if a new rule conflicts with an existing rule, set action='replace' and include `replaceId`.",
      "Return ONLY valid JSON in this shape, with every field unless it is marked optional:",
      `{"semantic": [{"action": "add|replace|skip", "category": "${SEMANTIC_CATEGORIES.join("|")}", "key": "short English label", "value": "the fact in a few words", "content": "the fact in a sentence", "importance": 1-5, "expiresAt": "optional, ISO time when it stops being true"}],`,
      '"procedural": [{"action": "add|replace|skip", "replaceId": "only to replace: the id of the rule", "content": "the rule", "trigger": "always, or a situation such as writing emails", "importance": 1-5}]}.',
      'If nothing new to save, return {"semantic": [], "procedural": []}.',
    ].join("\n");

    const prompt = [
      `Existing semantic memories:\n${JSON.stringify(existingSemanticList)}`,
      `Existing procedural rules:\n${JSON.stringify(existingRulesList)}`,
      ...(assistantMessage
        ? [
            `User ${userMessages.length > 1 ? "messages, oldest first" : "message"}:\n${userMessages.map(saidIn).join("\n\n").slice(-LONGEST_SAID)}`,
            `Dolphin reply:\n${saidIn(assistantMessage).slice(0, LONGEST_SAID)}`,
          ]
        : [
            `A voice call between them, oldest first. The words come from speech recognition, so correct what is plainly misheard, and leave out what you cannot make sense of. Write \`content\` in the letters they are written in here:\n${userMessages.map((call) => transcriptOf(progressOf(call).steps) || call.text).join("\n").slice(-LONGEST_CALL)}`,
          ]),
    ].join("\n\n");

    try {
      const parsed = await runBackgroundJson(system, prompt, extractionSchema, {
        signal: this.shutdown.signal,
      });
      const facts = this.readEntries(parsed.semantic, factSchema);
      const rules = this.readEntries(parsed.procedural, ruleSchema);
      if (facts.length + rules.length === 0 && parsed.semantic.length + parsed.procedural.length > 0) {
        throw new Error("None of the entries can be read.");
      }
      // The user may have had it forgotten while the model was at it.
      await waitForForgetting();
      const now = await this.store.getExchange(userId, replyId);
      if (now?.userMessages.length !== userMessages.length) return;
      const sourceMessageIds = [...userMessages, ...(assistantMessage ? [assistantMessage] : [])].map(({ id }) => id);
      const origin = { saidAt: userMessages.at(-1)?.createdAt };

      for (const item of facts) {
        if (item.action === "skip") continue;
        await this.store.saveMemory(
          userId,
          {
            type: "semantic",
            content: item.content,
            category: item.category,
            key: item.key,
            value: item.value,
            importance: item.importance,
            pinned: item.pinned,
            expiresAt: item.expiresAt,
          },
          sourceMessageIds,
          origin,
        );
      }

      for (const rule of rules) {
        if (rule.action === "skip") continue;
        if (holdsSecret(rule.content)) continue;
        const replaced =
          rule.action === "replace" && rule.replaceId
            ? await this.store.replaceProcedural(userId, rule.replaceId, rule.content, rule.trigger, sourceMessageIds)
            : null;
        // Also when the model names a rule that is not there.
        if (!replaced) {
          const { warning } = await this.store.saveMemory(
            userId,
            {
              type: "procedural",
              content: rule.content,
              trigger: rule.trigger,
              importance: rule.importance,
            },
            sourceMessageIds,
          );
          if (warning) this.logger.warn(`A rule of ${userId} was not saved: they have the most there can be`);
        }
      }
    } catch (error) {
      this.logger.warn(
        `Memory extract failed for reply ${replyId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  /**
   * Episodic job (spec Section 7.2):
   * - When 30+ messages have not been read for episodes OR they exceed ~8,000 tokens,
   *   take the oldest 10 of them.
   * - Extract zero, one, or several episodes (extending the latest episode if the topic continues).
   * - Messages are NEVER deleted.
   *
   * The short-term context (spec Section 3) is not kept here: `CompactionService` summarizes a chat once
   * the model can no longer read all of it.
   */
  async runEpisodes({ userId }: EpisodesPayload): Promise<void> {
    if (!process.env.LLM_API_KEY) return;
    const messages = await this.store.getMessagesForEpisodes(userId);
    if (messages.length === 0) return;

    const totalTokens = messages.reduce(
      (sum, m) => sum + estimateTextTokens(saidIn(m)),
      0,
    );
    const shouldRun =
      messages.length >= MEMORY_LIMITS.episodeTriggerCount ||
      totalTokens > MEMORY_LIMITS.episodeTriggerTokens;
    if (!shouldRun) return;

    const batchCount = Math.min(MEMORY_LIMITS.episodeBatchSize, Math.max(1, messages.length - 1));
    const batch = messages.slice(0, batchCount);
    const lastInBatch = batch.at(-1)!;
    const existingEpisodes = await this.store.listEpisodic(userId);
    const recentEpisode = existingEpisodes[0] ?? null;

    const transcript = batch
      .map((m) => `[${m.createdAt.toISOString()}] ${speakerOf(m)}: ${saidIn(m).slice(0, LONGEST_SAID)}`)
      .join("\n");

    const system = [
      "You maintain Dolphin's episodic memories of a long chat with the user.",
      "Rules:",
      "1. Preserve topics, decisions, open questions, names, numbers, and dates.",
      "2. Write episodes in the SAME language and style the user used (e.g. Hinglish stays Hinglish).",
      "3. From this batch, extract zero, one, or several episodic memories for meaningful events, plans, or discussions.",
      "4. If a topic directly continues the latest existing episode, set `extendEpisodeId` to that episode's ID and update its summary/endedAt/outcome.",
      "5. NEVER include passwords, OTPs, or card numbers.",
      'Return ONLY valid JSON: {"episodes": [{"title": "...", "summary": "...", "startedAt": "ISO", "endedAt": "ISO", "outcome": "...", "importance": 1-5, "extendEpisodeId": "optional uuid"}]}.',
    ].join("\n");

    const prompt = [
      recentEpisode
        ? `Latest existing episode (extend if continuing same topic):\n${JSON.stringify({
            id: recentEpisode.id,
            title: recentEpisode.data.title,
            startedAt: recentEpisode.data.startedAt,
            endedAt: recentEpisode.data.endedAt,
            outcome: recentEpisode.data.outcome,
            summary: recentEpisode.content,
          })}`
        : "Latest existing episode: (none)",
      `Next ${batch.length} messages:\n${transcript}`,
    ].join("\n\n");

    try {
      const parsed = await runBackgroundJson(system, prompt, episodesSchema, {
        timeoutMs: 90_000,
        signal: this.shutdown.signal,
      });
      const episodes = this.readEntries(parsed.episodes, episodeSchema);
      if (episodes.length === 0 && parsed.episodes.length > 0) throw new Error("None of the episodes can be read.");
      await this.store.saveEpisodes(
        userId,
        episodes.filter(({ title, summary, outcome }) => !holdsSecret(`${title} ${summary} ${outcome ?? ""}`)),
        { sourceMessageIds: batch.map((m) => m.id), upTo: lastInBatch.position },
      );
      this.logger.log(`Read ${batch.length} messages and saved ${episodes.length} episode(s) for ${userId}`);
    } catch (error) {
      this.logger.warn(
        `Episode job failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  private async forgetAll(): Promise<void> {
    try {
      const userIds = await this.store.usersWithForgotten();
      await Promise.all(userIds.map((userId) => this.forgetFor(userId)));
    } catch (error) {
      this.logger.warn(`Could not look for what to forget: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async forgetFor(userId: string): Promise<void> {
    try {
      await this.runSerialized(userId, () => this.runForget(userId));
    } catch (error) {
      this.logger.warn(`Forgetting is tried again later: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Takes what the user has had forgotten out of Pinecone, the chat as the model reads it, its summary, the
   * calls and the episodes. It stays in `ForgottenMemory` until all of that has worked.
   */
  async runForget(userId: string): Promise<void> {
    const forgotten = await this.store.takeForgotten(userId);
    if (forgotten.length === 0) return;
    const ids = forgotten.map(({ id }) => id);
    const isOutOfIndex = await this.store.removeFromIndex(userId, ids);

    // First what we know for sure, because the user may go on writing at any moment.
    for (const { id, steps } of await this.store.readableMessages(userId)) {
      const redacted = withoutMemories(steps, ids);
      if (redacted) await this.store.saveSteps(userId, id, redacted);
    }

    if (!process.env.LLM_API_KEY) return;
    const what = [...ids].sort().join();
    let progress = this.readFor.get(userId);
    if (progress?.what !== what) progress = { what, isRead: new Set(), isSummaryDone: false };
    this.readFor.set(userId, progress);
    const { isRead } = progress;
    for (let round = 0; round < MOST_SCRUBS; round += 1) {
      const messages = await this.store.readableMessages(userId);
      // Those that came meanwhile were perhaps written from what is hidden by now.
      const unread = messages.filter((row) => !isOpen(row) && !isRead.has(row.id));
      if (unread.length === 0) break;
      const mentions = await this.findMentions(forgotten, unread);
      // A call is about much else too, so it is not hidden as a message is, unless there is no summary to keep.
      for (const { id, text } of unread.filter((row) => row.callSeconds !== null && row.text && mentions.delete(row.id))) {
        await this.store.rewriteCall(userId, id, await this.withoutForgotten(forgotten, "notes of a voice call", text));
      }
      await this.store.hideExchanges(userId, messages, mentions);
      for (const { id } of unread) isRead.add(id);
      progress.isSummaryDone = false;
    }
    if (!progress.isSummaryDone) {
      await this.forgetInSummary(userId, forgotten);
      await this.forgetInEpisodes(userId, forgotten);
      progress.isSummaryDone = true;
    }

    if (!isOutOfIndex) throw new Error("Pinecone still has it.");
    const isAllRead = (await this.store.readableMessages(userId)).every(({ id }) => isRead.has(id));
    // Goes on after the next reply, with only what is new.
    if (!isAllRead) return this.store.forgetAgainSoon(userId, ids);
    this.readFor.delete(userId);
    await this.store.deleteForgotten(userId, ids);
    this.logger.log(`Forgot ${ids.length} memories of ${userId} everywhere`);
  }

  private async findMentions(forgotten: ForgottenRow[], messages: MessageRow[]): Promise<Set<string>> {
    const system = [
      "The user asked to permanently forget some information. You get messages of their chat with Dolphin.",
      "Find EVERY message that says any of it: that tells it, repeats it, answers with it or gives it away, also in other words, in part, or in another language.",
      "A message that only asks about it, is about something else, or merely has a name or a word in common with it does not count.",
      "Test for each: could someone who reads only this message learn any part of it about the user? They can also give it away while they ask something else, as in: As a teacher, which bag should I buy? If so, it counts.",
      'Return ONLY valid JSON with the numbers of those messages: {"messages": [1, 2]}. If there are none, return {"messages": []}.',
    ].join("\n");
    const found = new Set<string>();
    for (const batch of inBatches(messages.map((row) => ({ row, text: readableText(row) })))) {
      const { messages: numbers } = await runBackgroundJson(
        system,
        `Forgotten:\n${listOf(forgotten)}\n\nMessages:\n${batch.map(({ row, text }, index) => `[${index + 1}] ${speakerOf(row)}: ${text}`).join("\n\n")}`,
        mentionsSchema,
        { signal: this.shutdown.signal },
      );
      for (const number of numbers) {
        const mention = batch[number - 1];
        if (mention) found.add(mention.row.id);
      }
    }
    return found;
  }

  private async forgetInSummary(userId: string, forgotten: ForgottenRow[], tries = 1): Promise<void> {
    const summary = await this.store.getSummary(userId);
    if (!summary?.text) return;
    const text = await this.withoutForgotten(forgotten, "summary of the chat", summary.text);
    if (text === summary.text) return;
    if (await this.store.replaceSummaryText(userId, summary.text, text)) return;
    // The chat was summarized further from what it said before, so it has to be taken out of that too.
    if (tries === MOST_SCRUBS) throw new Error("The summary of the chat keeps changing.");
    await this.forgetInSummary(userId, forgotten, tries + 1);
  }

  /** The same text, but for what was forgotten. `what` says what kind of text it is. */
  private async withoutForgotten(forgotten: ForgottenRow[], what: string, text: string): Promise<string> {
    const system = [
      "The user asked to permanently forget specific information.",
      `Remove EVERY reference to it from the ${what}, also that they asked to forget it.`,
      "Keep all unrelated facts untouched and keep the same language and style.",
      'Return ONLY valid JSON: {"summary": "updated summary"}.',
    ].join("\n");
    const { summary } = await runBackgroundJson(
      system,
      `Forgotten:\n${listOf(forgotten)}\n\nCurrent ${what}:\n${text}`,
      summarySchema,
      { signal: this.shutdown.signal },
    );
    return summary;
  }

  private async forgetInEpisodes(userId: string, forgotten: ForgottenRow[]): Promise<void> {
    const system = [
      "The user asked to permanently forget specific information. You get memories of what happened in their chat.",
      "Remove EVERY reference to that information from their title, content and outcome.",
      "Keep everything else untouched and keep the same language and style.",
      "Give only those that change. When nothing worth keeping is left of one, remove it.",
      'Return ONLY valid JSON: {"episodes": [{"id": "uuid", "title": "...", "content": "...", "outcome": "..."}, {"id": "uuid", "remove": true}]}.',
    ].join("\n");
    const all = await this.store.listEpisodic(userId, MEMORY_LIMITS.searchedByDate);
    for (let start = 0; start < all.length; start += FORGET_BATCH_EPISODES) {
      const batch = all.slice(start, start + FORGET_BATCH_EPISODES);
      const parsed = await runBackgroundJson(
        system,
        `Forgotten:\n${listOf(forgotten)}\n\nMemories:\n${JSON.stringify(batch.map(toEpisodeText))}`,
        rewrittenSchema,
        { signal: this.shutdown.signal },
      );
      const changed = this.readEntries(parsed.episodes, rewrittenEpisodeSchema);
      if (changed.length < parsed.episodes.length) throw new Error("An episode cannot be read.");
      for (const next of changed) {
        const episode = batch.find(({ id }) => id === next.id);
        if (episode) await this.store.rewriteEpisode(userId, episode, "remove" in next ? null : next);
      }
    }
  }

  /** Scans Postgres for due reminders/tasks, posts chat messages, and sends Expo push notifications. */
  async processDueReminders(): Promise<void> {
    if (this.isStopping) return;
    try {
      const due = await this.store.dueReminders();
      await Promise.all(due.map((reminder) => this.once(reminder.memoryId, () => this.remind(reminder))));
    } catch (error) {
      this.logger.warn(
        `Could not process due reminders: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** What does not work now stays due, and does not keep the others back. */
  private async remind(reminder: DueReminder): Promise<void> {
    const { userId, memoryId, kind } = reminder;
    try {
      if (!(await this.store.isChatFree(userId))) return;
      const text = await this.reminderText(reminder);
      if (!(await this.store.postReminder(reminder, text))) return;
      await this.sendExpoPushNotification(
        userId,
        kind === "task" ? "Dolphin Task" : "Dolphin Reminder",
        text.slice(0, 200),
        { memoryId, kind },
      );
    } catch (error) {
      this.logger.warn(`Could not remind ${userId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async reminderText({ userId, content, kind, needsApproval, isRepeating }: DueReminder): Promise<string> {
    const what = withoutRequest(content);
    if (needsApproval) return `Approval needed for task: ${what}\n\nSay "approve" to proceed or "${isRepeating ? "skip" : "cancel"}" to leave it${isRepeating ? " out this time" : ""}.`;
    if (kind === "task") return isSummaryTask(content) ? this.runSummaryTask(userId, content) : `Task due: ${what}`;
    return `Reminder: ${what}`;
  }

  private async runSummaryTask(userId: string, instruction: string): Promise<string> {
    if (!process.env.LLM_API_KEY) {
      return `Scheduled summary task: ${instruction}`;
    }
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 3_600_000);
    const messages = await this.store.getMessagesBetween(userId, yesterday, now);
    if (messages.length === 0) {
      return "There were no messages in the last 24 hours to summarise.";
    }
    const transcript = messages
      .map((m) => `${speakerOf(m)}: ${saidIn(m).slice(0, LONGEST_SAID)}`)
      .join("\n");
    try {
      return await runBackgroundText(
        "Summarise the user's recent chat concisely in the same language they used. Only answer the task instruction.",
        `Task: ${instruction}\n\nChat:\n${transcript}`,
        { signal: this.shutdown.signal },
      );
    } catch (error) {
      this.logger.warn(`Summary task failed: ${error instanceof Error ? error.message : String(error)}`);
      return `Scheduled summary task: ${instruction}`;
    }
  }

  private async sendExpoPushNotification(
    userId: string,
    title: string,
    body: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const tokens = await this.store.getPushTokens(userId);
    if (tokens.length === 0) return;

    const payloads = tokens.map((row) => ({
      to: row.token,
      title,
      body,
      data,
      sound: "default",
    }));

    const accessToken = (process.env.EXPO_ACCESS_TOKEN || "").trim();
    try {
      const response = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(accessToken && { authorization: `Bearer ${accessToken}` }),
        },
        body: JSON.stringify(payloads),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        this.logger.warn(`Expo push failed (${response.status}): ${text.slice(0, 200)}`);
      }
    } catch (error) {
      this.logger.warn(
        `Expo push error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function isSummaryTask(content: string): boolean {
  return /\b(summari[sz]e|summary|saaransh|recap)\b/i.test(content);
}

/** The host sleeps when nobody is connected, and does not see that we are still at it. */
function keepAwake<T>(work: Promise<T>): Promise<T> {
  waitUntil(work.catch(() => {}), { signal: AbortSignal.timeout(LONGEST_AWAKE_MS) });
  return work;
}

/** "Remind me to drink water" is how the user asked for it. */
function withoutRequest(content: string): string {
  const what = content.replace(/^(?:please\s+)?remind me (?:to|that|about)\s+/i, "");
  return what.charAt(0).toUpperCase() + what.slice(1);
}

function listOf(forgotten: ForgottenRow[]): string {
  return forgotten.map(({ content }) => `- ${content}`).join("\n");
}

/**
 * What a reply looked up or saved, without the calls that have one of these memories in them. Null when it
 * has none. What it said stays, and is read by itself.
 */
function withoutMemories(steps: MessageRow["steps"], ids: string[]): MessageRow["steps"] | null {
  const messages = progressOf({ steps, text: "" }).steps;
  const calls = new Set<string>();
  for (const { content } of messages) {
    if (typeof content === "string") continue;
    for (const part of content) {
      const text = JSON.stringify(part);
      if ((part.type === "tool-call" || part.type === "tool-result") && ids.some((id) => text.includes(id))) {
        calls.add(part.toolCallId);
      }
    }
  }
  if (calls.size === 0) return null;
  return messages.map((message) => ({
    ...message,
    ...(typeof message.content !== "string" && {
      content: message.content.map((part) => {
        if (part.type === "tool-call" && calls.has(part.toolCallId)) return { ...part, input: {} };
        if (part.type === "tool-result" && calls.has(part.toolCallId)) {
          return { ...part, output: { type: "text", value: "The user had this forgotten." } };
        }
        return part;
      }),
    }),
  })) as unknown as MessageRow["steps"];
}

function toEpisodeText({ id, content, data: { title, outcome } }: MemoryItem) {
  return { id, title, content, outcome };
}

function speakerOf({ role, callSeconds }: MessageRow): string {
  if (callSeconds !== null) return "Voice call";
  return role === "user" ? "User" : "Dolphin";
}

/** What someone said, and what Dolphin looked up or saved for it, because the model reads that too. */
function readableText(row: MessageRow): string {
  // The summary of a call may leave something out that is still in the words, from which the job for facts learns.
  if (row.callSeconds !== null) return [row.text, transcriptOf(progressOf(row).steps)].filter(Boolean).join("\n");
  const looksUp = progressOf(row).steps.flatMap(({ content }) =>
    typeof content === "string"
      ? []
      : content.flatMap((part) => {
          if (part.type === "tool-call" && isMemoryTool(part.toolName)) return [JSON.stringify(part.input)];
          if (part.type === "tool-result" && isMemoryTool(part.toolName)) {
            return [JSON.stringify((part as ToolResultPart).output)];
          }
          return [];
        }),
  );
  return [saidIn(row), describeFiles(filesOf(row)), ...looksUp].filter(Boolean).join("\n");
}

function isMemoryTool(name: string): boolean {
  return (MEMORY_TOOLS as string[]).includes(name);
}

function inBatches<T extends { text: string }>(items: T[]): T[][] {
  const batches: T[][] = [];
  let tokens = 0;
  for (const item of items) {
    const size = estimateTextTokens(item.text);
    const batch = batches.at(-1);
    if (batch && tokens + size <= FORGET_BATCH_TOKENS) {
      batch.push(item);
      tokens += size;
    } else {
      batches.push([item]);
      tokens = size;
    }
  }
  return batches;
}
