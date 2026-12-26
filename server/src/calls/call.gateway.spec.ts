import "reflect-metadata";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { WebSocket } from "ws";

import type { ChatMessage, UserMessage } from "../chat/chat-message.ts";
import { startChatApp } from "../testing/chat-app.ts";
import { replyWithText, replyWithToolCalls, type Respond, sendChunk } from "../testing/model-server.ts";
import { startSpeech } from "../testing/speech-server.ts";

type Request = { messages: { role: string; content: string }[] };

let chat: Awaited<ReturnType<typeof startChatApp>>;
let speech: Awaited<ReturnType<typeof startSpeech>>;
let server: Awaited<ReturnType<typeof chat.startServer>>;
let userId: string;
let token: string;
let requests: Request[];
/** What Dolphin says in the call, one after the other. */
let says: Respond[];
/** What it writes in the chat, when that matters. */
let typed: Respond | undefined;
/** What a job finds in a call that is over. */
let learned: object;
/** What the jobs were asked. */
let studied: string[];

const isAbout = (request: Request, words: string) => request.messages[0]?.content.includes(words) ?? false;
const inTheCall = () => requests.filter((request) => isAbout(request, "on the phone with a friend"));

async function eventually<T>(look: () => Promise<T | null | undefined | false> | T | null | undefined | false, what: string): Promise<T> {
  for (let tries = 0; tries < 160; tries += 1) {
    const found = await look();
    if (found) return found;
    await delay(50);
  }
  assert.fail(`Waited in vain for ${what}`);
}

/** The app on the line. */
async function phone(callId = randomUUID(), { at = server.url, as = token } = {}) {
  const socket = new WebSocket(`${at.replace("http", "ws")}/calls`);
  const heard: Record<string, unknown>[] = [];
  let bytes = 0;
  let closed: { code: number; reason: string } | null = null;
  socket.on("message", (data, isSound) => {
    if (isSound) bytes += (data as Buffer).length;
    else heard.push(JSON.parse(String(data)));
  });
  socket.on("close", (code, reason) => (closed = { code, reason: String(reason) }));
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  socket.send(JSON.stringify({ type: "start", token: as, callId }));
  const state = () => heard.filter(({ type }) => type === "state").at(-1)?.state;
  /** Listening again after everything that was said to it, so not only for a moment before it answers. */
  const listens = () =>
    eventually(async () => {
      if (state() !== "listening" || speech.spoken.length === 0) return false;
      await delay(80);
      return state() === "listening";
    }, "Dolphin to listen");
  return {
    callId,
    heard,
    socket,
    soundBytes: () => bytes,
    state,
    listens,
    end: async () => {
      socket.send(JSON.stringify({ type: "end" }));
      return eventually(() => heard.find(({ type }) => type === "ended"), "the end of the call");
    },
    closed: () => eventually(() => closed, "the line to close"),
  };
}

async function messages(): Promise<ChatMessage[]> {
  const response = await fetch(`${server.url}/chat/messages`, { headers: { authorization: `Bearer ${token}` } });
  return ((await response.json()) as { messages: ChatMessage[] }).messages;
}
const callIn = async (id: string) => (await messages()).find((message) => message.id === id) as UserMessage | undefined;
/** The call as the user sees it, and the notes of it, which they do not. */
const whenOver = (id: string) =>
  eventually(async () => {
    const row = await chat.db.orm.public.ChatMessage.first({ id });
    const message = await callIn(id);
    return row?.leaseExpiresAt === null && message && { ...message, notes: row.text };
  }, "the summary");

describe("Voice calls", { timeout: 60_000 }, () => {
  before(async () => {
    speech = await startSpeech();
    chat = await startChatApp((body, response) => {
      const request = JSON.parse(body) as Request;
      requests.push(request);
      if (isAbout(request, "what was said in a voice call")) return replyWithText(["You talked about tea."])(response);
      if (isAbout(request, "on the phone with a friend")) return (says.shift() ?? replyWithText(["Okay."]))(response);
      return (typed ?? replyWithText(["Found it."]))(response);
    }, (body) => {
      studied.push(body);
      return learned;
    });
    server = await chat.startServer();
  });
  after(async () => {
    await server.app.close();
    await chat.stop();
    speech.stop();
    delete process.env.CALL_MINUTES_PER_DAY;
  });
  beforeEach(async () => {
    userId = randomUUID();
    token = await chat.signToken(userId);
    requests = [];
    speech.spoken.length = 0;
    says = [];
    typed = undefined;
    learned = {};
    studied = [];
    delete process.env.CALL_MINUTES_PER_DAY;
  });

  it("puts nobody through who is not signed in", async () => {
    const line = await phone(undefined, { as: "nonsense" });
    assert.equal((await line.closed()).code, 4001);
    assert.equal(requests.length, 0);
  });

  it("greets, talks, and leaves one message with its length and a summary", async () => {
    says.push(replyWithText(["Ginger tea. Try it tonight."]));
    const line = await phone();
    await line.listens();
    assert.match(speech.spoken.join(), /^(?:Hey|Hi)\b/);
    assert.deepEqual(await messages(), []);

    speech.hear("What tea should I make?");
    await eventually(() => speech.spoken.includes("Try it tonight."), "the answer");
    await line.listens();
    assert.equal((await callIn(line.callId))?.call?.isLive, true);
    const ended = await line.end();
    assert.equal(ended.reason, "hungUp");
    assert.ok(line.soundBytes() >= 3 * 4_800);

    const message = await whenOver(line.callId);
    assert.equal(message.role, "user");
    assert.equal(message.notes, "You talked about tea.");
    assert.equal(message.text, "");
    assert.equal(message.call?.isLive, false);
    assert.ok(message.call!.seconds >= 0);
    assert.equal((await messages()).length, 1);
    const summarized = requests.find((request) => isAbout(request, "what was said in a voice call"));
    assert.match(String(summarized?.messages[1]?.content), /User: What tea should I make\?\nDolphin: Ginger tea\. Try it tonight\./);
  });

  it("lets the chat know of the call afterwards", async () => {
    const line = await phone();
    await line.listens();
    speech.hear("I like tea.");
    await eventually(() => inTheCall().length === 1, "the answer");
    await line.listens();
    await line.end();
    await whenOver(line.callId);
    await fetch(`${server.url}/chat/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: randomUUID(), replyId: randomUUID(), text: "What did we talk about?" }),
    });
    const asked = await eventually(() => requests.find((request) => request.messages.at(-1)?.content === "What did we talk about?"), "the reply");
    assert.ok(asked.messages.some(({ content }) => content.includes("voice call") && content.includes("You talked about tea.")));
  });

  it("knows the chat, but not what the user wants forgotten", async () => {
    const { ChatMessage } = chat.db.orm.public;
    await ChatMessage.create({ id: randomUUID(), userId, role: "user", text: "My cat is Momo." });
    await ChatMessage.create({ id: randomUUID(), userId, role: "user", text: "My code is 4417.", hiddenFromAi: true });
    const line = await phone();
    await line.listens();
    speech.hear("What do you know?");
    const [asked] = await eventually(() => (inTheCall().length > 0 ? inTheCall() : null), "the answer");
    assert.match(JSON.stringify(asked), /Momo/);
    assert.doesNotMatch(JSON.stringify(asked), /4417/);

    // It can be forgotten while they talk, too.
    await line.listens();
    await ChatMessage.where({ userId, text: "My cat is Momo." }).updateAndCount({ hiddenFromAi: true });
    speech.hear("And now?");
    const again = await eventually(() => inTheCall()[1], "the next answer");
    assert.doesNotMatch(JSON.stringify(again), /Momo/);
    await line.end();
  });

  it("remembers the user as the chat does, and what is saved in a call at once", async () => {
    const { Memory, Reminder } = chat.db.orm.public;
    const known = { userId, importance: 4, pinned: true, sourceMessageIds: [], needsIndexing: false };
    await Memory.create({ ...known, id: randomUUID(), type: "semantic", content: "I am vegetarian", data: { key: "diet" } });
    await Memory.create({ ...known, id: randomUUID(), type: "procedural", content: "Never call me sir", data: { trigger: "always" } });
    const remind = (content: string, dueAt: string): [string, unknown] => ["remember", { type: "prospective", kind: "remind", triggerType: "time", content, dueAt }];
    says.push(
      replyWithToolCalls([remind("Call mom", "2030-01-01T18:00:00+05:30")]),
      replyWithText(["Done, six it is."]),
      replyWithToolCalls([remind("Water the plants", "2030-01-02T09:00:00+05:30")]),
      replyWithText(["Got it."]),
      replyWithToolCalls([["search_memory", { query: "vegetarian" }]]),
      replyWithText(["You eat no meat."]),
    );
    const line = await phone();
    await line.listens();
    speech.hear("Remind me to call mom.");
    await eventually(() => speech.spoken.includes("Done, six it is."), "the answer");
    assert.match(inTheCall()[0]?.messages[0]?.content ?? "", /Never call me sir[\s\S]*I am vegetarian/);
    await line.listens();
    speech.hear("And to water the plants.");
    await eventually(() => speech.spoken.includes("Got it."), "the second answer");
    await line.listens();

    // The second one is not taken for the first in other words, though both come from the same call.
    const reminders = await Reminder.where({ userId, status: "pending" }).orderBy((r) => r.dueAt.asc()).all();
    assert.deepEqual(reminders.map(({ dueAt }) => dueAt?.toISOString()), ["2030-01-01T12:30:00.000Z", "2030-01-02T03:30:00.000Z"]);
    speech.hear("What do I eat?");
    await eventually(() => speech.spoken.includes("You eat no meat."), "what it found");
    assert.match(String(inTheCall().at(-1)?.messages.at(-1)?.content), /I am vegetarian/);
    await line.end();
    await whenOver(line.callId);
  });

  it("says a reminder on the line that comes during the call, once", async () => {
    const { Memory, Reminder } = chat.db.orm.public;
    const line = await phone();
    await line.listens();
    speech.hear("I like tea.");
    await eventually(() => inTheCall().length === 1, "the answer");
    await line.listens();
    const id = randomUUID();
    await Memory.create({ id, userId, type: "prospective", content: "Drink water", data: {}, sourceMessageIds: [] });
    await Reminder.create({ memoryId: id, userId, kind: "remind", triggerType: "time", dueAt: new Date(Date.now() - 1_000), status: "pending" });
    says.push(replyWithText(["Time to drink some water!"]));
    // It reads the settings when it is loaded, as everything of the server does.
    const { MemoryJobsService } = await import("../memory/memory-jobs.service.ts");
    await server.app.get(MemoryJobsService).processDueReminders();

    await eventually(() => speech.spoken.includes("Time to drink some water!"), "the reminder");
    assert.match(String(inTheCall().at(-1)?.messages.at(-1)?.content), /due now: "Drink water"/);
    assert.ok(line.heard.some(({ type }) => type === "chat"));
    assert.ok((await messages()).some(({ text }) => text === "Reminder: Drink water"));
    await delay(3_500);
    assert.equal(inTheCall().length, 2);
    await line.end();
    await whenOver(line.callId);
  });

  it("learns from what was said once the call is over", async () => {
    learned = { semantic: [{ action: "add", key: "city", category: "fact", value: "Pune", content: "I live in Pune" }] };
    const line = await phone();
    await line.listens();
    speech.hear("I moved to Pune.");
    await eventually(() => inTheCall().length === 1, "the answer");
    await line.listens();
    assert.equal(studied.length, 0);
    await line.end();
    const [saved] = await eventually(async () => {
      const rows = await chat.db.orm.public.Memory.where({ userId }).all();
      return rows.length > 0 && rows;
    }, "what was learned");
    assert.deepEqual([saved?.content, saved?.sourceMessageIds], ["I live in Pune", [line.callId]]);
    assert.match(studied.join(), /User: I moved to Pune\.\\nDolphin: Okay\./);
  });

  it("leaves nothing behind when the user said nothing", async () => {
    const line = await phone();
    await line.listens();
    await line.end();
    await delay(300);
    assert.deepEqual(await messages(), []);
  });

  it("writes into the chat when asked to, once", async () => {
    says.push(
      replyWithToolCalls([["sendToChat", { text: "**Tea**: ginger, milk" }]], { words: "Sending it." }),
      replyWithText(["It is there."]),
    );
    const line = await phone();
    await line.listens();
    speech.hear("Send me the recipe.");
    await eventually(() => line.heard.some(({ type }) => type === "chat"), "news from the chat");
    await eventually(() => speech.spoken.includes("It is there."), "the end of the answer");
    assert.equal((await messages()).at(-1)?.text, "**Tea**: ginger, milk");
    await line.end();
    await whenOver(line.callId);
    const [written, call, ...others] = await messages();
    assert.equal(written?.text, "**Tea**: ginger, milk");
    // That is where the user looks for it.
    assert.equal(call?.id, line.callId);
    assert.deepEqual(others, []);
  });

  it("brings longer work to the chat, and says on the line that it is there", async () => {
    const job = (title: string) => ({ jobs: [{ title, parts: [{ title: "All", brief: "Find it." }] }] });
    says.push(replyWithToolCalls([["startWork", job("Finding treks")]], { words: "I am on it." }));
    const line = await phone();
    await line.listens();
    speech.hear("Research treks for me.");
    const news = await eventually(
      () => inTheCall().find((request) => request.messages.at(-1)?.content.includes('"Finding treks", is done')),
      "Dolphin to bring it up",
    );
    assert.match(String(news.messages.at(-1)?.content), /Found it\./);
    const [call, result] = await messages();
    assert.equal(call?.id, line.callId);
    assert.equal(result?.text, "Found it.");

    // The next one is another job, though it belongs to the same call.
    await line.listens();
    says.push(replyWithToolCalls([["startWork", job("Finding hotels")]], { words: "Sure." }));
    speech.hear("Now research hotels.");
    await eventually(async () => (await messages()).length === 3, "the second result");
    await line.end();
  });

  it("leaves a reply alone that is typed for during the call, and knows of it", async () => {
    const type = (text: string) =>
      fetch(`${server.url}/chat/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ id: randomUUID(), replyId: randomUUID(), text }),
      });
    let finish = () => {};
    typed = (response) => {
      sendChunk(response, { content: "I live in" });
      finish = () => replyWithText([" the sea."])(response);
    };
    const line = await phone();
    await line.listens();
    await type("Where do you live?");
    await eventually(() => requests.length === 1, "the typed question");
    speech.hear("I like tea.");
    await eventually(() => inTheCall().length === 1, "the answer in the call");
    await delay(200);
    assert.equal(await callIn(line.callId), undefined);
    finish();
    await eventually(async () => (await messages()).some(({ text }) => text === "I live in the sea."), "the whole reply");
    await eventually(() => callIn(line.callId), "the call to come into the chat after it");

    speech.hear("What did I just ask you?");
    const asked = await eventually(() => inTheCall()[1], "the next answer");
    assert.ok(asked.messages.some(({ content }) => content.includes("User: Where do you live?\nYou: I live in the sea.")));
    await line.listens();
    // The other way round, the chat knows what is said on the line.
    typed = undefined;
    await type("And you there?");
    const reply = await eventually(() => requests.find(({ messages }) => messages.at(-1)?.content === "And you there?"), "the reply");
    assert.ok(reply.messages.some(({ content }) => content.includes("on a voice call right now")));
    assert.ok(reply.messages.some(({ content }) => content === "I like tea."));
    await line.end();
    await whenOver(line.callId);
  });

  it("hangs up after the goodbye when the user says bye", async () => {
    says.push(replyWithToolCalls([["endCall", {}]], { words: "Bye, take care!" }));
    const line = await phone();
    await line.listens();
    speech.hear("Okay, bye.");
    const ended = await eventually(() => line.heard.find(({ type }) => type === "ended"), "the end of the call");
    assert.equal(ended.reason, "goodbye");
    assert.ok(speech.spoken.includes("Bye, take care!"));
  });

  it("goes on with a call whose connection broke, also on another server", async () => {
    const line = await phone();
    await line.listens();
    speech.hear("My name is Rohan.");
    await eventually(() => inTheCall().length === 1, "the answer");
    await line.listens();
    line.socket.terminate();

    const again = await phone(line.callId);
    await eventually(() => again.state() === "listening", "Dolphin to listen again");
    speech.hear("Are you there?");
    await eventually(() => inTheCall().length === 2, "another answer");
    await again.listens();

    const other = await chat.startServer();
    const elsewhere = await phone(line.callId, { at: other.url });
    await eventually(() => elsewhere.state() === "listening", "the other server to listen");
    speech.hear("What is my name?");
    const asked = await eventually(() => inTheCall()[2], "the answer of the other server");
    assert.ok(asked.messages.some(({ content }) => content === "My name is Rohan."));
    // The first one notices, and lets go without ending it.
    assert.equal((await eventually(() => again.heard.find(({ type }) => type === "ended"), "the first to let go")).reason, "elsewhere");
    assert.equal((await callIn(line.callId))?.call?.isLive, true);
    await elsewhere.end();
    await whenOver(line.callId);
    assert.equal((await messages()).length, 1);
    await other.app.close();
  });

  it("ends a call that a server left behind", async () => {
    const id = randomUUID();
    const steps = [{ role: "user", content: "I like tea." }];
    await chat.db.orm.public.ChatMessage.create({ id, userId, role: "user", steps, callSeconds: 9, runId: randomUUID(), leaseExpiresAt: new Date(0) });
    const other = await chat.startServer();
    const message = await whenOver(id);
    assert.deepEqual([message.notes, message.call?.seconds], ["You talked about tea.", 9]);
    await other.app.close();
  });

  it("does not go on with a call that is over", async () => {
    const line = await phone();
    await line.listens();
    speech.hear("I like tea.");
    await eventually(() => inTheCall().length === 1, "the answer");
    await line.listens();
    await line.end();
    await whenOver(line.callId);
    assert.deepEqual(await (await phone(line.callId)).closed(), { code: 4000, reason: "over" });
  });

  it("allows only so many minutes a day", async () => {
    process.env.CALL_MINUTES_PER_DAY = "1";
    await chat.db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "user", callSeconds: 60 });
    assert.deepEqual(await (await phone()).closed(), { code: 4000, reason: "limit" });
  });

  it("counts calls without a word too", async () => {
    process.env.CALL_MINUTES_PER_DAY = "1";
    await chat.db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "user", callSeconds: 59 });
    const line = await phone();
    await line.listens();
    await delay(1_100);
    await line.end();
    assert.deepEqual(await (await phone()).closed(), { code: 4000, reason: "limit" });
  });

  it("tries again when the summary could not be written, and in the end does without", async () => {
    const steps = [{ role: "user", content: "I like tea." }];
    const id = randomUUID();
    await chat.db.orm.public.ChatMessage.create({ id, userId, role: "user", steps, callSeconds: 9, recoveries: 4, leaseExpiresAt: new Date(0) });
    const other = await chat.startServer();
    assert.equal((await whenOver(id)).notes, "");
    await other.app.close();
  });

  it("keeps the first summary of a call, because something may have been forgotten since", async () => {
    const { CallStore } = await import("./call.store.ts");
    const store = server.app.get(CallStore);
    const id = randomUUID();
    await chat.db.orm.public.ChatMessage.create({ id, userId, role: "user", callSeconds: 9, leaseExpiresAt: new Date(Date.now() + 60_000) });
    assert.equal(await store.saveSummary(id, "You talked about tea."), true);
    assert.equal(await store.saveSummary(id, "You talked about tea, and that they live in Pune."), false);
    assert.equal((await whenOver(id)).notes, "You talked about tea.");
  });

  it("stays up when someone knocks on another path and runs", async () => {
    const { port } = new URL(server.url);
    const socket = connect(Number(port), "127.0.0.1", () => {
      socket.write("GET /elsewhere HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      setTimeout(() => socket.resetAndDestroy(), 5);
    });
    socket.on("error", () => {});
    await delay(100);
    assert.deepEqual(await messages(), []);
  });

  it("answers no other path", async () => {
    const socket = new WebSocket(`${server.url.replace("http", "ws")}/elsewhere`);
    const [error] = await new Promise<Error[]>((resolve) => socket.once("error", (error) => resolve([error])));
    assert.match(String(error), /404/);
  });
});
