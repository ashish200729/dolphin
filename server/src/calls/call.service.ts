import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import { waitUntil } from "@prisma/compute";
import type { ModelMessage } from "ai";
import { z } from "zod";

import { advance, type ReplyProgress, runAgent, type SpeakingStyle } from "../agent-core/index.ts";
import { type MessageRow, progressOf } from "../chat/chat-message.ts";
import { ChatStore } from "../chat/chat.store.ts";
import { saveEnd } from "../chat/run-lease.ts";
import { JobService } from "../jobs/job.service.ts";
import { lastTextOf } from "../jobs/reports.ts";
import { MemoryService } from "../memory/memory.service.ts";
import type { MemoryItem } from "../memory/memory.types.ts";
import { EARLIER_MESSAGES, toCallContext, toChatNote } from "./call-context.ts";
import { type CallKey, CallStore, type Saved } from "./call.store.ts";
import { Conversation, type EndReason, type Phone } from "./conversation.ts";
import { isWordsOfUser, transcriptOf } from "./transcript.ts";
import { canSpeak, openEars, openMouth } from "./sarvam.ts";
import type { Voice } from "./voices.ts";

const TICK_MS = 3_000;
const LOOK_FOR_ABANDONED_EVERY_MS = 10_000;
/** A tunnel, or a lift. The line stays open for the user until then. */
const COMES_BACK_WITHIN_MS = 20_000;
const LONGEST_CALL_S = 60 * 60;
const LAST_WARNING_S = 60;
const LONGEST_NEWS = 2_500;
const DAY_MS = 24 * 60 * 60_000;
const CHAT_TRIES = 40;
const CHAT_AGAIN_MS = 500;
/** The user is waiting, so a model that does not answer counts as gone sooner than in the chat. */
const LIMITS = { attempts: 3, retryDelayMs: 300, modelSilenceMs: 8_000 };

/** Sarvam charges for each second of sound, so nobody may send more of it than time goes by. */
const HEARD_BYTES_PER_MS = 32;
const HEARD_AHEAD_MS = 10_000;

/** Listening, thinking and speaking cost about 2 rupees a minute. */
const minutesSchema = z.coerce.number().int().positive().catch(30);

export type CallEnd = EndReason | "hungUp" | "limit" | "elsewhere";
export type Refusal = "limit" | "over" | "unavailable";

/** The app of the user, once it is on the line. */
export interface Caller extends Phone {
  onEnd: (reason: CallEnd, seconds: number) => void;
  /** Dolphin has put something into the chat. */
  onChatChange: () => void;
}

interface LiveCall extends CallKey {
  readonly conversation: Conversation;
  readonly startedAt: Date;
  /** Longer work that is done after this, and reminders that come after it, have not been brought up yet. */
  readonly newsSince: Date;
  readonly mostSeconds: number;
  /** From before this server had it. */
  readonly secondsBefore: number;
  caller: Caller | null;
  lostAt: number | null;
  heardBytes: number;
  isBusy: boolean;
  isWarned: boolean;
  /** How many jobs this call has started, for `JobService.deskFor`. */
  jobs: number;
  /** Messages in the chat that came from this call or that it has brought up, and reminders that it has. */
  known: Set<string>;
  /** Since when the user can type in the chat while they talk. */
  readonly calledAt: Date;
  timer: NodeJS.Timeout | undefined;
  release: () => void;
}

/** Holds the calls that go on here, and writes them into the chat. */
@Injectable()
export class CallService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(CallService.name);
  /** One for each user. */
  private readonly calls = new Map<string, LiveCall>();
  private readonly summaries = new Set<Promise<void>>();
  /** Calls without a word are not in the chat, but they cost as much. */
  private readonly wordless = new Map<string, { at: number; seconds: number }[]>();
  private readonly shutdown = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(CallStore) private readonly store: CallStore,
    @Inject(ChatStore) private readonly chat: ChatStore,
    @Inject(JobService) private readonly jobs: JobService,
    @Inject(MemoryService) private readonly memory: MemoryService,
  ) {}

  onApplicationBootstrap(): void {
    void this.recover();
    this.timer = setInterval(() => void this.recover(), LOOK_FOR_ABANDONED_EVERY_MS);
    this.timer.unref();
  }

  async beforeApplicationShutdown(): Promise<void> {
    clearInterval(this.timer);
    this.shutdown.abort();
    await Promise.all(
      [...this.calls.values()].map(async (call) => {
        this.forget(call);
        await this.save(call).catch((error: unknown) => this.warn(call, error));
        await this.store.release(call);
      }),
    );
    await Promise.all(this.summaries);
  }

  /** Puts the app through to its call, which can be one that it lost. Null when it can talk. */
  async connect(userId: string, id: string, voice: Voice, caller: Caller): Promise<Refusal | null> {
    const current = this.calls.get(userId);
    if (current?.id === id) {
      // The old connection may not have noticed yet that it is gone.
      current.caller = caller;
      current.lostAt = null;
      current.conversation.setMuted(false);
      current.conversation.showAgain();
      return null;
    }
    if (current) await this.end(current, "elsewhere");
    if (!canSpeak()) {
      this.logger.error("Set SARVAM_API_KEY in server/.env to let users call.");
      return "unavailable";
    }

    const key = { userId, id, runId: randomUUID() };
    const [row, used] = await Promise.all([this.store.takeOver(key), this.secondsToday(userId)]);
    if (!row && (await this.store.exists(userId, id))) return "over";
    const secondsBefore = row?.callSeconds ?? 0;
    const daily = minutesSchema.parse(process.env.CALL_MINUTES_PER_DAY) * 60;
    const mostSeconds = Math.min(LONGEST_CALL_S, daily - (used - secondsBefore));
    if (mostSeconds <= secondsBefore) return "limit";
    // Another connection of the same user was faster.
    if (this.calls.has(userId)) return "unavailable";

    const call = this.open(key, caller, { row, voice, secondsBefore, mostSeconds });
    this.calls.set(userId, call);
    call.conversation.start();
    this.logger.log(`Call ${id} ${row ? "goes on" : "starts"}`);
    return null;
  }

  hear(userId: string, caller: Caller, sound: Buffer): void {
    const call = this.callOf(userId, caller);
    if (!call) return;
    const most = (Date.now() - call.startedAt.getTime() + HEARD_AHEAD_MS) * HEARD_BYTES_PER_MS;
    if (call.heardBytes + sound.length > most) return;
    call.heardBytes += sound.length;
    call.conversation.hear(sound);
  }

  setMuted(userId: string, caller: Caller, isMuted: boolean): void {
    this.callOf(userId, caller)?.conversation.setMuted(isMuted);
  }

  setVoice(userId: string, caller: Caller, voice: Voice): void {
    this.callOf(userId, caller)?.conversation.setVoice(voice);
  }

  cutIn(userId: string, caller: Caller): void {
    this.callOf(userId, caller)?.conversation.interrupt();
  }

  hangUp(userId: string, caller: Caller): void {
    const call = this.callOf(userId, caller);
    if (call) void this.end(call, "hungUp");
  }

  /** The connection is gone, but the user may be back in a moment. */
  lose(userId: string, caller: Caller): void {
    const call = this.callOf(userId, caller);
    if (!call) return;
    call.caller = null;
    call.lostAt = Date.now();
    // No sound comes any more, so what they were saying ends here.
    call.conversation.setMuted(true);
  }

  /** Only the newest connection of a call speaks for it. */
  private callOf(userId: string, caller: Caller): LiveCall | null {
    const call = this.calls.get(userId);
    return call?.caller === caller ? call : null;
  }

  private open(
    key: CallKey,
    caller: Caller,
    { row, voice, secondsBefore, mostSeconds }: { row: MessageRow | null; voice: Voice; secondsBefore: number; mostSeconds: number },
  ): LiveCall {
    let release = () => {};
    // The host sleeps when it sees no traffic, and it does not see that someone is thinking.
    waitUntil(new Promise<void>((resolve) => (release = resolve)));
    const phone: Phone = {
      show: (state) => call.caller?.show(state),
      play: (sound) => call.caller?.play(sound),
      hold: () => call.caller?.hold(),
      goOn: () => call.caller?.goOn(),
      drop: () => call.caller?.drop(),
      caption: (who, text) => call.caller?.caption(who, text),
    };
    const conversation = new Conversation(
      {
        phone,
        openEars,
        openMouth,
        think: (said, style, signal) => this.think(call, said, style, signal),
        isBusy: () => call.isBusy,
        onChange: () => void this.save(call).catch((error: unknown) => this.warn(call, error)),
        onOver: (reason) => void this.end(call, reason),
        warn: (problem) => this.warn(call, problem),
      },
      voice,
      row ? progressOf(row).steps : [],
    );
    const call: LiveCall = {
      ...key,
      conversation,
      caller,
      secondsBefore,
      mostSeconds,
      startedAt: new Date(),
      // Nobody was there to bring it up while the call had no server.
      newsSince: new Date(Date.now() - (row ? COMES_BACK_WITHIN_MS + TICK_MS : 0)),
      lostAt: null,
      heardBytes: 0,
      // There may be something from before the call. The first look tells.
      isBusy: true,
      isWarned: false,
      jobs: row ? countJobs(conversation.said) : 0,
      known: new Set(),
      calledAt: row?.createdAt ?? new Date(),
      timer: setInterval(() => void this.tick(call), TICK_MS),
      release,
    };
    return call;
  }

  private async *think(call: LiveCall, said: ModelMessage[], style: SpeakingStyle, signal: AbortSignal) {
    const { userId } = call;
    // All of it anew each time, because something may have been saved or forgotten since. A call goes on without it.
    const [before, typed, memory] = await Promise.all([
      this.store.chatBefore(userId, call.calledAt, EARLIER_MESSAGES).catch(() => ({ summary: null, rows: [] })),
      this.store.chatSince(userId, call.id, call.calledAt).catch(() => []),
      // It leaves out when it was said, which is now.
      this.memory.prepareReplyContext(userId, {
        currentUserMessageId: call.id,
        replyId: call.id,
        previousUserMessage: said.filter(isWordsOfUser).map(({ content }) => String(content)).at(-2),
      }),
    ]);
    const note = toChatNote(typed, call.known);
    const context = toCallContext(before.summary, before.rows.filter(({ id }) => id !== call.id));
    const history = [...context, ...(note ? [note] : []), ...said];
    let jobsBeforeStep = call.jobs;
    const events = runAgent({
      role: "caller",
      history,
      style,
      userId,
      ...memory,
      signal,
      limits: LIMITS,
      desk: () => {
        const desk = this.jobs.deskFor(call, call.jobs);
        return {
          ...desk,
          start: async (jobs) => {
            // Longer work belongs to a message of the chat, and a call is one only once it is saved.
            await this.putInChat(call);
            await desk.start(jobs);
            // Counted at once: when the user cuts in now, what they ask for next is something new.
            call.jobs += jobs.length;
            call.isBusy = true;
          },
        };
      },
      line: {
        sendToChat: (text) => this.sendToChat(call, text),
        endCall: () => call.conversation.hangUp(),
      },
    });
    for await (const event of events) {
      // A step that is tried again finds what it has started already.
      if (event.type === "retrying") call.jobs = jobsBeforeStep;
      if (event.type === "step") jobsBeforeStep = call.jobs;
      yield event;
    }
  }

  private async sendToChat(call: LiveCall, text: string): Promise<void> {
    // The same message has the same id, so a step that is tried again does not send it twice.
    const id = uuidOf(`${call.id} ${text}`);
    for (let attempt = 1; attempt <= CHAT_TRIES; attempt += 1) {
      if (await this.store.addMessage(call.userId, id, text)) {
        call.known.add(id);
        call.caller?.onChatChange();
        return;
      }
      await delay(CHAT_AGAIN_MS);
    }
    throw new Error("The chat is busy, so nothing was sent. Tell the user, and try again when they ask.");
  }

  private async putInChat(call: LiveCall): Promise<void> {
    for (let attempt = 1; attempt <= CHAT_TRIES; attempt += 1) {
      if ((await this.save(call)) !== "waiting") return;
      await delay(CHAT_AGAIN_MS);
    }
    throw new Error("The chat is busy, so nothing was started. Tell the user, and try again when they ask.");
  }

  private async secondsToday(userId: string): Promise<number> {
    const wordless = (this.wordless.get(userId) ?? []).filter(({ at }) => at > Date.now() - DAY_MS);
    this.wordless.set(userId, wordless);
    if (wordless.length === 0) this.wordless.delete(userId);
    return wordless.reduce((sum, { seconds }) => sum + seconds, await this.store.secondsToday(userId));
  }

  private secondsOf(call: LiveCall): number {
    const until = call.lostAt ?? Date.now();
    return call.secondsBefore + Math.max(0, until - call.startedAt.getTime()) / 1000;
  }

  /** Everything that has to be looked at now and then while a call goes on. */
  private async tick(call: LiveCall): Promise<void> {
    if (this.calls.get(call.userId) !== call) return;
    if (call.lostAt !== null && Date.now() - call.lostAt > COMES_BACK_WITHIN_MS) {
      return this.end(call, "hungUp");
    }
    const left = call.mostSeconds - this.secondsOf(call);
    if (left <= 0) return this.end(call, "limit");
    if (left <= LAST_WARNING_S && !call.isWarned) {
      call.isWarned = true;
      call.conversation.tell({ line: "almostOver" });
    }
    try {
      if ((await this.save(call)) === "lost") {
        this.logger.warn(`Call ${call.id} goes on elsewhere`);
        this.forget(call);
        call.caller?.onEnd("elsewhere", this.secondsOf(call));
        return;
      }
      await this.bringNews(call);
      await this.bringReminders(call);
    } catch (error) {
      this.warn(call, error);
    }
  }

  /** Tells the user on the line that their longer work is done. */
  private async bringNews(call: LiveCall): Promise<void> {
    if (!call.isBusy) return;
    // In this order: one that is delivered in between is then found the next time.
    const open = await this.jobs.list(call.userId);
    for (const job of await this.jobs.deliveredSince(call.userId, call.newsSince)) {
      if (call.known.has(job.id)) continue;
      call.known.add(job.id);
      const about = `[What you were working on, "${job.title}", is done,`;
      const row = await this.chat.find(call.userId, job.id);
      const isKnown = call.conversation.said.some(({ content }) => typeof content === "string" && content.startsWith(about));
      if (!row || isKnown) continue;
      call.caller?.onChatChange();
      const result = lastTextOf(progressOf(row)).slice(0, LONGEST_NEWS) || "It could not be finished.";
      call.conversation.tell({
        event: `${about} and the whole result is in the user's chat now. This is it:\n${result}\n\nBring it up in one or two sentences: the one thing that matters most to them, and that the rest is in the chat.]`,
      });
    }
    call.isBusy = open.length > 0;
  }

  /** Says a reminder aloud that has just come into the chat, because the user is on the line and may not see it. */
  private async bringReminders(call: LiveCall): Promise<void> {
    for (const item of await this.memory.remindedSince(call.userId, call.newsSince)) {
      const time = `${item.id} ${item.reminder?.lastRunAt}`;
      if (call.known.has(time)) continue;
      call.known.add(time);
      call.caller?.onChatChange();
      call.conversation.tell({ event: describeReminder(item) });
    }
  }

  /** A call in which the user said nothing leaves no trace. */
  private async save(call: LiveCall): Promise<Saved> {
    if (!hasWords(call)) return "saved";
    return this.store.save(call, { said: call.conversation.said, seconds: this.secondsOf(call) });
  }

  private forget(call: LiveCall): void {
    if (this.calls.get(call.userId) === call) this.calls.delete(call.userId);
    clearInterval(call.timer);
    call.conversation.close();
    call.release();
  }

  private async end(call: LiveCall, reason: CallEnd): Promise<void> {
    if (this.calls.get(call.userId) !== call) return;
    const seconds = this.secondsOf(call);
    this.forget(call);
    this.logger.log(`Call ${call.id} ends after ${Math.round(seconds)} s: ${reason}`);
    let row: MessageRow | null = null;
    await saveEnd(
      async () => {
        await this.putInChat(call);
        row = await this.store.hangUp(call);
        if (!hasWords(call)) this.wordless.set(call.userId, [...(this.wordless.get(call.userId) ?? []), { at: Date.now(), seconds }]);
      },
      () => this.shutdown.signal.aborted,
      (error) => this.warn(call, error),
    );
    call.caller?.onEnd(reason, seconds);
    if (row) this.summarize(row);
  }

  private summarize(row: MessageRow): void {
    const work = this.writeSummary(row)
      .catch((error: unknown) => this.logger.warn(`Could not summarize call ${row.id}: ${String(error)}`))
      .finally(() => this.summaries.delete(work));
    this.summaries.add(work);
    waitUntil(work);
  }

  private async writeSummary(row: MessageRow): Promise<void> {
    let progress: ReplyProgress = { steps: [], text: "" };
    const events = runAgent({
      role: "callSummarizer",
      history: [{ role: "user", content: `The call:\n${transcriptOf(progressOf(row).steps)}` }],
      userId: row.userId,
      signal: this.shutdown.signal,
    });
    for await (const event of events) {
      progress = advance(progress, event);
      // In both cases it is tried again once the lease is over.
      if (event.type === "cancelled") return;
      if (event.type === "failed") throw new Error(event.failure.message);
    }
    const isSaved = await this.store.saveSummary(row.id, lastTextOf(progress).trim());
    if (isSaved) this.memory.onReplyFinished(row.userId, row.id);
  }

  private async recover(): Promise<void> {
    try {
      for (const row of await this.store.claimAbandoned()) {
        this.logger.warn(`Call ${row.id} was left behind, and ends now`);
        this.summarize(row);
      }
    } catch (error) {
      this.logger.warn(`Could not look for calls that were left behind: ${String(error)}`);
    }
  }

  private warn(call: LiveCall, problem: unknown): void {
    this.logger.warn(`Call ${call.id}: ${String(problem)}`);
  }
}

function hasWords({ conversation }: LiveCall): boolean {
  return transcriptOf(conversation.said).includes("User: ");
}

function describeReminder({ id, content, reminder }: MemoryItem): string {
  if (reminder?.kind === "task" && reminder.status !== "waiting_approval") {
    return `[It was time for something that they wanted done: "${content}". What there is to say about it is in their chat now. Tell them so in one short sentence, and nothing else.]`;
  }
  return reminder?.status === "waiting_approval"
    ? `[Something that they planned is due now, and needs their yes first: "${content}". Its id is ${id}. Ask them for it in one short sentence, and use update_reminder to approve or cancel it when they have answered.]`
    : `[Something that they wanted to be reminded of is due now: "${content}". It is in their chat too. Tell them in one short sentence, and nothing else.]`;
}

function countJobs(messages: ModelMessage[]): number {
  return messages.reduce((count, { role, content }) => {
    if (role !== "assistant" || typeof content === "string") return count;
    return (
      count +
      content.reduce((sum, part) => {
        if (part.type !== "tool-call" || part.toolName !== "startWork") return sum;
        const { jobs } = part.input as { jobs?: unknown[] };
        return sum + (jobs?.length ?? 0);
      }, 0)
    );
  }, 0);
}

function uuidOf(text: string): string {
  const hex = createHash("sha256").update(text).digest("hex");
  return hex.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
}
