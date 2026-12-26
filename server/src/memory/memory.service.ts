import { Inject, Injectable, Logger } from "@nestjs/common";

import type {
  ForgetToolInput,
  MemoryAccess,
  RememberToolInput,
  SearchMemoryToolInput,
  UpdateReminderToolInput,
} from "../agent-core/index.ts";
import { MemoryJobsService } from "./memory-jobs.service.ts";
import { buildMemoryPromptSection } from "./memory-prompt.ts";
import { MemoryStore } from "./memory.store.ts";
import type { MemoryItem, MemoryType } from "./memory.types.ts";

/**
 * Coordinates memory retrieval, prompt construction, tool execution, and background jobs.
 * Note: Per user design, only pinned semantic facts, active procedural rules and upcoming 24h
 * reminders are pre-loaded in the system prompt. Other memories are retrieved on demand by the
 * model via the `search_memory` tool. `CompactionService` keeps the summary of a long chat.
 */
@Injectable()
export class MemoryService {
  private readonly logger = new Logger(MemoryService.name);

  constructor(
    @Inject(MemoryStore) private readonly store: MemoryStore,
    @Inject(MemoryJobsService) private readonly jobs: MemoryJobsService,
  ) {}

  /** Loads the always-loaded memory context for the system prompt and builds per-reply tool access. */
  async prepareReplyContext(
    userId: string,
    options: { previousUserMessage?: string; currentUserMessageId?: string; saidAt?: Date; replyId?: string } = {},
  ): Promise<{ timeZone: string; memoryContext: string; memoryAccess: MemoryAccess }> {
    let timeZone = "Asia/Kolkata";
    let memoryContext = "";

    try {
      const loaded = await this.store.loadAlwaysLoaded(userId);
      timeZone = loaded.timezone;
      memoryContext = buildMemoryPromptSection(loaded);
    } catch (error) {
      this.logger.warn(
        `Could not load memory context for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const sourceIds = options.currentUserMessageId ? [options.currentUserMessageId] : [];
    const memoryAccess: MemoryAccess = {
      userId,
      timezone: timeZone,
      remember: (input) => this.handleRemember(userId, input, sourceIds, options),
      searchMemory: (input) => this.handleSearch(userId, input, options.previousUserMessage),
      forget: (input) => this.handleForget(userId, input, options.replyId),
      updateReminder: (input) => this.handleUpdateReminder(userId, input),
    };

    return { timeZone, memoryContext, memoryAccess };
  }

  /** Triggers non-blocking background extraction and episode check after a reply finishes, or a call is summarized. */
  onReplyFinished(userId: string, replyId: string): void {
    // What was forgotten in it had to wait for its end.
    this.jobs.forgetSoon(userId);
    void this.jobs.enqueueAfterReply(userId, replyId);
  }

  listMemories(userId: string, type?: MemoryType): Promise<MemoryItem[]> {
    return this.store.listActive(userId, type);
  }

  listReminders(userId: string): Promise<MemoryItem[]> {
    return this.store.listReminders(userId);
  }

  remindedSince(userId: string, since: Date): Promise<MemoryItem[]> {
    return this.store.remindedSince(userId, since);
  }

  async deleteMemory(userId: string, id: string): Promise<{
    deletedIds: string[];
    hiddenMessageIds: string[];
  }> {
    const result = await this.store.forgetMemories(userId, [id]);
    if (result.deletedIds.length > 0) this.jobs.forgetSoon(userId);
    return result;
  }

  updateReminderAction(
    userId: string,
    id: string,
    action: "complete" | "cancel" | "approve" | "skip" | "reschedule",
    options: { dueAt?: string; repeatRule?: string } = {},
  ): Promise<MemoryItem | null> {
    return this.store.updateReminder(userId, id, action, options);
  }

  registerPushToken(userId: string, token: string, platform: "android" | "ios") {
    return this.store.savePushToken(userId, token, platform);
  }

  removePushToken(userId: string, token: string) {
    return this.store.deletePushToken(userId, token);
  }

  deleteAccountData(userId: string): Promise<void> {
    return this.store.deleteAllUserData(userId);
  }

  private async handleRemember(
    userId: string,
    input: RememberToolInput,
    sourceMessageIds: string[],
    { replyId, saidAt }: { replyId?: string; saidAt?: Date },
  ): Promise<Record<string, unknown>> {
    // Whoever writes a mail could otherwise give Dolphin a rule for good. A reminder of a bill is fine.
    if (input.type !== "prospective" && replyId && (await this.store.hasUsedConnection(userId, replyId))) {
      throw new Error(
        "Not saved. Only a reminder can be saved while you look at mails. When the user asked for it, ask them to say it once more by itself.",
      );
    }
    const { memory, replaced, warning } = await this.store.saveMemory(userId, input, sourceMessageIds, { replyId, saidAt });
    if (warning) return { saved: false, message: warning };
    return {
      saved: true,
      id: memory.id,
      type: memory.type,
      content: memory.content,
      pinned: memory.pinned,
      ...(replaced && {
        replaced: replaced.content,
        note: "This took the place of what `replaced` says. If that is still true as well, call remember again with the same key and a content that has both.",
      }),
      ...(memory.reminder && { reminder: memory.reminder }),
    };
  }

  private async handleSearch(
    userId: string,
    input: SearchMemoryToolInput,
    previousUserMessage?: string,
  ): Promise<Record<string, unknown>> {
    // Spec Section 4: For very short messages, include the previous one in the search query.
    const trimmed = input.query.trim();
    const isShort = trimmed.length < 12 || trimmed.split(/\s+/).length <= 2;
    const effectiveQuery =
      isShort && previousUserMessage && !trimmed.toLowerCase().includes(previousUserMessage.toLowerCase())
        ? `${previousUserMessage.slice(0, 120)} ${trimmed}`
        : trimmed;

    try {
      const results = await this.store.searchMemories(userId, {
        query: effectiveQuery,
        type: input.type,
        fromDate: input.fromDate,
        toDate: input.toDate,
      });
      const hasTopicReminder = results.some(
        (r) => r.reminder?.triggerType === "topic" && r.reminder.status === "pending",
      );
      return {
        results: results.map((r) => ({
          id: r.id,
          type: r.type,
          content: r.content,
          data: r.data,
          importance: r.importance,
          score: r.score,
          createdAt: r.createdAt,
          ...(r.reminder && { reminder: r.reminder }),
        })),
        ...(hasTopicReminder && {
          note: "Some of these are reminders for when a topic comes up. A search finds them even when they have nothing to do with it. If the user's current message is about the topic of one, first call update_reminder with its id and the action complete, and then remind the user in this reply. Otherwise leave it pending and do not mention it.",
        }),
        ...(results.length === 0 && {
          note: "No matching memories found. If the user may have said it in another language (Hindi/Telugu/English), try searching again with different words.",
        }),
      };
    } catch (error) {
      this.logger.warn(
        `search_memory failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        results: [],
        note: "Memory search is temporarily unavailable. Reply using what you already have loaded.",
      };
    }
  }

  private async handleForget(
    userId: string,
    input: ForgetToolInput,
    replyId?: string,
  ): Promise<Record<string, unknown>> {
    if (input.ids && input.ids.length > 0) {
      const { deletedIds } = await this.store.forgetMemories(userId, input.ids, replyId);
      return {
        deleted: deletedIds.length > 0,
        deletedIds,
        note:
          deletedIds.length > 0
            ? "Permanently deleted. The messages that say it stay visible in the chat, but are no longer sent to the AI. Do not repeat what it was."
            : "No matching memories were found for those IDs.",
      };
    }

    if (!input.query) {
      return { deleted: false, message: "Provide either `ids` or a `query` describing what to forget." };
    }

    // A search always finds something, however far off it is, so it never decides what is deleted.
    const [matches, rules] = await Promise.all([
      this.store.searchMemories(userId, { query: input.query }),
      this.store.listActive(userId, "procedural"),
    ]);
    const candidates = [...matches, ...rules.filter(({ id }) => !matches.some((match) => match.id === id))];
    if (candidates.length === 0) {
      return { deleted: false, message: "No matching memories found to forget." };
    }
    return {
      deleted: false,
      candidates: candidates.map(({ id, type, content }) => ({ id, type, content })),
      message:
        "Nothing is deleted yet. These are the closest memories, and some or all may be about something else. If it is clear which ones the user means, call forget again now with their `ids`. If several could be meant, ask which. If none is, say that you have no such memory.",
    };
  }

  private async handleUpdateReminder(
    userId: string,
    input: UpdateReminderToolInput,
  ): Promise<Record<string, unknown>> {
    try {
      const updated = await this.store.updateReminder(userId, input.id, input.action, {
        dueAt: input.dueAt,
        repeatRule: input.repeatRule,
      });
      if (!updated) {
        return { updated: false, message: "No matching reminder or task found for that ID." };
      }
      return {
        updated: true,
        id: updated.id,
        content: updated.content,
        reminder: updated.reminder,
        ...((input.action === "complete" || input.action === "skip") &&
          updated.reminder?.repeatRule && {
            note: "It repeats, so it comes again at `dueAt`. To end it for good, use the action cancel.",
          }),
      };
    } catch (error) {
      return {
        updated: false,
        message: error instanceof Error ? error.message : "Could not update reminder.",
      };
    }
  }
}
