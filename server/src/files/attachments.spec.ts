import "reflect-metadata";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { INestApplication } from "@nestjs/common";

import type { AssistantMessage, UserMessage } from "../chat/chat-message.ts";
import { startChatApp } from "../testing/chat-app.ts";
import { replyWithError, replyWithText } from "../testing/model-server.ts";

/** The smallest there is, one white dot. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);
const TEST = { timeout: 15_000 };

interface ModelRequest {
  model: string;
  messages: { role: string; content: string | { type: string; image_url?: { url: string } }[] }[];
}

let chat: Awaited<ReturnType<typeof startChatApp>>;
let app: INestApplication;
let url: string;
let token: string;
let userId: string;
let asked: ModelRequest[];
let looks: ModelRequest[];
let look: (response: ServerResponse) => void;

const seen = (text: string) => (response: ServerResponse) => {
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      id: "look-1",
      object: "chat.completion",
      created: 0,
      model: "gemma4",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
};

function request(path: string, { as = token, ...options }: RequestInit & { as?: string } = {}) {
  return fetch(`${url}/chat${path}`, { ...options, headers: { authorization: `Bearer ${as}`, ...options.headers } });
}

const put = (id: string, name: string, body: Buffer | string, options: { as?: string; more?: string } = {}) =>
  request(`/attachments/${id}?name=${encodeURIComponent(name)}${options.more ?? ""}`, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: typeof body === "string" ? body : new Uint8Array(body),
    ...options,
  });

const post = (body: object) =>
  request("/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function upload(name: string, body: Buffer | string): Promise<string> {
  const id = randomUUID();
  const response = await put(id, name, body);
  assert.equal(response.status, 200, await response.clone().text());
  return id;
}

async function send(text: string, attachmentIds: string[]) {
  const [id, replyId] = [randomUUID(), randomUUID()];
  const response = await post({ id, replyId, text, attachmentIds });
  assert.equal(response.status, 200, await response.clone().text());
  return { id, replyId, message: ((await response.json()) as { messages: UserMessage[] }).messages[0] };
}

async function ended(replyId: string): Promise<AssistantMessage> {
  while (true) {
    const { reply } = (await (await request(`/replies/${replyId}`)).json()) as { reply: AssistantMessage };
    if (reply.status !== "working") return reply;
    await delay(20);
  }
}

const lastWords = () => String(asked.at(-1)?.messages.at(-1)?.content);

describe("attachments", { timeout: 60_000 }, () => {
  before(async () => {
    chat = await startChatApp((body, response) => {
      const received = JSON.parse(body) as ModelRequest;
      if (received.model === "gemma4") {
        looks.push(received);
        look(response);
      } else {
        asked.push(received);
        replyWithText(["Done."])(response);
      }
    });
    ({ app, url } = await chat.startServer());
  });

  after(async () => {
    await app.close();
    await chat.stop();
  });

  beforeEach(async () => {
    asked = [];
    looks = [];
    look = seen("A white dot.");
    userId = randomUUID();
    token = await chat.signToken(userId);
  });

  it("sends files with a message, and tells the model what is in them", TEST, async () => {
    const id = randomUUID();
    const sent = (await (await put(id, "फोटो.png", PNG, { more: "&width=30&height=20" })).json()) as object;
    const picture = { id, name: "फोटो.png", kind: "image", size: PNG.length, width: 30, height: 20 };
    assert.deepEqual(sent, { attachment: picture });
    const list = await upload("list.csv", "name,city\nRavi,Pune");

    const { replyId, message } = await send("Who is this?", [list, id]);
    assert.deepEqual(message?.attachments?.map(({ name }) => name), ["list.csv", "फोटो.png"]);
    assert.equal((await ended(replyId)).status, "finished");

    assert.match(lastWords(), /^Who is this\?[\s\S]*File 1: list\.csv[\s\S]*Ravi,Pune[\s\S]*Picture 2: फोटो\.png[\s\S]*A white dot\./);
    const parts = looks[0]?.messages.at(-1)?.content;
    assert.ok(Array.isArray(parts));
    assert.equal(parts[0]?.image_url?.url, `data:image/png;base64,${PNG.toString("base64")}`);

    const { messages } = (await (await request("/messages")).json()) as { messages: UserMessage[] };
    assert.deepEqual(messages[0], message);
    assert.ok(!JSON.stringify(messages).includes("Pune"));

    // The next message still knows them, and nothing is read twice.
    await ended((await send("And now?", [])).replyId);
    assert.match(JSON.stringify(asked.at(-1)?.messages), /Ravi,Pune/);
    assert.equal(looks.length, 1);
  });

  it("takes a file without any words, and gives it back", TEST, async () => {
    const id = await upload("a.png", PNG);
    const { replyId, message } = await send("  ", [id]);
    assert.equal(message?.text, "");
    await ended(replyId);

    const response = await request(`/attachments/${id}`);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  });

  it("does nothing twice", TEST, async () => {
    const id = randomUUID();
    const answers = await Promise.all([put(id, "a.txt", "one"), put(id, "a.txt", "one")]);
    assert.deepEqual(answers.map(({ status }) => status), [200, 200]);
    const message = { id: randomUUID(), replyId: randomUUID(), text: "", attachmentIds: [id] };
    const [first, second] = [await post(message), await post(message)];
    assert.deepEqual([first.status, second.status], [200, 200]);
    await ended(message.replyId);
    assert.equal(asked.length, 1);
    // It belongs to that message now.
    assert.equal((await post({ ...message, id: randomUUID(), replyId: randomUUID() })).status, 409);
  });

  it("keeps the files of each user apart", TEST, async () => {
    const id = await upload("secret.txt", "mine");
    const other = await chat.signToken(randomUUID());
    assert.equal((await request(`/attachments/${id}`, { as: other })).status, 404);
    assert.equal((await put(id, "x.txt", "theirs", { as: other })).status, 409);
    await request(`/attachments/${id}`, { method: "DELETE", as: other });
    assert.equal(await (await request(`/attachments/${id}`)).text(), "mine");
    token = other;
    assert.equal((await post({ id: randomUUID(), replyId: randomUUID(), text: "Hi", attachmentIds: [id] })).status, 409);
    const { messages } = (await (await request("/messages")).json()) as { messages: unknown[] };
    assert.deepEqual(messages, []);
  });

  it("refuses what it cannot take", TEST, async () => {
    assert.equal((await put(randomUUID(), "a.mp4", Buffer.from([0, 0, 0, 24, 102]))).status, 415);
    assert.equal((await put(randomUUID(), "a.txt", "")).status, 400);
    assert.equal((await put("no-id", "a.txt", "a")).status, 400);
    assert.equal((await post({ id: randomUUID(), replyId: randomUUID(), text: " " })).status, 400);
    const tooMany = Array.from({ length: 11 }, () => randomUUID());
    assert.equal((await post({ id: randomUUID(), replyId: randomUUID(), text: "a", attachmentIds: tooMany })).status, 400);
    const tooLarge = await put(randomUUID(), "a.txt", Buffer.alloc(20 * 1024 * 1024 + 1, "a")).catch(() => null);
    // The server may hang up while the app still sends.
    assert.ok(tooLarge === null || tooLarge.status === 413);
  });

  it("deletes a file that is taken away again, but none that was sent", TEST, async () => {
    const [draft, sent] = [await upload("a.txt", "one"), await upload("b.txt", "two")];
    await ended((await send("", [sent])).replyId);
    for (const id of [draft, sent]) assert.equal((await request(`/attachments/${id}`, { method: "DELETE" })).status, 204);
    assert.equal((await request(`/attachments/${draft}`)).status, 404);
    assert.equal((await request(`/attachments/${sent}`)).status, 200);
  });

  it("deletes drafts that are a day old when another file comes", TEST, async () => {
    const old = await upload("a.txt", "one");
    await chat.db.orm.public.Attachment.where({ id: old }).updateAndCount({ createdAt: new Date(Date.now() - 25 * 3_600_000) });
    await upload("b.txt", "two");
    while ((await request(`/attachments/${old}`)).status !== 404) await delay(20);
  });

  it("tells the model when a file cannot be read", TEST, async () => {
    look = replyWithError(400, "No such model");
    const id = await upload("a.png", PNG);
    assert.equal((await ended((await send("What is it?", [id])).replyId)).status, "finished");
    assert.match(lastWords(), /could not be read/);
  });

  it("fails a reply whose picture cannot be seen right now, and sees it when asked again", TEST, async () => {
    look = replyWithError(503, "Overloaded");
    const id = await upload("a.png", PNG);
    const { replyId } = await send("What is it?", [id]);
    const failed = await ended(replyId);
    assert.deepEqual([failed.status, failed.failure], ["failed", "unavailable"]);
    assert.equal(asked.length, 0);

    look = seen("A white dot.");
    await request(`/replies/${replyId}/resume`, { method: "POST" });
    assert.equal((await ended(replyId)).status, "finished");
    assert.match(lastWords(), /A white dot\./);
  });
});
