import { fetch } from 'expo/fetch';

import { apiBaseUrl } from '@/lib/api';
import { ChatError, toChatError } from '@/lib/chat/errors';
import type {
  AssistantMessage,
  ChatMessage,
  ChatPage,
  ReplyEvent,
  WorkNews,
} from '@/lib/chat/types';
import { requireSupabaseClient } from '@/lib/supabase';

export interface ChatApi {
  loadPage: (before?: number) => Promise<ChatPage>;
  send: (message: {
    id: string;
    replyId: string;
    text: string;
    attachmentIds: string[];
  }) => Promise<ChatMessage[]>;
  act: (replyId: string, action: 'pause' | 'resume') => Promise<AssistantMessage>;
  replace: (replyId: string, newId: string) => Promise<AssistantMessage>;
  read: (replyId: string, signal: AbortSignal) => Promise<AssistantMessage>;
  loadWork: (signal: AbortSignal) => Promise<WorkNews>;
  stopWork: () => Promise<WorkNews>;
  /** Ends when the connection does. Throws when nothing arrives for a while. */
  stream: (replyId: string, signal: AbortSignal) => AsyncIterable<ReplyEvent>;
}

const PAGE_SIZE = 50;
const REQUEST_MS = 20_000;
/** The server answers a stream at once, so a longer wait means something is holding it back. */
const FIRST_EVENT_MS = 2_500;
/** The server sends something at least every 15 seconds. */
const SILENCE_MS = 40_000;

/** Speaks for one user only. A request that waited until someone else signed in is refused. */
export function createChatApi(userId: string): ChatApi {
  const request = <T>(path: string, options?: RequestOptions) => send<T>(userId, path, options);
  const requestReply = async (path: string, options?: RequestOptions) =>
    (await request<{ reply: AssistantMessage }>(`/replies/${path}`, options)).reply;

  return {
    loadPage: (before) =>
      request(`/messages?limit=${PAGE_SIZE}${before === undefined ? '' : `&before=${before}`}`),
    send: async (message) =>
      (await request<{ messages: ChatMessage[] }>('/messages', { body: message })).messages,
    act: (replyId, action) => requestReply(`${replyId}/${action}`, { body: {} }),
    replace: (replyId, newId) => requestReply(`${replyId}/replace`, { body: { id: newId } }),
    read: (replyId, signal) => requestReply(replyId, { signal }),
    loadWork: (signal) => request('/work', { signal }),
    stopWork: () => request('/work/stop', { body: {} }),

    async *stream(replyId, signal) {
      const watch = watchSilence(signal, FIRST_EVENT_MS);
      let hasHeard = false;
      try {
        const response = await authorizedFetch(userId, `/replies/${replyId}/events`, {
          signal: watch.signal,
        });
        if (!response.body) throw new ChatError('unreachable', 'The stream has no body');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          hasHeard = true;
          watch.extend(SILENCE_MS);

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line) yield JSON.parse(line) as ReplyEvent;
          }
        }
      } catch (error) {
        throw watch.hasExpired() && !hasHeard ? new ChatError('held-back') : toChatError(error);
      } finally {
        watch.end();
      }
    },
  };
}

interface RequestOptions {
  body?: object;
  signal?: AbortSignal;
}

async function send<T>(
  userId: string,
  path: string,
  { body, signal }: RequestOptions = {},
): Promise<T> {
  const watch = watchSilence(signal, REQUEST_MS);
  try {
    const response = await authorizedFetch(userId, path, {
      signal: watch.signal,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    return (await response.json()) as T;
  } catch (error) {
    throw toChatError(error);
  } finally {
    watch.end();
  }
}

export async function authorizedFetch(
  userId: string,
  path: string,
  init: { method?: string; body?: string | Blob; type?: string; signal: AbortSignal },
) {
  const { type = 'application/json', ...options } = init;
  const { auth } = requireSupabaseClient();
  const fetchAs = (accessToken: string) =>
    fetch(`${apiBaseUrl}/chat${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': type },
    });

  const { data } = await auth.getSession();
  if (data.session?.user.id !== userId) throw new ChatError('signed-out');
  let response = await fetchAs(data.session.access_token);

  if (response.status === 401) {
    const refreshed = await auth.refreshSession();
    if (!refreshed.data.session) {
      throw new ChatError(refreshed.error?.status ? 'signed-out' : 'unreachable');
    }
    if (refreshed.data.session.user.id !== userId) throw new ChatError('signed-out');
    response = await fetchAs(refreshed.data.session.access_token);
    if (response.status === 401) throw new ChatError('signed-out');
  }
  if (response.ok) return response;

  const isRefusal = response.status < 500 && response.status !== 408 && response.status !== 429;
  throw new ChatError(
    isRefusal ? 'rejected' : 'unreachable',
    `Status ${response.status}`,
    response.status,
  );
}

/** Aborts when the caller does, or when `extend` is not called in time. */
export function watchSilence(signal: AbortSignal | undefined, firstMs: number) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  let hasExpired = false;
  const expire = () => {
    hasExpired = true;
    abort();
  };
  let timer = setTimeout(expire, firstMs);
  signal?.addEventListener('abort', abort);
  if (signal?.aborted) abort();

  return {
    signal: controller.signal,
    extend: (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(expire, ms);
    },
    hasExpired: () => hasExpired,
    end: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.abort();
    },
  };
}
