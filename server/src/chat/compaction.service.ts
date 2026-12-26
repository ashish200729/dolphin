import { type BeforeApplicationShutdown, Inject, Injectable, Logger } from "@nestjs/common";

import { advance, type ReplyProgress, runAgent } from "../agent-core/index.ts";
import { lastTextOf } from "../jobs/reports.ts";
import type { ChatSummary, MessageRow } from "./chat-message.ts";
import { ChatStore } from "./chat.store.ts";
import { toFold, toSummarizerInput, trimSummary } from "./summary.ts";

/** How much of the chat to try, one after the other. A shorter part may leave out what the model refuses. */
const PARTS = [1, 1 / 2, 1 / 4];
/** A reply can wait for this, so a chat that cannot be summarized must not be tried for each of them. */
const AGAIN_AFTER_MS = 5 * 60_000;

/**
 * Makes room when a chat has filled what the model can read: everything but the last few messages becomes
 * a short summary. The app never hears of it, and the messages themselves stay.
 *
 * It needs no lease. When it is cut off or fails, nothing is saved, and a later reply starts it again.
 */
@Injectable()
export class CompactionService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(CompactionService.name);
  private readonly running = new Map<string, Promise<void>>();
  private readonly failedAt = new Map<string, number>();
  private readonly shutdown = new AbortController();

  constructor(@Inject(ChatStore) private readonly store: ChatStore) {}

  async beforeApplicationShutdown(): Promise<void> {
    this.shutdown.abort();
    await Promise.all(this.running.values());
  }

  /** Goes on until only the last few messages are left. Never fails. */
  compact(userId: string): Promise<void> {
    const running =
      this.running.get(userId) ??
      this.work(userId)
        .catch((error: unknown) => this.logger.warn(`Could not summarize a chat: ${String(error)}`))
        .finally(() => this.running.delete(userId));
    this.running.set(userId, running);
    return running;
  }

  private async work(userId: string): Promise<void> {
    if (Date.now() - (this.failedAt.get(userId) ?? 0) < AGAIN_AFTER_MS) return;
    this.failedAt.delete(userId);
    let tries = 0;
    while (!this.shutdown.signal.aborted) {
      const { summary, rows } = await this.store.unsummarized(userId);
      const old = toFold(rows, PARTS[tries]);
      const last = old.at(-1);
      if (!last) return;

      const startedAt = Date.now();
      const text = await this.summarize(userId, summary, old);
      if (!text) {
        tries += 1;
        if (tries < PARTS.length) continue;
        this.failedAt.set(userId, Date.now());
        return;
      }
      tries = 0;
      const isSaved = await this.store.saveSummary(
        userId,
        summary,
        { text, upTo: last.position },
        old,
      );
      // Another server was faster and goes on with it, or the user has had something in it forgotten.
      if (!isSaved) return;
      this.logger.log(
        `Summarized ${old.length} messages in ${Date.now() - startedAt} ms, now ${text.length} characters`,
      );
    }
  }

  private async summarize(
    userId: string,
    summary: ChatSummary | null,
    old: MessageRow[],
  ): Promise<string | null> {
    let progress: ReplyProgress = { steps: [], text: "" };
    const events = runAgent({
      role: "summarizer",
      history: toSummarizerInput(summary, old),
      userId,
      signal: this.shutdown.signal,
    });
    for await (const event of events) {
      progress = advance(progress, event);
      if (event.type === "finished") return trimSummary(lastTextOf(progress).trim());
      if (event.type === "failed") {
        this.logger.warn(`Could not summarize a chat: ${event.failure.message}`);
      }
    }
    return null;
  }
}
