import { randomUUID } from "node:crypto";

import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, or } from "@prisma/orm-postgres/orm-client";
import rrulePkg from "rrule";
import { Temporal } from "temporal-polyfill";

const { RRule } = rrulePkg;

import { PrismaService } from "../prisma.service.ts";
import type { Models } from "../prisma/contract.d.ts";
import {
  type AlwaysLoadedMemory,
  computeMemoryRankScore,
  MEMORY_LIMITS,
  type MemoryItem,
  type MemoryType,
  normalizeMemoryKey,
  PINNED_SEMANTIC_KEYS,
  type RememberInput,
  type ReminderAction,
  type ReminderInfo,
  type ReminderKind,
  type ReminderStatus,
  type ReminderTriggerType,
  type SearchMemoryResult,
} from "./memory.types.ts";
import { PineconeService } from "./pinecone.service.ts";

type MemoryRow = Models.public_Memory;
type ReminderRow = Models.public_Reminder;
type ChatSummaryRow = Models.public_ChatSummary;
type PushTokenRow = Models.public_PushToken;
type Transaction = Parameters<Parameters<PrismaService["db"]["transaction"]>[0]>[0];

function toReminderInfo(row: ReminderRow): ReminderInfo {
  return {
    memoryId: row.memoryId,
    kind: row.kind,
    triggerType: row.triggerType,
    dueAt: row.dueAt ? row.dueAt.toISOString() : null,
    repeatRule: row.repeatRule,
    needsApproval: row.needsApproval,
    status: row.status,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
  };
}

function toMemoryItem(row: MemoryRow, reminder?: ReminderRow | null): MemoryItem {
  return {
    id: row.id,
    type: row.type,
    content: row.content,
    data: (row.data && typeof row.data === "object" && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : {}),
    importance: row.importance,
    pinned: row.pinned,
    status: row.status,
    replacesId: row.replacesId,
    sourceMessageIds: [...(row.sourceMessageIds ?? [])],
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(reminder !== undefined && { reminder: reminder ? toReminderInfo(reminder) : null }),
  };
}

function isUnexpired(row: Pick<MemoryRow, "expiresAt">, now: Date): boolean {
  return !row.expiresAt || row.expiresAt.getTime() > now.getTime();
}

function shouldIndexInPinecone(type: MemoryType, triggerType?: ReminderTriggerType): boolean {
  return type === "semantic" || type === "episodic" || (type === "prospective" && triggerType === "topic");
}

function parseOptionalDate(raw: string | undefined, options: { endOfDay?: boolean; timezone?: string } = {}): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Date-only string (YYYY-MM-DD): treat `toDate` as end of day so events on that date match.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = options.endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z";
    const parsed = new Date(`${trimmed}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  // Naive local datetime without timezone offset: interpret in user's timezone instead of server UTC.
  if (
    options.timezone &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed)
  ) {
    try {
      const epochMs = Temporal.PlainDateTime.from(trimmed)
        .toZonedDateTime(sanitizeTimezone(options.timezone))
        .epochMilliseconds;
      return new Date(epochMs);
    } catch {
      // Fall through to standard Date parsing.
    }
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Computes the next run time after `after` for an RFC 5545 RRULE string. */
export function computeNextOccurrence(
  repeatRule: string,
  baseDueAt: Date,
  after: Date,
): Date | null {
  try {
    const clean = repeatRule.trim().replace(/^RRULE:/i, "");
    const options = RRule.parseString(clean);
    options.dtstart = baseDueAt;
    const rule = new RRule(options);
    return rule.after(after, false);
  } catch {
    return null;
  }
}

/** Validates an IANA timezone string, falling back to Asia/Kolkata. */
export function sanitizeTimezone(raw: string | undefined): string {
  if (!raw || typeof raw !== "string") return "Asia/Kolkata";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return "Asia/Kolkata";
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return trimmed;
  } catch {
    return "Asia/Kolkata";
  }
}

@Injectable()
export class MemoryStore {
  private readonly logger = new Logger(MemoryStore.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PineconeService) private readonly pinecone: PineconeService,
  ) {}

  /** Per-user transaction lock so memory updates for one user run strictly sequentially. */
  withUserLock<T>(userId: string, apply: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.prisma.db.transaction(async (tx) => {
      const lock = tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`;
      await tx.execute(lock.affectedCount().build());
      return apply(tx);
    });
  }

  async getUserTimezone(userId: string): Promise<string> {
    const profile = await this.prisma.db.orm.public.UserProfile.first({ id: userId });
    return sanitizeTimezone(profile?.timezone);
  }

  async setUserTimezone(userId: string, timezone: string): Promise<string> {
    const safe = sanitizeTimezone(timezone);
    await this.prisma.db.orm.public.UserProfile.where({ id: userId }).updateFirst({ timezone: safe });
    return safe;
  }

  async getSummary(userId: string): Promise<ChatSummaryRow | null> {
    return this.prisma.db.orm.public.ChatSummary.first({ userId });
  }

  /**
   * Loads everything that is ALWAYS included in the system prompt:
   * - Pinned active unexpired semantic memories (up to 20)
   * - All active procedural rules (up to 30)
   * - Prospective reminders/tasks due in the next 24h (plus overdue pending/waiting_approval)
   */
  async loadAlwaysLoaded(userId: string, now = new Date()): Promise<AlwaysLoadedMemory> {
    const windowEnd = new Date(now.getTime() + MEMORY_LIMITS.prospectiveWindowHours * 3_600_000);

    const [profile, semanticRows, proceduralRows, activeReminders] = await Promise.all([
      this.prisma.db.orm.public.UserProfile.first({ id: userId }),
      this.prisma.db.orm.public.Memory.where({ userId, type: "semantic", status: "active", pinned: true })
        .orderBy((m) => m.importance.desc())
        .limit(MEMORY_LIMITS.pinnedSemantic)
        .all(),
      this.prisma.db.orm.public.Memory.where({ userId, type: "procedural", status: "active" })
        .orderBy((m) => m.createdAt.asc())
        .limit(MEMORY_LIMITS.procedural)
        .all(),
      this.prisma.db.orm.public.Reminder.where({ userId, triggerType: "time" })
        .where((r) =>
          and(
            or(r.status.eq("pending"), r.status.eq("waiting_approval")),
            r.dueAt.lte(windowEnd),
          ),
        )
        .orderBy((r) => r.dueAt.asc())
        .limit(20)
        .all(),
    ]);

    const reminderMemoryIds = activeReminders.map((r) => r.memoryId);
    const reminderMemoryRows =
      reminderMemoryIds.length > 0
        ? await this.prisma.db.orm.public.Memory.where({ userId, status: "active" })
            .where((m) => m.id.in(reminderMemoryIds))
            .all()
        : [];
    const memoryById = new Map(reminderMemoryRows.map((m) => [m.id, m]));

    const upcomingReminders: MemoryItem[] = [];
    for (const reminder of activeReminders) {
      const mem = memoryById.get(reminder.memoryId);
      if (mem && isUnexpired(mem, now)) {
        upcomingReminders.push(toMemoryItem(mem, reminder));
      }
    }

    return {
      timezone: sanitizeTimezone(profile?.timezone),
      pinnedSemantic: semanticRows.filter((row) => isUnexpired(row, now)).map((r) => toMemoryItem(r)),
      procedural: proceduralRows.filter((row) => isUnexpired(row, now)).map((r) => toMemoryItem(r)),
      upcomingReminders,
    };
  }

  /** Lists active memories for the Memory screen (optionally filtered by type). */
  async listActive(userId: string, type?: MemoryType, now = new Date()): Promise<MemoryItem[]> {
    const rows = await this.prisma.db.orm.public.Memory.where({
      userId,
      status: "active",
      ...(type && { type }),
    })
      .orderBy((m) => m.updatedAt.desc())
      .limit(200)
      .all();

    const active = rows.filter((row) => isUnexpired(row, now));
    const prospectiveIds = active.filter((r) => r.type === "prospective").map((r) => r.id);
    const reminders =
      prospectiveIds.length > 0
        ? await this.prisma.db.orm.public.Reminder.where({ userId })
            .where((r) => r.memoryId.in(prospectiveIds))
            .all()
        : [];
    const reminderMap = new Map(reminders.map((r) => [r.memoryId, r]));

    return active.map((row) =>
      toMemoryItem(row, row.type === "prospective" ? (reminderMap.get(row.id) ?? null) : undefined),
    );
  }

  /** Lists reminders & tasks for the user (for Tasks screen / tool inspection). */
  async listReminders(userId: string): Promise<MemoryItem[]> {
    const reminders = await this.prisma.db.orm.public.Reminder.where({ userId })
      .orderBy((r) => r.updatedAt.desc())
      .limit(100)
      .all();
    if (reminders.length === 0) return [];
    const ids = reminders.map((r) => r.memoryId);
    const memories = await this.prisma.db.orm.public.Memory.where({ userId })
      .where((m) => m.id.in(ids))
      .all();
    const memoryById = new Map(memories.map((m) => [m.id, m]));
    return reminders.flatMap((reminder) => {
      const mem = memoryById.get(reminder.memoryId);
      return mem ? [toMemoryItem(mem, reminder)] : [];
    });
  }

  /** Returns active semantic memories (with keys) and active procedural rules for background extraction. */
  async listForExtraction(userId: string, now = new Date()): Promise<{
    semantic: MemoryItem[];
    procedural: MemoryItem[];
  }> {
    const [semanticRows, proceduralRows] = await Promise.all([
      this.prisma.db.orm.public.Memory.where({ userId, type: "semantic", status: "active" })
        .orderBy((m) => m.updatedAt.desc())
        .limit(100)
        .all(),
      this.prisma.db.orm.public.Memory.where({ userId, type: "procedural", status: "active" })
        .orderBy((m) => m.createdAt.asc())
        .limit(MEMORY_LIMITS.procedural)
        .all(),
    ]);
    return {
      semantic: semanticRows.filter((r) => isUnexpired(r, now)).map((r) => toMemoryItem(r)),
      procedural: proceduralRows.filter((r) => isUnexpired(r, now)).map((r) => toMemoryItem(r)),
    };
  }

  /** Saves a memory created by the `remember` tool or background extraction job. */
  async saveMemory(
    userId: string,
    input: RememberInput,
    sourceMessageIds: string[] = [],
  ): Promise<{ memory: MemoryItem; replacedId?: string | null; warning?: string }> {
    const now = new Date();
    const expiresAt = parseOptionalDate(input.expiresAt);
    const importance = input.importance ?? (input.type === "procedural" ? 4 : 3);

    if (input.type === "prospective") {
      return this.saveReminderMemory(userId, input, sourceMessageIds, importance, expiresAt);
    }

    if (input.type === "procedural") {
      const result = await this.withUserLock(userId, async (tx) => {
        const existing = await tx.orm.public.Memory.where({
          userId,
          type: "procedural",
          status: "active",
        }).all();
        const normalizedContent = input.content.trim().toLowerCase();
        const duplicate = existing.find((m) => m.content.trim().toLowerCase() === normalizedContent);
        if (duplicate) return { memory: toMemoryItem(duplicate), replacedId: null, isDuplicate: true };

        const warning =
          existing.length >= MEMORY_LIMITS.procedural
            ? `Procedural rule limit (${MEMORY_LIMITS.procedural}) reached. Ask the user which rule to remove.`
            : undefined;

        const id = randomUUID();
        const data = { trigger: input.trigger?.trim() || "always" };
        const created = await tx.orm.public.Memory.create({
          id,
          userId,
          type: "procedural",
          content: input.content.trim(),
          data,
          importance,
          pinned: true,
          status: "active",
          sourceMessageIds,
          expiresAt,
        });
        return { memory: toMemoryItem(created), replacedId: null, isDuplicate: false, warning };
      });
      return {
        memory: result.memory,
        replacedId: result.replacedId,
        ...(result.warning && { warning: result.warning }),
      };
    }

    // Semantic memory: replace existing active memory with the same normalized key (cross-language safe!).
    const key = input.key ? normalizeMemoryKey(input.key) : undefined;
    const category = input.category ?? "fact";
    const value = input.value ?? input.content;
    const autoPinned = key ? PINNED_SEMANTIC_KEYS.has(key) : false;

    const result = await this.withUserLock(userId, async (tx) => {
      let replacedId: string | null = null;
      let existingPinned = false;

      if (key) {
        const candidates = await tx.orm.public.Memory.where({
          userId,
          type: "semantic",
          status: "active",
        }).all();
        const match = candidates.find((row) => {
          const data = row.data as Record<string, unknown> | null;
          return typeof data?.key === "string" && normalizeMemoryKey(data.key) === key;
        });
        if (match) {
          // Idempotency: if identical content already exists, skip duplicate insert and vector upsert.
          if (match.content.trim().toLowerCase() === input.content.trim().toLowerCase()) {
            return { memory: toMemoryItem(match), replacedId: null, skippedVector: true };
          }
          replacedId = match.id;
          existingPinned = match.pinned;
          await tx.orm.public.Memory.where({ id: match.id }).updateAndCount({ status: "replaced" });
        }
      }

      const pinnedCount =
        input.pinned || autoPinned || existingPinned
          ? (
              await tx.orm.public.Memory.where({
                userId,
                type: "semantic",
                status: "active",
                pinned: true,
              }).all()
            ).filter((r) => isUnexpired(r, now)).length
          : 0;
      const shouldPin =
        (input.pinned ?? (autoPinned || existingPinned)) &&
        pinnedCount < MEMORY_LIMITS.pinnedSemantic;

      const data = {
        category,
        ...(key && { key }),
        value,
      };
      const id = randomUUID();
      const created = await tx.orm.public.Memory.create({
        id,
        userId,
        type: "semantic",
        content: input.content.trim(),
        data,
        importance: shouldPin ? Math.max(importance, 4) : importance,
        pinned: shouldPin,
        status: "active",
        replacesId: replacedId,
        sourceMessageIds,
        expiresAt,
      });
      return { memory: toMemoryItem(created), replacedId, skippedVector: false };
    });

    if (result.replacedId) {
      await this.pinecone.deleteMemories(userId, [result.replacedId]);
    }
    if (!result.skippedVector) {
      await this.pinecone.upsertMemory(userId, result.memory.id, "semantic", result.memory.content);
    }
    return { memory: result.memory, replacedId: result.replacedId };
  }

  /** Replaces an existing procedural rule by ID with a new conflicting rule. */
  async replaceProcedural(
    userId: string,
    oldId: string,
    content: string,
    trigger: string,
    sourceMessageIds: string[] = [],
  ): Promise<MemoryItem | null> {
    return this.withUserLock(userId, async (tx) => {
      const old = await tx.orm.public.Memory.first({
        id: oldId,
        userId,
        type: "procedural",
        status: "active",
      });
      if (!old) return null;
      await tx.orm.public.Memory.where({ id: oldId }).updateAndCount({ status: "replaced" });
      const created = await tx.orm.public.Memory.create({
        id: randomUUID(),
        userId,
        type: "procedural",
        content: content.trim(),
        data: { trigger: trigger || "always" },
        importance: old.importance,
        pinned: true,
        status: "active",
        replacesId: oldId,
        sourceMessageIds,
      });
      return toMemoryItem(created);
    });
  }

  /** Saves or extends an episodic memory from the episode job. */
  async saveEpisodic(
    userId: string,
    episode: {
      title: string;
      summary: string;
      startedAt: string;
      endedAt: string;
      outcome?: string;
      importance?: number;
      extendEpisodeId?: string;
    },
    sourceMessageIds: string[],
  ): Promise<MemoryItem> {
    const now = new Date();
    const saved = await this.withUserLock(userId, async (tx) => {
      if (episode.extendEpisodeId) {
        const existing = await tx.orm.public.Memory.first({
          id: episode.extendEpisodeId,
          userId,
          type: "episodic",
          status: "active",
        });
        if (existing) {
          const prevData = (existing.data ?? {}) as Record<string, unknown>;
          const mergedSources = Array.from(
            new Set([...(existing.sourceMessageIds ?? []), ...sourceMessageIds]),
          );
          const updated = await tx.orm.public.Memory.where({ id: existing.id }).updateFirst({
            content: episode.summary.trim(),
            data: {
              title: episode.title || String(prevData.title ?? ""),
              startedAt: String(prevData.startedAt ?? episode.startedAt),
              endedAt: episode.endedAt || now.toISOString(),
              ...(episode.outcome && { outcome: episode.outcome }),
            },
            importance: Math.max(existing.importance, episode.importance ?? 3),
            sourceMessageIds: mergedSources,
          });
          if (updated) return toMemoryItem(updated);
        }
      }

      const id = randomUUID();
      const created = await tx.orm.public.Memory.create({
        id,
        userId,
        type: "episodic",
        content: episode.summary.trim(),
        data: {
          title: episode.title.trim(),
          startedAt: episode.startedAt || now.toISOString(),
          endedAt: episode.endedAt || now.toISOString(),
          ...(episode.outcome && { outcome: episode.outcome.trim() }),
        },
        importance: episode.importance ?? 3,
        pinned: false,
        status: "active",
        sourceMessageIds,
      });
      return toMemoryItem(created);
    });

    await this.pinecone.upsertMemory(
      userId,
      saved.id,
      "episodic",
      `${String(saved.data.title ?? "")}: ${saved.content}`,
    );
    return saved;
  }

  private async saveReminderMemory(
    userId: string,
    input: RememberInput,
    sourceMessageIds: string[],
    importance: number,
    expiresAt: Date | null,
  ): Promise<{ memory: MemoryItem; replacedId?: null; warning?: string }> {
    const kind: ReminderKind = input.kind ?? "remind";
    const triggerType: ReminderTriggerType = input.triggerType ?? (input.dueAt ? "time" : "topic");
    const timezone = await this.getUserTimezone(userId);
    const dueAt = parseOptionalDate(input.dueAt, { timezone });

    if (triggerType === "time" && !dueAt) {
      return {
        memory: {
          id: "",
          type: "prospective",
          content: input.content,
          data: {},
          importance,
          pinned: false,
          status: "active",
          replacesId: null,
          sourceMessageIds,
          expiresAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          reminder: null,
        },
        warning: "Missing or invalid dueAt timestamp. Ask the user for the exact date and time before saving.",
      };
    }

    // Spec Section 7.4: tasks default to needing approval only when caller says so (or unclear).
    const needsApproval = kind === "task" ? Boolean(input.needsApproval) : false;
    const status: ReminderStatus = needsApproval ? "waiting_approval" : "pending";

    const { memory, reminder } = await this.withUserLock(userId, async (tx) => {
      const id = randomUUID();
      const createdMemory = await tx.orm.public.Memory.create({
        id,
        userId,
        type: "prospective",
        content: input.content.trim(),
        data: {},
        importance: Math.max(importance, 4),
        pinned: false,
        status: "active",
        sourceMessageIds,
        expiresAt,
      });
      const createdReminder = await tx.orm.public.Reminder.create({
        memoryId: id,
        userId,
        kind,
        triggerType,
        dueAt,
        repeatRule: input.repeatRule?.trim() || null,
        needsApproval,
        status,
      });
      return { memory: createdMemory, reminder: createdReminder };
    });

    if (shouldIndexInPinecone("prospective", triggerType)) {
      await this.pinecone.upsertMemory(userId, memory.id, "prospective", memory.content);
    }

    return { memory: toMemoryItem(memory, reminder), replacedId: null };
  }

  /**
   * Searches active, unexpired memories for a user (spec Section 6):
   * - Vector search via Pinecone when configured (70% similarity, 20% importance, 10% recency)
   * - Date range filter on episodic memories (for questions like "last week")
   * - Keyword fallback in Postgres if Pinecone is not configured or fails
   * - Max 10 results, drops weak matches
   * - Marks matched topic reminders as `done` after returning them
   */
  async searchMemories(
    userId: string,
    options: {
      query: string;
      type?: MemoryType;
      fromDate?: string;
      toDate?: string;
      now?: Date;
      markTopicRemindersDone?: boolean;
    },
  ): Promise<SearchMemoryResult[]> {
    const now = options.now ?? new Date();
    const fromDate = parseOptionalDate(options.fromDate);
    const toDate = parseOptionalDate(options.toDate, { endOfDay: true });

    // Date-range lookup (e.g. "what happened last week?")
    if (fromDate || toDate) {
      const dateFiltered = await this.prisma.db.orm.public.Memory.where({
        userId,
        status: "active",
        ...(options.type && { type: options.type }),
      })
        .orderBy((m) => m.createdAt.desc())
        .limit(100)
        .all();

      const matching = dateFiltered.filter((row) => {
        if (!isUnexpired(row, now)) return false;
        const data = (row.data ?? {}) as Record<string, unknown>;
        const start =
          row.type === "episodic" && typeof data.startedAt === "string"
            ? parseOptionalDate(data.startedAt) ?? row.createdAt
            : row.createdAt;
        if (fromDate && start < fromDate) return false;
        if (toDate && start > toDate) return false;
        return true;
      });

      const ranked = matching.map((row) => ({
        row,
        similarity: 0.75,
        score: computeMemoryRankScore(0.75, row.importance, row.updatedAt, now),
      }));
      ranked.sort((a, b) => b.score - a.score);
      return this.hydrateSearchResults(userId, ranked.slice(0, MEMORY_LIMITS.searchResults), options.markTopicRemindersDone ?? true);
    }

    // Vector search via Pinecone
    const hits = await this.pinecone.searchMemories(userId, options.query, {
      type: options.type,
      topK: 30,
    });

    if (hits && hits.length > 0) {
      const ids = hits.map((h) => h.id);
      const rows = await this.prisma.db.orm.public.Memory.where({ userId, status: "active" })
        .where((m) => m.id.in(ids))
        .all();
      const rowMap = new Map(rows.map((r) => [r.id, r]));

      const ranked = hits
        .flatMap((hit) => {
          const row = rowMap.get(hit.id);
          if (!row || !isUnexpired(row, now)) return [];
          if (options.type && row.type !== options.type) return [];
          const score = computeMemoryRankScore(hit.score, row.importance, row.updatedAt, now);
          if (score < MEMORY_LIMITS.minSearchScore) return [];
          return [{ row, similarity: hit.score, score }];
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, MEMORY_LIMITS.searchResults);

      return this.hydrateSearchResults(userId, ranked, options.markTopicRemindersDone ?? true);
    }

    // Fallback: Postgres substring/word match when Pinecone is unconfigured or unavailable.
    const candidates = await this.prisma.db.orm.public.Memory.where({
      userId,
      status: "active",
      ...(options.type && { type: options.type }),
    })
      .orderBy((m) => m.updatedAt.desc())
      .limit(100)
      .all();

    const terms = options.query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^\p{L}\p{N}_]/gu, ""))
      .filter((t) => t.length >= 2);

    const ranked = candidates
      .flatMap((row) => {
        if (!isUnexpired(row, now)) return [];
        const haystack = `${row.content} ${JSON.stringify(row.data ?? {})}`.toLowerCase();
        if (terms.length === 0) {
          return [
            {
              row,
              similarity: 0.5,
              score: computeMemoryRankScore(0.5, row.importance, row.updatedAt, now),
            },
          ];
        }
        const matched = terms.filter((t) => haystack.includes(t)).length;
        if (matched === 0) return [];
        const similarity = matched / terms.length;
        const score = computeMemoryRankScore(similarity, row.importance, row.updatedAt, now);
        return [{ row, similarity, score }];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, MEMORY_LIMITS.searchResults);

    return this.hydrateSearchResults(userId, ranked, options.markTopicRemindersDone ?? true);
  }

  private async hydrateSearchResults(
    userId: string,
    ranked: Array<{ row: MemoryRow; similarity: number; score: number }>,
    markTopicDone: boolean,
  ): Promise<SearchMemoryResult[]> {
    const prospectiveIds = ranked.filter(({ row }) => row.type === "prospective").map(({ row }) => row.id);
    const reminders =
      prospectiveIds.length > 0
        ? await this.prisma.db.orm.public.Reminder.where({ userId })
            .where((r) => r.memoryId.in(prospectiveIds))
            .all()
        : [];
    const reminderMap = new Map(reminders.map((r) => [r.memoryId, r]));

    const results: SearchMemoryResult[] = [];
    const topicIdsToComplete: string[] = [];

    for (const { row, similarity, score } of ranked) {
      const reminder = row.type === "prospective" ? reminderMap.get(row.id) : undefined;
      // Skip already completed/cancelled reminders in active search.
      if (reminder && (reminder.status === "done" || reminder.status === "cancelled")) continue;
      if (markTopicDone && reminder?.triggerType === "topic" && reminder.status === "pending") {
        topicIdsToComplete.push(reminder.memoryId);
      }
      results.push({
        id: row.id,
        type: row.type,
        content: row.content,
        data: (row.data && typeof row.data === "object" && !Array.isArray(row.data)
          ? (row.data as Record<string, unknown>)
          : {}),
        importance: row.importance,
        score: Number(score.toFixed(3)),
        similarity: Number(similarity.toFixed(3)),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        ...(reminder && { reminder: toReminderInfo(reminder) }),
      });
    }

    if (topicIdsToComplete.length > 0) {
      await this.prisma.db.orm.public.Reminder.where({ userId })
        .where((r) => r.memoryId.in(topicIdsToComplete))
        .updateAll({ status: "done", lastRunAt: new Date() });
    }

    return results;
  }

  /**
   * Permanently deletes memories and their older `replaces_id` version chains from Postgres and
   * Pinecone, and marks their `source_message_ids` as `hidden_from_ai = true`.
   * Returns deleted memory texts so the caller can scrub them from the summary & episodes.
   */
  async forgetMemories(
    userId: string,
    rootIds: string[],
  ): Promise<{ deletedIds: string[]; deletedContents: string[]; hiddenMessageIds: string[] }> {
    if (rootIds.length === 0) {
      return { deletedIds: [], deletedContents: [], hiddenMessageIds: [] };
    }

    const result = await this.withUserLock(userId, async (tx) => {
      const allUserMemories = await tx.orm.public.Memory.where({ userId }).all();
      const byId = new Map(allUserMemories.map((m) => [m.id, m]));

      const toDelete = new Set<string>();
      const queue = [...rootIds];
      while (queue.length > 0) {
        const currentId = queue.pop()!;
        if (toDelete.has(currentId)) continue;
        const row = byId.get(currentId);
        if (!row) continue;
        toDelete.add(currentId);
        if (row.replacesId && !toDelete.has(row.replacesId)) {
          queue.push(row.replacesId);
        }
      }

      const deletedIds = [...toDelete];
      if (deletedIds.length === 0) {
        return { deletedIds: [], deletedContents: [], hiddenMessageIds: [] };
      }

      const deletedContents: string[] = [];
      const sourceMsgSet = new Set<string>();
      for (const id of deletedIds) {
        const row = byId.get(id);
        if (!row) continue;
        deletedContents.push(row.content);
        for (const msgId of row.sourceMessageIds ?? []) {
          sourceMsgSet.add(msgId);
        }
      }

      await tx.orm.public.Reminder.where({ userId })
        .where((r) => r.memoryId.in(deletedIds))
        .deleteAll();
      await tx.orm.public.Memory.where({ userId })
        .where((m) => m.id.in(deletedIds))
        .deleteAll();

      const hiddenMessageIds = [...sourceMsgSet];
      if (hiddenMessageIds.length > 0) {
        await tx.orm.public.ChatMessage.where({ userId })
          .where((m) => m.id.in(hiddenMessageIds))
          .updateAll({ hiddenFromAi: true });
      }

      return { deletedIds, deletedContents, hiddenMessageIds };
    });

    if (result.deletedIds.length > 0) {
      await this.pinecone.deleteMemories(userId, result.deletedIds);
    }

    return result;
  }

  /** Updates a reminder/task status or schedule. */
  async updateReminder(
    userId: string,
    memoryId: string,
    action: ReminderAction,
    options: { dueAt?: string; repeatRule?: string } = {},
  ): Promise<MemoryItem | null> {
    return this.withUserLock(userId, async (tx) => {
      const reminder = await tx.orm.public.Reminder.first({ memoryId, userId });
      if (!reminder) return null;

      let patch: Partial<{
        status: ReminderStatus;
        dueAt: Date | null;
        repeatRule: string | null;
        needsApproval: boolean;
      }> = {};

      switch (action) {
        case "complete":
          patch = { status: "done" };
          break;
        case "cancel":
          patch = { status: "cancelled" };
          break;
        case "approve":
          patch = { status: "pending", needsApproval: false };
          break;
        case "reschedule": {
          const timezone = await this.getUserTimezone(userId);
          const nextDue = parseOptionalDate(options.dueAt, { timezone });
          if (!nextDue) {
            throw new Error("Invalid dueAt timestamp for reschedule.");
          }
          patch = {
            status: reminder.needsApproval ? "waiting_approval" : "pending",
            dueAt: nextDue,
            ...(options.repeatRule !== undefined && { repeatRule: options.repeatRule || null }),
          };
          break;
        }
      }

      const updated = await tx.orm.public.Reminder.where({ memoryId, userId }).updateFirst(patch);
      const mem = await tx.orm.public.Memory.first({ id: memoryId, userId });
      if (!updated || !mem) return null;
      return toMemoryItem(mem, updated);
    });
  }

  /**
   * Atomically claims due time-triggered reminders across servers.
   * Repeating reminders advance `dueAt` to the next occurrence; one-shot reminders become `done`.
   * Tasks requiring approval move to `waiting_approval` and return with `needsApprovalPrompt: true`.
   */
  async claimDueReminders(now = new Date(), limit = 20): Promise<
    Array<{
      userId: string;
      memoryId: string;
      content: string;
      kind: ReminderKind;
      needsApprovalPrompt: boolean;
      repeatRule: string | null;
    }>
  > {
    return this.prisma.db.transaction(async (tx) => {
      const due = await tx.orm.public.Reminder.where({ status: "pending", triggerType: "time" })
        .where((r) => r.dueAt.lte(now))
        .orderBy((r) => r.dueAt.asc())
        .limit(limit)
        .forUpdate({ skipLocked: true })
        .all();

      const claimed: Array<{
        userId: string;
        memoryId: string;
        content: string;
        kind: ReminderKind;
        needsApprovalPrompt: boolean;
        repeatRule: string | null;
      }> = [];

      for (const reminder of due) {
        const mem = await tx.orm.public.Memory.first({ id: reminder.memoryId, userId: reminder.userId });
        if (!mem || mem.status !== "active" || !isUnexpired(mem, now)) {
          await tx.orm.public.Reminder.where({ memoryId: reminder.memoryId }).updateAndCount({
            status: "cancelled",
          });
          continue;
        }

        if (reminder.kind === "task" && reminder.needsApproval) {
          await tx.orm.public.Reminder.where({ memoryId: reminder.memoryId }).updateAndCount({
            status: "waiting_approval",
            lastRunAt: now,
          });
          claimed.push({
            userId: reminder.userId,
            memoryId: reminder.memoryId,
            content: mem.content,
            kind: reminder.kind,
            needsApprovalPrompt: true,
            repeatRule: reminder.repeatRule,
          });
          continue;
        }

        const nextDue =
          reminder.repeatRule && reminder.dueAt
            ? computeNextOccurrence(reminder.repeatRule, reminder.dueAt, now)
            : null;

        await tx.orm.public.Reminder.where({ memoryId: reminder.memoryId }).updateAndCount({
          lastRunAt: now,
          ...(nextDue ? { dueAt: nextDue, status: "pending" } : { status: "done" }),
        });

        claimed.push({
          userId: reminder.userId,
          memoryId: reminder.memoryId,
          content: mem.content,
          kind: reminder.kind,
          needsApprovalPrompt: false,
          repeatRule: reminder.repeatRule,
        });
      }
      return claimed;
    });
  }

  /** The oldest messages that have not been read for episodes yet, without those the user wants forgotten or tagged with external connector content. */
  async getMessagesForEpisodes(userId: string): Promise<Models.public_ChatMessage[]> {
    const progress = await this.prisma.db.orm.public.EpisodeProgress.first({ userId });
    return this.prisma.db.orm.public.ChatMessage.where({ userId, hiddenFromAi: false })
      .where((m) => m.sourceConnectionId.isNull())
      .where((m) => or(m.status.isNull(), m.status.eq("finished"), m.status.eq("stopped")))
      .where((m) => m.position.gt(progress?.upTo ?? 0))
      .orderBy((m) => m.position.asc())
      .limit(MEMORY_LIMITS.episodeTriggerCount)
      .all();
  }

  /** Never goes back, so a job that runs late does not have messages read again. */
  async saveEpisodeProgress(userId: string, upTo: number): Promise<void> {
    await this.withUserLock(userId, async (tx) => {
      const current = await tx.orm.public.EpisodeProgress.first({ userId });
      if (current && current.upTo >= upTo) return;
      await tx.orm.public.EpisodeProgress.upsert({ create: { userId, upTo }, update: { upTo } });
    });
  }

  /**
   * Takes something out of the summary of the chat. False when the summary is no longer the one that
   * `after` was made from: the chat may have been summarized further in the meantime.
   */
  async replaceSummaryText(userId: string, before: string, after: string): Promise<boolean> {
    const changed = await this.prisma.db.orm.public.ChatSummary.where({ userId, text: before })
      .updateAndCount({ text: after });
    return changed > 0;
  }

  async listEpisodic(userId: string): Promise<MemoryItem[]> {
    const rows = await this.prisma.db.orm.public.Memory.where({
      userId,
      type: "episodic",
      status: "active",
    })
      .orderBy((m) => m.updatedAt.desc())
      .limit(50)
      .all();
    return rows.map((r) => toMemoryItem(r));
  }

  async updateEpisodicContent(userId: string, id: string, content: string): Promise<void> {
    const updated = await this.prisma.db.orm.public.Memory.where({ id, userId }).updateFirst({ content });
    if (!updated) return;
    const data = (updated.data ?? {}) as Record<string, unknown>;
    const title = typeof data.title === "string" && data.title.trim() ? `${data.title.trim()}: ` : "";
    await this.pinecone.upsertMemory(userId, id, "episodic", `${title}${content}`);
  }

  /** Gets the latest finished exchange (last user message + latest assistant reply). */
  async getLatestExchange(userId: string, replyId: string): Promise<{
    userMessage: Models.public_ChatMessage | null;
    assistantMessage: Models.public_ChatMessage | null;
  }> {
    const assistantMessage = await this.prisma.db.orm.public.ChatMessage.first({
      id: replyId,
      userId,
      role: "assistant",
    });
    if (!assistantMessage || assistantMessage.sourceConnectionId !== null) {
      return { userMessage: null, assistantMessage: null };
    }
    const userMessage = await this.prisma.db.orm.public.ChatMessage.where({
      userId,
      role: "user",
      hiddenFromAi: false,
    })
      .where((m) => m.sourceConnectionId.isNull())
      .where((m) => m.position.lt(assistantMessage.position))
      .orderBy((m) => m.position.desc())
      .first();
    return { userMessage, assistantMessage };
  }

  /** Gets recent messages between two timestamps (for auto-run summary tasks). */
  async getMessagesBetween(userId: string, from: Date, to: Date): Promise<Models.public_ChatMessage[]> {
    return this.prisma.db.orm.public.ChatMessage.where({
      userId,
      hiddenFromAi: false,
    })
      .where((m) => m.sourceConnectionId.isNull())
      .where((m) =>
        and(
          or(m.status.isNull(), m.status.neq("replaced")),
          m.createdAt.gte(from),
          m.createdAt.lte(to),
        ),
      )
      .orderBy((m) => m.position.asc())
      .limit(100)
      .all();
  }

  /** Saves an Expo push token for a user. */
  async savePushToken(userId: string, token: string, platform: "android" | "ios"): Promise<PushTokenRow> {
    const existing = await this.prisma.db.orm.public.PushToken.first({ token });
    if (existing) {
      const updated = await this.prisma.db.orm.public.PushToken.where({ id: existing.id }).updateFirst({
        userId,
        platform,
      });
      return updated ?? existing;
    }
    return this.prisma.db.orm.public.PushToken.create({
      id: randomUUID(),
      userId,
      token,
      platform,
    });
  }

  async deletePushToken(userId: string, token: string): Promise<void> {
    await this.prisma.db.orm.public.PushToken.where({ userId, token }).deleteAll();
  }

  async getPushTokens(userId: string): Promise<PushTokenRow[]> {
    return this.prisma.db.orm.public.PushToken.where({ userId }).all();
  }

  /** Permanently deletes ALL data belonging to a user (account deletion, spec Section 8). */
  async deleteAllUserData(userId: string): Promise<void> {
    await this.withUserLock(userId, async (tx) => {
      await tx.orm.public.Reminder.where({ userId }).deleteAll();
      await tx.orm.public.Memory.where({ userId }).deleteAll();
      await tx.orm.public.EpisodeProgress.where({ userId }).deleteAll();
      await tx.orm.public.ChatSummary.where({ userId }).deleteAll();
      // Their subtasks go with them, so whatever still works on one can save nothing more.
      await tx.orm.public.Job.where({ userId }).deleteAll();
      await tx.orm.public.PushToken.where({ userId }).deleteAll();
      await tx.orm.public.ChatMessage.where({ userId }).deleteAll();
      await tx.orm.public.UserProfile.where({ id: userId }).deleteAll();
    });
    await this.pinecone.deleteUserNamespace(userId);
    this.logger.log(`Deleted all data for user ${userId}`);
  }
}
