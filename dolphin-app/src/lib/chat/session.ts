import type { ChatApi } from '@/lib/chat/api';
import {
  applyChange,
  type Change,
  confirmChange,
  latestReplyOf,
  mergePage,
  updateReply,
} from '@/lib/chat/changes';
import { isFinal, SIGNED_OUT, toChatError } from '@/lib/chat/errors';
import { followReply, wait } from '@/lib/chat/follow';
import type {
  AssistantMessage,
  Attachment,
  ChatMessage,
  ChatPage,
  UserMessage,
  Work,
} from '@/lib/chat/types';
import type { Message } from '@/lib/message';

export interface ChatState {
  /** The chat has loaded once. */
  isReady: boolean;
  loadError: Message | null;
  messages: ChatMessage[];
  /** Where the next older page starts, or null when the start of the chat is loaded. */
  nextBefore: number | null;
  older: 'idle' | 'loading' | 'failed';
  /** Longer work that goes on while the user chats, oldest first. */
  work: Work[];
  /** The reply is still being written, but we cannot hear the server. */
  isConnectionLost: boolean;
  /** Something the user asked for did not work. */
  notice: Message | null;
}

interface Following {
  replyId: string;
  /** Shows the text that came in since the last update, then stops listening. */
  stop: () => void;
}

const CHECK_CONNECTION = 'Check your connection, then try again.';
const LOAD_FAILED: Message = {
  title: 'Your chat could not be loaded',
  advice: CHECK_CONNECTION,
};
const CHANGE_FAILED: Record<'pause' | 'resume' | 'replace', string> = {
  pause: 'The reply could not be paused',
  resume: 'The reply could not go on',
  replace: 'Dolphin could not try again',
};
const STOP_FAILED: Message = {
  title: 'Dolphin could not be stopped',
  advice: CHECK_CONNECTION,
};
const TRIES = 4;
const FIRST_WAIT_MS = 500;
const OPEN_AGAIN_MS = 5_000;
/** The answer to longer work can come at any moment, but nobody waits for it by the second. */
const ASK_FOR_WORK_EVERY_MS = 3_000;
/** A reminder comes without anything to announce it, and may be a little late anyway. */
const ASK_FOR_NEWS_EVERY_MS = 15_000;
/** A call can go on for long, and only its length is to be seen here. */
const ASK_FOR_CALL_EVERY_MS = 10_000;
/** Text goes to the screen in small groups, because each one is work. There it flows out evenly. */
const SHOW_TEXT_EVERY_MS = 100;

/**
 * The user's one chat, as the app sees it: what the server last told us, with the changes it has not
 * confirmed on top. A change that fails is taken away again, and what the server said shows through.
 */
export class ChatSession {
  private state: ChatState = {
    isReady: false,
    loadError: null,
    messages: [],
    nextBefore: null,
    older: 'idle',
    work: [],
    isConnectionLost: false,
    notice: null,
  };
  private confirmed: ChatMessage[] = [];
  private changes: Change[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly api: ChatApi;
  private readonly createId: () => string;
  private following: Following | null = null;
  private workWatch: AbortController | null = null;
  /** What goes on once the message that came by itself is on the screen. */
  private nextWork: Work[] | null = null;
  /** Requests go out one at a time, in the order the user made them. */
  private queue: Promise<void> = Promise.resolve();
  private isOpeningLater = false;
  private life = new AbortController();

  constructor(api: ChatApi, createId: () => string) {
    this.api = api;
    this.createId = createId;
  }

  getState = (): ChatState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Loads the chat, or catches up with it. Call it again whenever the app comes back. */
  open = (): void => {
    if (this.life.signal.aborted) this.life = new AbortController();
    if (!this.state.isReady) this.set({ loadError: null });

    this.enqueue(async (signal) => {
      try {
        const page = await tryAgain(() => this.api.loadPage(), signal);
        // The page and the stream were read at different moments, so the stream starts over.
        this.unfollow();
        this.showPage(page);
      } catch (error) {
        const { kind } = toChatError(error);
        if (!this.state.isReady) this.set({ loadError: describe(error, LOAD_FAILED) });
        else if (kind !== 'signed-out') this.openLater();
      }
      this.followLatest();
    });
  };

  /** Stops listening. The server goes on with the reply. */
  close = (): void => {
    this.life.abort();
    this.workWatch?.abort();
    this.unfollow();
  };

  loadOlder = async (): Promise<void> => {
    const { nextBefore, older } = this.state;
    if (nextBefore === null || older === 'loading') return;
    const { signal } = this.life;
    this.set({ older: 'loading' });
    try {
      const page = await tryAgain(() => this.api.loadPage(nextBefore), signal);
      // The chat may have been loaded afresh in between, and then starts somewhere else.
      if (this.state.nextBefore !== nextBefore) return this.set({ older: 'idle' });
      this.confirmed = [...page.messages, ...this.confirmed];
      this.set({ older: 'idle', nextBefore: page.nextBefore });
    } catch {
      this.set({ older: signal.aborted ? 'idle' : 'failed' });
    }
  };

  /** The files have to be on the server by now. */
  send = (text: string, attachments: Attachment[] = []): void => {
    const [id, replyId] = [this.createId(), this.createId()];
    const createdAt = new Date().toISOString();
    this.deliver(
      {
        id,
        role: 'user',
        text,
        createdAt,
        delivery: 'sending',
        ...(attachments.length > 0 && { attachments }),
      },
      emptyReply(replyId, createdAt),
    );
  };

  /** Sends a message that did not reach the server. It keeps its id, so it cannot arrive twice. */
  sendAgain = (id: string): void => {
    const unsent = this.changes.find((change) => change.type === 'unsent' && change.message.id === id);
    if (unsent?.type !== 'unsent') return;
    this.changes = this.changes.filter((change) => change !== unsent);
    this.deliver({ ...unsent.message, delivery: 'sending' }, unsent.reply);
  };

  pause = (): void => {
    const replyId = latestReplyOf(this.state.messages)?.id;
    if (replyId) {
      this.change({ type: 'pause', replyId }, async () => [await this.api.act(replyId, 'pause')]);
    }
  };

  resume = (): void => {
    const replyId = latestReplyOf(this.state.messages)?.id;
    if (replyId) {
      this.change({ type: 'resume', replyId }, async () => [await this.api.act(replyId, 'resume')]);
    }
  };

  /** Goes on with a failed reply, and writes another in place of one that is done. */
  retry = (): void => {
    const latest = latestReplyOf(this.state.messages);
    if (!latest) return;
    if (latest.status === 'failed') return this.resume();

    const reply = emptyReply(this.createId(), new Date().toISOString());
    this.change({ type: 'replace', replyId: latest.id, reply }, async () => [
      await this.api.replace(latest.id, reply.id),
    ]);
  };

  stopWork = async (): Promise<void> => {
    this.workWatch?.abort();
    this.set({ work: [], notice: null });
    try {
      await tryAgain(() => this.api.stopWork(), this.life.signal);
    } catch (error) {
      this.set({ notice: describe(error, STOP_FAILED) });
    }
    void this.watchWork();
  };

  private deliver(message: UserMessage, reply: AssistantMessage): void {
    const { id, text, attachments = [] } = message;
    const attachmentIds = attachments.map((file) => file.id);
    this.change({ type: 'send', message, reply }, () =>
      this.api.send({ id, replyId: reply.id, text, attachmentIds }),
    );
  }

  /** Shows a change at once, asks the server for it, and settles it by the answer. */
  private change(change: Exclude<Change, { type: 'unsent' }>, request: () => Promise<ChatMessage[]>) {
    this.unfollow();
    this.changes = [...this.changes, change];
    this.set({ notice: null });

    this.enqueue(async (signal) => {
      // What this is about may have gone, when the change before it failed.
      if (change.type !== 'send' && !this.confirmed.some(({ id }) => id === change.replyId)) {
        return this.settle(change);
      }
      try {
        const answer = await tryAgain(request, signal);
        this.confirmed = confirmChange(this.confirmed, change, answer);
        this.settle(change);
      } catch (error) {
        const isSignedOut = toChatError(error).kind === 'signed-out';
        if (change.type === 'send') {
          const message: UserMessage = { ...change.message, delivery: 'failed' };
          this.settle(change, { type: 'unsent', message, reply: change.reply });
          if (isSignedOut) this.set({ notice: SIGNED_OUT });
        } else {
          this.settle(change);
          this.set({ notice: describe(error, {
              title: CHANGE_FAILED[change.type],
              advice: CHECK_CONNECTION,
            }) });
        }
        // The server may have done it all the same, and only its answer got lost.
        if (!isSignedOut && !signal.aborted) this.open();
      }
      this.followLatest();
    });
  }

  private settle(change: Change, ...replacement: Change[]): void {
    this.changes = this.changes.flatMap((other) => (other === change ? replacement : [other]));
    this.set({});
  }

  private showPage(page: ChatPage): void {
    const { messages, nextBefore } = mergePage(
      { messages: this.confirmed, nextBefore: this.state.nextBefore },
      page,
    );
    const known = new Set(messages.map(({ id }) => id));
    this.confirmed = messages;
    this.changes = this.changes.filter(
      (change) => change.type !== 'unsent' || !known.has(change.message.id),
    );
    const work = this.nextWork ?? this.state.work;
    this.nextWork = null;
    this.set({ isReady: true, loadError: null, nextBefore, work });
  }

  /** What we show may be out of date until the server answers, so we ask until it does. */
  private openLater(): void {
    if (this.isOpeningLater) return;
    this.isOpeningLater = true;
    const { signal } = this.life;
    void wait(OPEN_AGAIN_MS, signal).then(() => {
      this.isOpeningLater = false;
      if (!signal.aborted) this.open();
    });
  }

  /** Asks what goes on besides the chat, and whether a message came by itself, for as long as the chat is open. */
  private async watchWork(): Promise<void> {
    this.workWatch?.abort();
    if (this.life.signal.aborted) return;
    const watch = new AbortController();
    this.workWatch = watch;

    while (!watch.signal.aborted) {
      try {
        const { work, latestId } = await this.api.loadWork(watch.signal);
        if (watch.signal.aborted) return;
        const isHere = (id: string) => this.state.messages.some((message) => message.id === id);
        // An answer has the id of its work, and may have come just before a message of the user.
        const isOver = ({ id }: Work) => !work.some((other) => other.id === id) && !isHere(id);
        if ((latestId !== null && !isHere(latestId)) || this.state.work.some(isOver)) {
          this.nextWork = work;
          // Asks again once the message is there.
          return this.open();
        }
        // Everything on the screen is drawn again for each change, and mostly there is none.
        const isSame =
          work.length === this.state.work.length &&
          work.every(({ id }, index) => id === this.state.work[index].id);
        if (!isSame) this.set({ work });
        if (this.state.messages.some((message) => message.role === 'user' && message.call?.isLive)) {
          await wait(ASK_FOR_CALL_EVERY_MS, watch.signal);
          // Shows it as it is by then, and asks again.
          if (!watch.signal.aborted) this.open();
          return;
        }
      } catch (error) {
        if (isFinal(toChatError(error))) return;
      }
      const isWaiting = this.state.work.length > 0;
      await wait(isWaiting ? ASK_FOR_WORK_EVERY_MS : ASK_FOR_NEWS_EVERY_MS, watch.signal);
    }
  }

  private followLatest(): void {
    const reply = latestReplyOf(this.confirmed);
    // While a change waits for its answer, the stream may still tell of the time before it.
    const isWaiting = this.changes.some(({ type }) => type !== 'unsent');
    if (isWaiting || this.life.signal.aborted) return;
    if (reply?.status !== 'working') return void this.watchWork();
    if (this.following?.replyId !== reply.id) void this.follow(reply.id);
  }

  private async follow(replyId: string): Promise<void> {
    this.unfollow();
    const controller = new AbortController();
    let text = '';
    let timer: ReturnType<typeof setTimeout> | undefined;

    const show = (update: (reply: AssistantMessage) => AssistantMessage) => {
      clearTimeout(timer);
      timer = undefined;
      text = '';
      this.confirmed = updateReply(this.confirmed, replyId, update);
      this.set({});
    };
    const showText = () => {
      const added = text;
      if (added) show((reply) => ({ ...reply, text: reply.text + added }));
    };
    const following: Following = {
      replyId,
      stop: () => {
        showText();
        controller.abort();
      },
    };
    this.following = following;

    try {
      for await (const event of followReply(this.api, replyId, controller.signal)) {
        if (controller.signal.aborted) return;
        const isConnectionLost = event.type === 'connection-lost';
        if (isConnectionLost !== this.state.isConnectionLost) this.set({ isConnectionLost });
        if (event.type === 'reply') {
          show(() => event.reply);
        } else if (event.type === 'text') {
          text += event.text;
          timer ??= setTimeout(showText, SHOW_TEXT_EVERY_MS);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (toChatError(error).kind === 'signed-out') this.set({ notice: SIGNED_OUT });
      // The server does not know this reply, so what we show is out of date.
      else this.openLater();
    }
    if (this.following === following) this.unfollow();
    // The reply may have started something.
    void this.watchWork();
  }

  private unfollow(): void {
    this.following?.stop();
    this.following = null;
    if (this.state.isConnectionLost) this.set({ isConnectionLost: false });
  }

  private enqueue(work: (signal: AbortSignal) => Promise<void>): void {
    // One mistake must not keep every later request from going out.
    this.queue = this.queue.then(() => work(this.life.signal)).catch(console.error);
  }

  private set(change: Partial<Omit<ChatState, 'messages'>>): void {
    const messages = this.changes.reduce(applyChange, this.confirmed);
    this.state = { ...this.state, ...change, messages };
    for (const listener of this.listeners) listener();
  }
}

function emptyReply(id: string, createdAt: string): AssistantMessage {
  return {
    id,
    role: 'assistant',
    status: 'working',
    steps: [],
    text: '',
    failure: null,
    isRetrying: false,
    createdAt,
  };
}

function describe(error: unknown, message: Message): Message {
  return toChatError(error).kind === 'signed-out' ? SIGNED_OUT : message;
}

/** Every request is safe to repeat, so a poor connection is given a few chances. */
async function tryAgain<T>(request: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      const chatError = toChatError(error);
      if (chatError.kind !== 'unreachable' || attempt >= TRIES || signal.aborted) throw chatError;
      await wait(FIRST_WAIT_MS * 2 ** (attempt - 1), signal);
    }
  }
}
