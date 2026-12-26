/// <reference types="node" />

import assert from 'node:assert/strict';
import { beforeEach, describe, it, type Mock, mock } from 'node:test';

import type { ChatApi } from '@/lib/chat/api';
import { ChatError } from '@/lib/chat/errors';
import { ChatSession } from '@/lib/chat/session';
import type { AssistantMessage, ChatMessage, ReplyEvent } from '@/lib/chat/types';

const TEST = { timeout: 5_000 };
const lost = () => Promise.reject(new ChatError('unreachable'));
const rejected = () => Promise.reject(new ChatError('rejected'));

function reply(id: string, change: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id,
    role: 'assistant',
    status: 'finished',
    steps: [],
    text: '',
    failure: null,
    isRetrying: false,
    createdAt: '2026-12-25T10:00:00.000Z',
    ...change,
  };
}

function question(id: string, text = id): ChatMessage {
  return { id, role: 'user', text, createdAt: '2026-12-25T10:00:00.000Z' };
}

async function* events(...list: ReplyEvent[]): AsyncGenerator<ReplyEvent> {
  yield* list;
}

type MockApi = { [Name in keyof ChatApi]: Mock<ChatApi[Name]> };

/** An empty chat whose server answers every message with "Hello". */
function createApi(change: Partial<MockApi> = {}): MockApi {
  return {
    loadPage: mock.fn<ChatApi['loadPage']>(async () => ({ messages: [], nextBefore: null })),
    send: mock.fn<ChatApi['send']>(async ({ id, replyId, text }) => [
      question(id, text),
      reply(replyId, { status: 'working' }),
    ]),
    act: mock.fn<ChatApi['act']>(async (id, action) =>
      reply(id, { status: action === 'pause' ? 'paused' : 'working' }),
    ),
    replace: mock.fn<ChatApi['replace']>(async (_id, newId) => reply(newId, { status: 'working' })),
    read: mock.fn<ChatApi['read']>(async (id) => reply(id, { text: 'Hello' })),
    stream: mock.fn<ChatApi['stream']>((id) =>
      events({ type: 'reply', reply: reply(id, { text: 'Hello' }) }),
    ),
    loadWork: mock.fn<ChatApi['loadWork']>(async () => ({ work: [], latestId: null })),
    stopWork: mock.fn<ChatApi['stopWork']>(async () => ({ work: [], latestId: null })),
    ...change,
  };
}

let nextId = 0;

function open(api: ChatApi): ChatSession {
  const session = new ChatSession(api, () => `id-${(nextId += 1)}`);
  session.open();
  return session;
}

function until(session: ChatSession, isMet: (state: ReturnType<typeof session.getState>) => boolean) {
  return new Promise<ReturnType<typeof session.getState>>((resolve) => {
    const check = () => {
      if (!isMet(session.getState())) return;
      unsubscribe();
      resolve(session.getState());
    };
    const unsubscribe = session.subscribe(check);
    queueMicrotask(check);
  });
}

const isReady = (state: { isReady: boolean }) => state.isReady;
const textIs = (text: string) => ({ messages }: { messages: ChatMessage[] }) =>
  messages.some((message) => message.text === text);
const lastReply = (messages: ChatMessage[]) => messages.at(-1) as AssistantMessage;
const lastIs = (status: string) => ({ messages }: { messages: ChatMessage[] }) =>
  lastReply(messages)?.status === status;

/** A server that is writing a reply, and keeps the stream open until told otherwise. */
function createWritingApi(text: string) {
  const server = { text, isReachable: true, push: (_event: ReplyEvent) => {} };
  const current = () => reply('r', { status: 'working', text: server.text });
  const api = createApi({
    loadPage: mock.fn<ChatApi['loadPage']>(async () => {
      if (!server.isReachable) throw new ChatError('rejected');
      return { messages: [question('q'), current()], nextBefore: null };
    }),
    stream: mock.fn<ChatApi['stream']>(async function* (_id, signal) {
      yield { type: 'reply', reply: current() };
      while (!signal.aborted) {
        const event = await new Promise<ReplyEvent | null>((resolve) => {
          server.push = resolve;
          signal.addEventListener('abort', () => resolve(null));
        });
        if (event) yield event;
      }
    }),
  });
  return { api, server };
}

describe('ChatSession', () => {
  beforeEach(() => {
    nextId = 0;
  });

  it('shows a message and its reply at once, then the server’s answer', TEST, async () => {
    const session = open(createApi());
    await until(session, isReady);

    session.send('Hi');
    const [sent, placeholder] = session.getState().messages;
    assert.equal(sent.text, 'Hi');
    assert.equal(lastReply([placeholder]).status, 'working');

    const { messages } = await until(session, lastIs('finished'));
    assert.deepEqual(messages.map(({ text }) => text), ['Hi', 'Hello']);
    assert.equal(messages[0].role === 'user' && messages[0].delivery, undefined);
  });

  it('sends the files of a message, also when it is sent again', TEST, async () => {
    const api = createApi();
    api.send.mock.mockImplementationOnce(rejected);
    const session = open(api);
    await until(session, isReady);

    const file = { id: 'f', name: 'a.pdf', kind: 'pdf' as const, size: 1, width: null, height: null };
    session.send('', [file]);
    const { messages } = await until(session, (state) =>
      state.messages.some((message) => message.role === 'user' && message.delivery === 'failed'),
    );
    const unsent = messages.find((message) => message.role === 'user');
    assert.deepEqual(unsent?.role === 'user' && unsent.attachments, [file]);

    session.sendAgain(messages[0].id);
    await until(session, lastIs('finished'));
    assert.deepEqual(api.send.mock.calls.map(({ arguments: [{ attachmentIds }] }) => attachmentIds), [['f'], ['f']]);
  });

  it('sends again with the same ids when an answer is lost', TEST, async () => {
    const api = createApi();
    api.send.mock.mockImplementationOnce(lost);
    const session = open(api);
    await until(session, isReady);

    session.send('Hi');
    await until(session, lastIs('finished'));

    assert.equal(api.send.mock.callCount(), 2);
    assert.deepEqual(api.send.mock.calls[0].arguments, api.send.mock.calls[1].arguments);
  });

  it('keeps a message that could not be sent, and sends it when asked', TEST, async () => {
    const api = createApi({ send: mock.fn<ChatApi['send']>(rejected) });
    const session = open(api);
    await until(session, isReady);

    session.send('Hi');
    const { messages } = await until(session, (state) => state.messages.length === 1);
    assert.equal(messages[0].role === 'user' && messages[0].delivery, 'failed');

    api.send.mock.mockImplementation(async (message) => {
      api.loadPage.mock.mockImplementation(async () => ({
        messages: [question(message.id, message.text), reply(message.replyId, { text: 'Hello' })],
        nextBefore: null,
      }));
      return createApi().send(message);
    });
    session.sendAgain(messages[0].id);
    const after = await until(session, lastIs('finished'));
    assert.deepEqual(after.messages.map(({ text }) => text), ['Hi', 'Hello']);
    assert.deepEqual(api.send.mock.calls[0].arguments, api.send.mock.calls[1].arguments);
  });

  it('reconnects to a reply after the connection drops, without repeating text', TEST, async () => {
    const api = createApi();
    api.stream.mock.mockImplementationOnce(async function* (id) {
      yield { type: 'reply', reply: reply(id, { status: 'working', text: 'Rivers ' }) };
      yield { type: 'text', text: 'begin' };
      throw new Error('socket closed');
    });
    api.stream.mock.mockImplementationOnce((id) =>
      events(
        { type: 'reply', reply: reply(id, { status: 'working', text: 'Rivers begin high' }) },
        { type: 'text', text: ' up.' },
        { type: 'reply', reply: reply(id, { text: 'Rivers begin high up.' }) },
      ), 1);
    const session = open(api);
    await until(session, isReady);
    const seen = new Set<string>();
    session.subscribe(() => seen.add(lastReply(session.getState().messages)?.text ?? ''));

    session.send('Tell me about rivers');
    await until(session, lastIs('finished'));

    assert.deepEqual(
      [...seen].filter(Boolean),
      ['Rivers ', 'Rivers begin', 'Rivers begin high', 'Rivers begin high up.'],
    );
  });

  it('says so while the server cannot be reached, and recovers', TEST, async () => {
    const api = createApi();
    api.stream.mock.mockImplementationOnce(() => { throw new ChatError('unreachable'); });
    api.read.mock.mockImplementationOnce(lost);
    const session = open(api);
    await until(session, isReady);

    session.send('Hi');
    const during = await until(session, ({ isConnectionLost }) => isConnectionLost);
    assert.equal(lastReply(during.messages).status, 'working');

    const after = await until(session, lastIs('finished'));
    assert.equal(after.isConnectionLost, false);
  });

  it('pauses at once, and the last tap wins over slower answers', TEST, async () => {
    let answerPause = (_reply: AssistantMessage) => {};
    const api = createApi({
      stream: mock.fn<ChatApi['stream']>(async function* (id, signal) {
        yield { type: 'reply', reply: reply(id, { status: 'working', text: 'One' }) };
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
      }),
    });
    api.act.mock.mockImplementationOnce(
      () => new Promise((resolve) => { answerPause = resolve; }),
    );
    const session = open(api);
    await until(session, isReady);
    session.send('Count');
    await until(session, ({ messages }) => lastReply(messages)?.text === 'One');

    const statuses: string[] = [];
    session.subscribe(() => statuses.push(lastReply(session.getState().messages).status));
    session.pause();
    assert.equal(lastReply(session.getState().messages).status, 'paused');
    session.resume();
    await new Promise((resolve) => setTimeout(resolve, 10));
    answerPause(reply('id-2', { status: 'paused', text: 'One' }));
    await until(session, () => api.act.mock.callCount() === 2 && api.stream.mock.callCount() === 2);

    const changes = statuses.filter((status, index) => status !== statuses[index - 1]);
    assert.deepEqual(changes, ['paused', 'working']);
    session.close();
  });

  it('shows the real state again when a pause does not get through', TEST, async () => {
    const { api } = createWritingApi('One');
    api.act.mock.mockImplementation(rejected);
    const session = open(api);
    await until(session, textIs('One'));

    session.pause();
    assert.equal(lastReply(session.getState().messages).status, 'paused');

    const state = await until(session, ({ notice, messages }) => !!notice && lastIs('working')({ messages }));
    assert.equal(state.notice?.title, 'The reply could not be paused');
    session.close();
  });

  it('goes on with a failed reply, and replaces a finished one', TEST, async () => {
    const page = (message: AssistantMessage) => async () => ({
      messages: [question('q'), message],
      nextBefore: null,
    });
    const failedApi = createApi({ loadPage: mock.fn(page(reply('r', { status: 'failed', failure: 'busy' }))) });
    const failed = open(failedApi);
    await until(failed, isReady);
    failed.retry();
    await until(failed, lastIs('finished'));
    assert.deepEqual(failedApi.act.mock.calls[0].arguments, ['r', 'resume']);

    const finishedApi = createApi({ loadPage: mock.fn(page(reply('r', { text: 'First' }))) });
    const finished = open(finishedApi);
    await until(finished, isReady);
    finished.retry();
    const { messages } = await until(finished, ({ messages }) => lastReply(messages).text === 'Hello');
    assert.equal(finishedApi.replace.mock.callCount(), 1);
    assert.equal(messages.length, 2);
  });

  it('follows a reply that is still being written when the chat opens', TEST, async () => {
    const api = createApi({
      loadPage: mock.fn<ChatApi['loadPage']>(async () => ({
        messages: [question('q'), reply('r', { status: 'working' })],
        nextBefore: null,
      })),
    });

    const { messages } = await until(open(api), lastIs('finished'));

    assert.equal(lastReply(messages).text, 'Hello');
  });

  it('adds older pages in front and keeps them when it catches up', TEST, async () => {
    const api = createApi({
      loadPage: mock.fn<ChatApi['loadPage']>(async (before) =>
        before === undefined
          ? { messages: [question('c'), question('d')], nextBefore: 3 }
          : { messages: [question('a'), question('b')], nextBefore: null },
      ),
    });
    const session = open(api);
    await until(session, isReady);

    await session.loadOlder();
    api.loadPage.mock.mockImplementationOnce(async () => ({
      messages: [question('d'), question('e')],
      nextBefore: 4,
    }));
    session.open();
    const state = await until(session, ({ messages }) => messages.at(-1)?.id === 'e');

    assert.deepEqual(state.messages.map(({ id }) => id), ['a', 'b', 'c', 'd', 'e']);
    assert.equal(state.nextBefore, null);
  });

  it('says when the chat cannot be loaded, and loads it when asked', TEST, async () => {
    const api = createApi();
    api.loadPage.mock.mockImplementationOnce(async () => { throw new ChatError('signed-out'); });
    const session = open(api);
    const failed = await until(session, ({ loadError }) => loadError !== null);
    assert.equal(failed.loadError?.title, 'You were signed out');

    session.open();
    await until(session, isReady);
  });

  it('loses no words when the user comes back while a reply is written', TEST, async () => {
    const { api, server } = createWritingApi('one two');
    const session = open(api);
    await until(session, textIs('one two'));

    // The page is older than what the stream has already moved on to.
    api.loadPage.mock.mockImplementationOnce(async () => ({
      messages: [question('q'), reply('r', { status: 'working', text: 'one' })],
      nextBefore: null,
    }));
    server.text = 'one two three';
    session.open();
    await until(session, textIs('one two three'));
    server.push({ type: 'text', text: ' four' });

    await until(session, textIs('one two three four'));
    session.close();
  });

  it('keeps showing a running reply when the next message is not sent', TEST, async () => {
    const { api } = createWritingApi('one');
    api.send.mock.mockImplementation(rejected);
    const session = open(api);
    await until(session, textIs('one'));

    session.send('Hi');
    await until(session, ({ messages }) => {
      const [running, unsent] = messages.slice(-2);
      return unsent.role === 'user' && running.role === 'assistant' && running.status === 'working';
    });
    session.pause();
    await until(session, () => api.act.mock.callCount() === 1);
    assert.deepEqual(api.act.mock.calls[0].arguments, ['r', 'pause']);
    session.close();
  });

  it('puts the answer back when another could not be written', TEST, async () => {
    let isReachable = true;
    const api = createApi({
      loadPage: mock.fn<ChatApi['loadPage']>(async () => {
        if (!isReachable) throw new ChatError('rejected');
        return { messages: [question('q'), reply('r', { text: 'Good answer' })], nextBefore: null };
      }),
      replace: mock.fn<ChatApi['replace']>(rejected),
    });
    const session = open(api);
    await until(session, isReady);

    isReachable = false;
    session.retry();
    assert.equal(textIs('Good answer')(session.getState()), false);

    const { messages } = await until(session, ({ notice }) => notice !== null);
    assert.deepEqual(lastReply(messages), reply('r', { text: 'Good answer' }));
    session.close();
  });

  it('keeps the good answer when several changes to it fail', TEST, async () => {
    const page = { messages: [question('q'), reply('r', { text: 'Good answer' })], nextBefore: null };
    const api = createApi({ loadPage: mock.fn<ChatApi['loadPage']>(async () => page) });
    api.replace.mock.mockImplementation(rejected);
    api.act.mock.mockImplementation(rejected);
    const session = open(api);
    await until(session, isReady);
    api.loadPage.mock.mockImplementation(rejected);

    session.retry();
    session.pause();
    await until(session, ({ notice }) => notice !== null);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(session.getState().messages, page.messages);
    assert.equal(api.act.mock.callCount(), 0);
    session.close();
  });

  describe('longer work', () => {
    const internships = { id: 'job', title: 'Researching internships' };

    it('shows what goes on after a reply, and the answer once it is there', TEST, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const page = { messages: [question('q'), reply('r', { text: 'On it.' })], nextBefore: null };
      const news = { work: [internships], latestId: 'r' };
      const api = createApi({
        loadPage: mock.fn<ChatApi['loadPage']>(async () => page),
        loadWork: mock.fn<ChatApi['loadWork']>(async () => news),
      });
      const session = open(api);
      await until(session, ({ work }) => work.length === 1);

      const answer = reply('job', { text: 'Apply at Acme.' });
      api.loadPage.mock.mockImplementation(async () => ({ ...page, messages: [...page.messages, answer] }));
      api.loadWork.mock.mockImplementation(async () => ({ work: [], latestId: 'job' }));
      const seen: string[] = [];
      session.subscribe(() => {
        const { work, messages } = session.getState();
        seen.push(`${work.length} ${messages.length}`);
      });
      t.mock.timers.tick(3_000);

      const { messages } = await until(session, ({ work }) => work.length === 0);
      assert.equal(lastReply(messages).text, 'Apply at Acme.');
      // The line goes in the moment the answer comes, never before it.
      assert.equal(seen.includes('0 2'), false);
      session.close();
    });

    it('finds an answer that came just before the user sent something', TEST, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const page = { messages: [question('q'), reply('r', { text: 'On it.' })], nextBefore: null };
      const api = createApi({
        loadPage: mock.fn<ChatApi['loadPage']>(async () => page),
        loadWork: mock.fn<ChatApi['loadWork']>(async () => ({ work: [internships], latestId: 'r' })),
      });
      const session = open(api);
      await until(session, ({ work }) => work.length === 1);

      const answer = reply('job', { text: 'Apply at Acme.' });
      api.send.mock.mockImplementation(async ({ id, replyId, text }) => {
        const sent = [question(id, text), reply(replyId, { text: 'Hello' })];
        api.loadPage.mock.mockImplementation(async () => ({
          ...page,
          messages: [...page.messages, answer, ...sent],
        }));
        api.loadWork.mock.mockImplementation(async () => ({ work: [], latestId: replyId }));
        return sent;
      });
      session.send('Hi');

      const { messages } = await until(session, textIs('Apply at Acme.'));
      assert.deepEqual(messages.map(({ text }) => text), ['q', 'On it.', 'Apply at Acme.', 'Hi', 'Hello']);
      session.close();
    });

    it('asks now and then when nothing goes on, and not at all after it is closed', TEST, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const api = createApi();
      const session = open(api);
      // Nothing changes on the screen, so there is no change to wait for.
      while (api.loadWork.mock.callCount() < 1) await new Promise(setImmediate);
      await new Promise(setImmediate);
      t.mock.timers.tick(14_000);
      await new Promise(setImmediate);
      assert.equal(api.loadWork.mock.callCount(), 1);
      t.mock.timers.tick(1_000);
      while (api.loadWork.mock.callCount() < 2) await new Promise(setImmediate);

      api.loadWork.mock.mockImplementation(async () => ({ work: [internships], latestId: null }));
      session.open();
      await until(session, ({ work }) => work.length === 1);
      session.close();
      t.mock.timers.tick(60_000);
      await new Promise(setImmediate);
      assert.equal(api.loadWork.mock.callCount(), 3);
    });

    it('shows a reminder that comes while the chat is open', TEST, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const page = { messages: [question('q'), reply('r', { text: 'Done.' })], nextBefore: null };
      const api = createApi({
        loadPage: mock.fn<ChatApi['loadPage']>(async () => page),
        loadWork: mock.fn<ChatApi['loadWork']>(async () => ({ work: [], latestId: 'r' })),
      });
      const session = open(api);
      while (api.loadWork.mock.callCount() < 1) await new Promise(setImmediate);
      await new Promise(setImmediate);

      const reminder = reply('due', { text: 'Reminder: Drink water' });
      api.loadPage.mock.mockImplementation(async () => ({ ...page, messages: [...page.messages, reminder] }));
      api.loadWork.mock.mockImplementation(async () => ({ work: [], latestId: 'due' }));
      t.mock.timers.tick(15_000);
      await until(session, textIs('Reminder: Drink water'));
      session.close();
    });

    it('stops it at once, and shows it again when that does not get through', TEST, async () => {
      const api = createApi({
        loadWork: mock.fn<ChatApi['loadWork']>(async () => ({ work: [internships], latestId: null })),
        stopWork: mock.fn<ChatApi['stopWork']>(rejected),
      });
      const session = open(api);
      await until(session, ({ work }) => work.length === 1);

      void session.stopWork();
      assert.deepEqual(session.getState().work, []);

      const { notice } = await until(session, ({ work }) => work.length === 1);
      assert.equal(notice?.title, 'Dolphin could not be stopped');
      session.close();
    });
  });
});
