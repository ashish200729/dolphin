import type { ReplyFailure } from '@/lib/chat/types';
import type { Message } from '@/lib/message';

/**
 * - `unreachable`: no answer from the server, or it is having trouble. Worth trying again.
 * - `held-back`: a stream opened but delivered nothing. Some hosts and networks keep it until it ends.
 * - `signed-out`: the server no longer accepts our session.
 * - `rejected`: the server understood and said no, such as when the chat has moved on.
 */
export type ChatErrorKind = 'unreachable' | 'held-back' | 'signed-out' | 'rejected';

export class ChatError extends Error {
  readonly kind: ChatErrorKind;
  /** What the server answered, if it did. */
  readonly status: number | null;

  constructor(kind: ChatErrorKind, message: string = kind, status: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** Asking again will not change it. */
export function isFinal({ kind }: ChatError): boolean {
  return kind === 'signed-out' || kind === 'rejected';
}

export function toChatError(error: unknown): ChatError {
  return error instanceof ChatError ? error : new ChatError('unreachable', String(error));
}

export const SIGNED_OUT: Message = {
  title: 'You were signed out',
  advice: 'Sign out from the account menu, then sign in again.',
};

export const REPLY_FAILURES: Record<ReplyFailure, Message> = {
  busy: {
    title: 'Dolphin is very busy',
    advice: 'Your message is saved. Wait a minute, then try again.',
  },
  unavailable: {
    title: 'Dolphin could not finish',
    advice: 'It tried several times. Your message is saved, so try again in a moment.',
  },
  empty: {
    title: 'Dolphin had no answer',
    advice: 'Try again, or ask in other words.',
  },
  refused: {
    title: 'Dolphin cannot answer this',
    advice: 'Try asking in other words.',
  },
  interrupted: {
    title: 'The reply was interrupted',
    advice: 'Everything so far is saved. Try again to go on.',
  },
  internal: {
    title: 'Something went wrong on our side',
    advice: 'Your message is saved. Try again later.',
  },
};
