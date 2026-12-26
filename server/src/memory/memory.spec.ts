import "reflect-metadata";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { startTestDatabase } from "../testing/database.ts";
import { listen, replyWithJson } from "../testing/model-server.ts";
import { buildMemoryPromptSection } from "./memory-prompt.ts";
import { computeMemoryRankScore, normalizeMemoryKey } from "./memory.types.ts";

let database: Awaited<ReturnType<typeof startTestDatabase>>;
let db: typeof import("../prisma/db.ts").db;
let store: import("./memory.store.ts").MemoryStore;
let chatStore: import("../chat/chat.store.ts").ChatStore;
let service: import("./memory.service.ts").MemoryService;
let jobs: import("./memory-jobs.service.ts").MemoryJobsService;
let indexedStore: import("./memory.store.ts").MemoryStore;
let model: Awaited<ReturnType<typeof listen>> | undefined;

/** Stands in for Pinecone: what it has, by the id of the memory. */
const pinecone = {
  isConfigured: true,
  isDown: false,
  texts: new Map<string, string>(),
  /** Runs while a text is on its way there. */
  meanwhile: async () => {},
  upsertMemories: async (memories: { id: string; text: string }[]) => {
    await pinecone.meanwhile();
    if (pinecone.isDown) return new Set<string>();
    for (const { id, text } of memories) pinecone.texts.set(id, text);
    return new Set(memories.map(({ id }) => id));
  },
  /** Everything it has, because it always finds the closest ones, however far off they are. */
  searchMemories: async () =>
    pinecone.isDown ? null : [...pinecone.texts.keys()].map((id) => ({ id, score: 0.6 })),
  deleteMemories: async (_userId: string, ids: string[]) => {
    for (const id of ids) pinecone.texts.delete(id);
    return true;
  },
  deleteUserNamespace: async () => {},
};

/** The ids of what Pinecone still has to get. */
async function idsToIndex(userId: string): Promise<string[]> {
  const rows = await db.orm.public.Memory.where({ userId, needsIndexing: true }).all();
  return rows.map(({ id }) => id);
}

async function indexAll() {
  for (let after = await indexedStore.indexMissing(null); after; ) after = await indexedStore.indexMissing(after);
}

/** Replies keep what they say in their steps, and nothing in `text`. */
const stepsThatSay = (content: string) => [{ role: "assistant" as const, content }];

async function saveEpisode(
  into: typeof store,
  userId: string,
  episode: import("./memory.store.ts").EpisodeInput,
  sourceMessageIds: string[],
) {
  const [saved] = await into.saveEpisodes(userId, [episode], { sourceMessageIds });
  assert.ok(saved);
  return saved;
}

/** A reminder whose time has come. */
const past = () => new Date(Date.now() - 60_000).toISOString();

async function said(userId: string): Promise<string[]> {
  const rows = await db.orm.public.ChatMessage.where({ userId }).orderBy((m) => m.position.asc()).all();
  return rows.map(({ text }) => text);
}

async function statusOf(userId: string, id: string) {
  return (await store.listReminders(userId)).find((reminder) => reminder.id === id)?.reminder;
}

/** One message of the user and its answer. Gives the id of the answer. */
async function exchange(userId: string, question: string, answer = "Noted."): Promise<{ askedId: string; replyId: string }> {
  const [askedId, replyId] = [randomUUID(), randomUUID()];
  await db.orm.public.ChatMessage.create({ id: askedId, userId, role: "user", text: question });
  await db.orm.public.ChatMessage.create({ id: replyId, userId, role: "assistant", status: "finished", steps: stepsThatSay(answer) });
  return { askedId, replyId };
}

/** Stands in for the model that the jobs in the background ask. */
async function answerJobs(answer: (system: string, prompt: string) => object | Promise<object>) {
  model?.stop();
  model = await listen(async (incoming, response) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    const [system, prompt] = JSON.parse(body).messages;
    replyWithJson(response, await answer(system.content, prompt.content));
  });
  process.env.LLM_BASE_URL = model.url;
  process.env.LLM_API_KEY = "test-key";
  process.env.LLM_MODEL = "test-model";
}

describe("memory system", { timeout: 60_000 }, () => {
  before(async () => {
    database = await startTestDatabase();
    ({ db } = await import("../prisma/db.ts"));
    const { EmbeddingsService } = await import("./embeddings.service.ts");
    const { PineconeService } = await import("./pinecone.service.ts");
    const { MemoryStore } = await import("./memory.store.ts");
    const { ChatStore } = await import("../chat/chat.store.ts");

    const embeddings = new EmbeddingsService();
    store = new MemoryStore({ db }, new PineconeService(embeddings));
    indexedStore = new MemoryStore({ db }, pinecone as unknown as InstanceType<typeof PineconeService>);
    chatStore = new ChatStore({ db });
    const { MemoryJobsService } = await import("./memory-jobs.service.ts");
    const { MemoryService } = await import("./memory.service.ts");
    jobs = new MemoryJobsService(store);
    service = new MemoryService(store, jobs);
  });

  after(async () => {
    model?.stop();
    await db.close();
    await database.stop();
  });

  it("normalizes semantic keys and computes 70/20/10 rank scores", () => {
    assert.equal(normalizeMemoryKey(" Food Diet! "), "food_diet");
    const now = new Date();
    const recent = computeMemoryRankScore(0.9, 5, now, now);
    const oldLow = computeMemoryRankScore(0.5, 1, new Date(now.getTime() - 90 * 86_400_000), now);
    assert.ok(recent > oldLow);
    assert.equal(Number(recent.toFixed(2)), 0.93); // 0.63 + 0.20 + 0.10
  });

  it("saves, pins, replaces across languages by key, and excludes expired semantic facts", async () => {
    const userId = randomUUID();
    const first = await store.saveMemory(userId, {
      type: "semantic",
      category: "preference",
      key: "diet",
      value: "vegetarian",
      content: "Main vegetarian hoon",
    });
    assert.equal(first.memory.pinned, true);

    // Same content is idempotent (no duplicate).
    const dup = await store.saveMemory(userId, {
      type: "semantic",
      category: "preference",
      key: "diet",
      value: "vegetarian",
      content: "Main vegetarian hoon",
    });
    assert.equal(dup.memory.id, first.memory.id);

    // New value with same key replaces the old memory.
    const replaced = await store.saveMemory(userId, {
      type: "semantic",
      category: "preference",
      key: "diet",
      value: "eggetarian",
      content: "Ab main ande khata hoon",
    });
    assert.equal(replaced.replaced?.id, first.memory.id);
    assert.equal(replaced.memory.replacesId, first.memory.id);

    // Expired fact is not loaded.
    await store.saveMemory(userId, {
      type: "semantic",
      category: "fact",
      key: "temp_hotel",
      value: "Taj",
      content: "Staying at Taj this weekend",
      pinned: true,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const loaded = await store.loadAlwaysLoaded(userId);
    assert.equal(loaded.pinnedSemantic.length, 1);
    assert.equal(loaded.pinnedSemantic[0]?.content, "Ab main ande khata hoon");
  });

  it("saves procedural rules, replaces conflicting ones, and always loads them in prompt", async () => {
    const userId = randomUUID();
    const r1 = await store.saveMemory(userId, {
      type: "procedural",
      trigger: "always",
      content: "Give long detailed replies",
    });
    const replaced = await store.replaceProcedural(
      userId,
      r1.memory.id,
      "Keep replies short",
      "always",
    );
    assert.ok(replaced);

    const loaded = await store.loadAlwaysLoaded(userId);
    assert.equal(loaded.procedural.length, 1);
    assert.equal(loaded.procedural[0]?.content, "Keep replies short");

    const prompt = buildMemoryPromptSection(loaded);
    assert.match(prompt, /Keep replies short/);
  });

  it("saves and extends episodic memories and supports date-range search", async () => {
    const userId = randomUUID();
    const started = new Date("2026-12-20T09:00:00Z").toISOString();
    const ep1 = await saveEpisode(store, userId,
      {
        title: "Goa trip",
        summary: "Started planning Goa trip for 12-15 Feb",
        startedAt: started,
        endedAt: new Date("2026-12-20T09:15:00Z").toISOString(),
      },
      [],
    );
    const ep2 = await saveEpisode(store, userId,
      {
        title: "Goa trip",
        summary: "Dates final (12-15 Feb), hotel book karna baaki",
        startedAt: started,
        endedAt: new Date("2026-12-20T09:30:00Z").toISOString(),
        outcome: "hotel book karna baaki",
        extendEpisodeId: ep1.id,
      },
      [],
    );
    assert.equal(ep2.id, ep1.id);

    const hits = await store.searchMemories(userId, {
      query: "Goa",
      type: "episodic",
      fromDate: "2026-12-19T00:00:00Z",
      toDate: "2026-12-21T00:00:00Z",
    });
    assert.equal(hits.length, 1);
    assert.match(hits[0]!.content, /hotel book karna baaki/);

    // Episodic memories are NOT pre-injected into the always-loaded system prompt.
    const loaded = await store.loadAlwaysLoaded(userId);
    const prompt = buildMemoryPromptSection(loaded);
    assert.doesNotMatch(prompt, /Goa trip/);
  });

  it("handles one-shot, repeating, topic, and approval reminders", async () => {
    const userId = randomUUID();
    const save = async (input: object) =>
      (await store.saveMemory(userId, { type: "prospective", kind: "remind", triggerType: "time", dueAt: past(), content: "", ...input })).memory;
    const oneShot = await save({ content: "Remind me to book the Goa hotel" });
    const repeating = await save({ content: "Take medicine", repeatRule: "FREQ=DAILY" });
    const task = await save({ kind: "task", needsApproval: true, content: "Send invoice email" });
    assert.equal(task.reminder?.status, "waiting_approval");

    await jobs.processDueReminders();
    assert.deepEqual((await said(userId)).map((text) => text.split("\n")[0]).sort(), [
      "Approval needed for task: Send invoice email",
      "Reminder: Book the Goa hotel",
      "Reminder: Take medicine",
    ]);
    assert.equal((await statusOf(userId, oneShot.id))?.status, "done");
    const nextTime = await statusOf(userId, repeating.id);
    assert.equal(nextTime?.status, "pending");
    assert.ok(new Date(nextTime!.dueAt!) > new Date());

    // Nothing comes twice, and nobody is asked twice.
    await jobs.processDueReminders();
    assert.equal((await said(userId)).length, 3);
    await store.updateReminder(userId, task.id, "approve");
    await jobs.processDueReminders();
    assert.equal((await said(userId)).at(-1), "Task due: Send invoice email");
    assert.equal((await statusOf(userId, task.id))?.status, "done");

    // This time is done, and the next one still comes. Only cancelling ends it.
    const done = await store.updateReminder(userId, repeating.id, "complete");
    assert.equal(done?.reminder?.status, "pending");
    assert.equal(done?.reminder?.dueAt, nextTime?.dueAt);
    assert.equal((await store.updateReminder(userId, repeating.id, "cancel"))?.reminder?.status, "cancelled");

    // A topic reminder is found by search, and waits until Dolphin has told the user.
    const topic = await store.saveMemory(userId, {
      type: "prospective",
      kind: "remind",
      triggerType: "topic",
      trigger: "Goa",
      content: "Ask about passport renewal",
    });
    const withoutTopic = await store.saveMemory(userId, { type: "prospective", triggerType: "topic", content: "Book the ferry" });
    assert.equal(withoutTopic.memory.id, "");
    assert.match(withoutTopic.warning ?? "", /trigger/);
    assert.equal((await store.searchMemories(userId, { query: "Goa", type: "prospective" })).at(-1)?.id, topic.memory.id);
    const topicHits = await store.searchMemories(userId, { query: "passport" });
    assert.equal(topicHits.length, 1);
    assert.equal(topicHits[0]?.id, topic.memory.id);
    const topicStatus = async () =>
      (await store.listReminders(userId)).find((r) => r.id === topic.memory.id)?.reminder?.status;
    assert.equal(await topicStatus(), "pending");
    const promptNow = async () => buildMemoryPromptSection(await store.loadAlwaysLoaded(userId));
    assert.match(await promptNow(), /wait for a topic.*topic: Goa\) Ask about passport renewal/s);
    await store.updateReminder(userId, topic.memory.id, "complete");
    assert.equal(await topicStatus(), "done");
    assert.equal((await store.searchMemories(userId, { query: "passport" })).length, 0);
    assert.doesNotMatch(await promptNow(), /wait for a topic/);
  });

  it("forgets full version chains, hides source messages from AI while keeping them in chat, and isolates users", async () => {
    const userA = randomUUID();
    const userB = randomUUID();
    const msgId = randomUUID();
    const replyId = randomUUID();
    const nextMsgId = randomUUID();
    const nextReplyId = randomUUID();

    await chatStore.send(userA, { id: msgId, replyId, text: "I am vegetarian" }, randomUUID());
    await chatStore.send(userA, { id: nextMsgId, replyId: nextReplyId, text: "Hi again" }, randomUUID());

    const v1 = await store.saveMemory(
      userA,
      { type: "semantic", key: "diet", value: "veg", content: "Vegetarian" },
      [msgId],
    );
    const v2 = await store.saveMemory(
      userA,
      { type: "semantic", key: "diet", value: "egg", content: "Eats eggs" },
      [msgId],
    );

    // User B cannot delete User A's memory.
    const bAttempt = await store.forgetMemories(userB, [v2.memory.id]);
    assert.deepEqual(bAttempt.deletedIds, []);

    const forgotten = await store.forgetMemories(userA, [v2.memory.id]);
    assert.equal(forgotten.deletedIds.length, 2);
    assert.ok(forgotten.deletedIds.includes(v1.memory.id));
    assert.ok(forgotten.deletedIds.includes(v2.memory.id));
    assert.deepEqual(forgotten.hiddenMessageIds, [msgId, replyId]);

    // Visible in chat UI page, hidden from LLM history.
    const page = await chatStore.page(userA, { limit: 10 });
    assert.ok(page.rows.some((r) => r.id === msgId));
    const replyRow = await chatStore.find(userA, nextReplyId);
    const history = await chatStore.history(replyRow!);
    assert.ok(!history.rows.some((r) => r.id === msgId));

    // The writer of longer work and the next summary do not get to see it either.
    assert.ok(!(await chatStore.endOfChat(replyRow!)).some((r) => r.id === msgId));
    assert.ok(!(await chatStore.unsummarized(userA)).rows.some((r) => r.id === msgId));
    assert.ok(!(await store.getMessagesForEpisodes(userA)).some((r) => r.id === msgId));

    // Summary boundary: history skips messages covered by ChatSummary.
    const msgRow = await chatStore.find(userA, nextMsgId);
    const summary = { text: "Earlier chat summary", upTo: msgRow!.position };
    assert.equal(await chatStore.saveSummary(userA, null, summary, [msgRow!]), true);
    const afterSummary = await chatStore.history(replyRow!);
    assert.equal(afterSummary.summary?.text, "Earlier chat summary");
    assert.ok(!afterSummary.rows.some((r) => r.position <= msgRow!.position));
  });

  it("deletes all data for a user on account deletion", async () => {
    const userId = randomUUID();
    await db.orm.public.UserProfile.upsert({
      create: { id: userId, email: "del@example.com", timezone: "Asia/Kolkata" },
      update: {},
    });
    await store.saveMemory(userId, { type: "semantic", key: "city", value: "Pune", content: "Lives in Pune" });
    await store.savePushToken(userId, "ExponentPushToken[test-delete-123]", "android");
    await chatStore.saveSummary(userId, null, { text: "Some summary", upTo: 1 }, []);
    await store.saveEpisodes(userId, [], { sourceMessageIds: [], upTo: 1 });
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "pet", content: "Has a cat" });
    await store.forgetMemories(userId, [memory.id]);
    await db.orm.public.Job.create({ id: randomUUID(), userId, replyId: randomUUID(), title: "Finding treks" });

    await store.deleteAllUserData(userId);
    assert.equal((await store.listActive(userId)).length, 0);
    assert.equal((await store.getPushTokens(userId)).length, 0);
    assert.equal(await store.getSummary(userId), null);
    assert.equal(await db.orm.public.ForgottenMemory.first({ userId }), null);
    assert.equal(await db.orm.public.EpisodeProgress.first({ userId }), null);
    assert.equal(await db.orm.public.Job.first({ userId }), null);
    assert.equal(await db.orm.public.UserProfile.first({ id: userId }), null);
  });

  it("interprets naive dueAt in user timezone and treats date-only toDate as end of day", async () => {
    const userId = randomUUID();
    await db.orm.public.UserProfile.upsert({
      create: { id: userId, email: "tz@example.com", timezone: "Asia/Kolkata" },
      update: { timezone: "Asia/Kolkata" },
    });

    const reminder = await store.saveMemory(userId, {
      type: "prospective",
      kind: "remind",
      triggerType: "time",
      dueAt: "2026-12-26T18:00:00",
      content: "Call mom",
    });
    assert.equal(reminder.memory.reminder?.dueAt, "2026-12-26T12:30:00.000Z");

    await saveEpisode(store, userId,
      {
        title: "Evening dinner",
        summary: "Booked dinner in Goa",
        startedAt: "2026-12-20T18:00:00.000Z",
        endedAt: "2026-12-20T19:00:00.000Z",
      },
      [],
    );
    const hits = await store.searchMemories(userId, {
      query: "dinner",
      type: "episodic",
      fromDate: "2026-12-20",
      toDate: "2026-12-20",
    });
    assert.equal(hits.length, 1);
  });

  it("reads the chat for episodes in batches, apart from its summary, and skips working replies", async () => {
    const userId = randomUUID();
    const seen: string[] = [];
    await answerJobs((system, prompt) => {
      seen.push(prompt);
      assert.match(system, /episodic memories/);
      return { episodes: [{ title: "Goa trip", summary: "Planned Goa", startedAt: "", endedAt: "" }] };
    });
    for (let turn = 0; turn < 15; turn += 1) {
      await db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "user", text: `Question ${turn}.` });
      await db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "assistant", status: "working", steps: stepsThatSay(`Draft ${turn}.`) });
    }
    // Only the 15 messages of the user count, which are too few.
    await jobs.runEpisodes({ userId });
    assert.equal(seen.length, 0);

    await db.orm.public.ChatMessage.where({ userId, status: "working" }).updateAll({ status: "finished" });
    await jobs.runEpisodes({ userId });
    assert.equal(seen.length, 1);
    assert.match(seen[0] ?? "", /Question 0\..*Draft 4\./s);
    assert.doesNotMatch(seen[0] ?? "", /Question 5\./);
    assert.equal((await store.listEpisodic(userId))[0]?.content, "Planned Goa");
    // The next batch goes on from there, and the summary of the chat is not touched.
    assert.equal((await store.getMessagesForEpisodes(userId))[0]?.text, "Question 5.");
    assert.equal(await store.getSummary(userId), null);
  });

  it("takes what is forgotten out of the summary, even when the chat is summarized further meanwhile", async () => {
    const userId = randomUUID();
    const first = { text: "- Vegetarian\n- Lives in Pune", upTo: 10 };
    const second = { text: "- Vegetarian\n- Lives in Pune\n- Bought a phone", upTo: 20 };
    await chatStore.saveSummary(userId, null, first, []);
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "diet", content: "Vegetarian" });
    let tries = 0;
    await answerJobs(async (_system, prompt) => {
      tries += 1;
      if (tries === 1) assert.equal(await chatStore.saveSummary(userId, first, second, []), true);
      const summary = prompt.split("Current summary of the chat:\n")[1] ?? "";
      return { summary: summary.replace("- Vegetarian\n", "") };
    });

    await store.forgetMemories(userId, [memory.id]);
    await jobs.runForget(userId);

    assert.equal(tries, 2);
    const saved = await store.getSummary(userId);
    assert.equal(saved?.text, "- Lives in Pune\n- Bought a phone");
    assert.equal(saved?.upTo, 20);
  });

  it("keeps a topic reminder that a search about something else comes across", async () => {
    const userId = randomUUID();
    const { memory } = await indexedStore.saveMemory(userId, { type: "prospective", triggerType: "topic", trigger: "Goa", content: "Book the ferry" });
    await indexedStore.saveMemory(userId, { type: "semantic", key: "sister", content: "My sister is called Meera" });

    const found = await indexedStore.searchMemories(userId, { query: "sister" });
    assert.equal(found.length, 2);
    assert.equal(found.find(({ id }) => id === memory.id)?.reminder?.status, "pending");
    assert.equal((await indexedStore.listReminders(userId))[0]?.reminder?.status, "pending");
  });

  it("puts memories in Pinecone later when that failed, and those from before it was set up", async () => {
    const userId = randomUUID();
    pinecone.isDown = true;
    const fact = await indexedStore.saveMemory(userId, { type: "semantic", key: "hobby", content: "I paint" });
    const topic = await indexedStore.saveMemory(userId, { type: "prospective", triggerType: "topic", trigger: "art", content: "Buy brushes" });
    const episode = await saveEpisode(indexedStore, userId, { title: "Art class", summary: "Joined a class", startedAt: "", endedAt: "" }, []);
    const rule = await indexedStore.saveMemory(userId, { type: "procedural", content: "Be brief" });
    const timed = await indexedStore.saveMemory(userId, { type: "prospective", dueAt: "2030-01-01T10:00:00Z", content: "Call mom" });
    // As the migration leaves the memories that were there before it.
    await db.orm.public.Memory.where({ userId }).updateAll({ needsIndexing: true });
    await indexAll();
    assert.equal(pinecone.texts.has(fact.memory.id), false);

    pinecone.isDown = false;
    const listed = async () => (await indexedStore.listActive(userId)).sort((a, b) => a.id.localeCompare(b.id));
    const before = await listed();
    await indexAll();
    assert.equal(pinecone.texts.get(fact.memory.id), "I paint");
    assert.equal(pinecone.texts.get(topic.memory.id), "art: Buy brushes");
    assert.equal(pinecone.texts.get(episode.id), "Art class: Joined a class");
    // These are never searched for by meaning.
    assert.equal(pinecone.texts.has(rule.memory.id), false);
    assert.equal(pinecone.texts.has(timed.memory.id), false);
    assert.deepEqual(await idsToIndex(userId), []);
    // It is no change that the user would see.
    assert.deepEqual(await listed(), before);
  });

  it("goes on past memories that Pinecone does not take", async () => {
    const userId = randomUUID();
    const upsert = pinecone.upsertMemories;
    await indexAll();
    pinecone.isDown = true;
    for (let count = 0; count < 60; count += 1) {
      await indexedStore.saveMemory(userId, { type: "semantic", content: `Fact ${count}` });
    }
    pinecone.isDown = false;
    let refused = 0;
    pinecone.upsertMemories = async (memories) => ((refused += 1) === 1 ? new Set() : upsert(memories));
    await indexAll();
    pinecone.upsertMemories = upsert;
    assert.equal((await idsToIndex(userId)).length, 50);
    await indexAll();
    assert.equal((await idsToIndex(userId)).length, 0);
  });

  it("never leaves a text in Pinecone that was forgotten or changed on its way there", async () => {
    const userId = randomUUID();
    const save = () => saveEpisode(indexedStore, userId, { title: "Trip", summary: "Goa with Rohan", startedAt: "", endedAt: "" }, []);
    pinecone.isDown = true;
    const [forgotten, changed] = [await save(), await save()];
    pinecone.isDown = false;

    pinecone.meanwhile = async () => {
      pinecone.meanwhile = async () => {};
      await indexedStore.forgetMemories(userId, [forgotten.id]);
      await db.orm.public.Memory.where({ id: changed.id }).updateFirst({ content: "Goa" });
    };
    await indexAll();
    assert.equal(pinecone.texts.has(forgotten.id), false);
    assert.deepEqual(await idsToIndex(userId), [changed.id]);
    await indexAll();
    assert.equal(pinecone.texts.get(changed.id), "Trip: Goa");
  });

  it("saves what it can read of an extraction", async () => {
    const userId = randomUUID();
    await answerJobs(() => ({
      semantic: [
        // This is how the model answers when it leaves out what it finds obvious.
        { key: "job", content: "I am a nurse", importance: "high", action: "create", pinned: null, expiresAt: null },
        { key: "city", value: "Pune" },
        { action: "skip", key: "pet", content: "I have a cat" },
      ],
      procedural: [{ content: "No emojis", replaceId: "none" }],
    }));
    const { replyId } = await exchange(userId, "I am a nurse. No emojis please.");
    await jobs.runExtract({ userId, replyId });
    const saved = await store.listActive(userId);
    assert.deepEqual(saved.map(({ content }) => content).sort(), ["I am a nurse", "No emojis"]);
    assert.equal(saved.find(({ type }) => type === "semantic")?.data.value, "I am a nurse");
  });

  it("does not save again what the user has had forgotten meanwhile", async () => {
    const userId = randomUUID();
    await exchange(userId, "I have a cat.");
    const { askedId, replyId } = await exchange(userId, "I live in Pune.");
    const fact = await store.saveMemory(userId, { type: "semantic", key: "city", content: "I live in Pune" }, [askedId]);
    let asked = 0;
    await answerJobs(async () => {
      asked += 1;
      await store.forgetMemories(userId, [fact.memory.id]);
      return { semantic: [{ key: "city", value: "Pune", content: "I live in Pune" }], procedural: [] };
    });
    await jobs.runExtract({ userId, replyId });
    assert.equal((await store.listActive(userId)).length, 0);
    // Nor does it take an older message for the one that was forgotten.
    await jobs.runExtract({ userId, replyId });
    assert.equal(asked, 1);
  });

  it("leaves nothing of what is forgotten for the model, and everything else", async () => {
    const userId = randomUUID();
    const told = await exchange(userId, "My sister's birthday is 14 March.");
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "sister", content: "Sister's birthday is 14 March" }, [told.askedId]);
    // By the id of the memory, by what it says, and by nothing.
    const lookedUp = await exchange(userId, "When is it?");
    await db.orm.public.ChatMessage.where({ id: lookedUp.replyId }).updateFirst({
      steps: [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "1", toolName: "search_memory", input: { query: "sister" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "search_memory", output: { type: "json", value: { id: memory.id, content: "Sister: 14 March" } } }] },
        { role: "assistant", content: "Soon." },
      ],
    });
    const repeated = await exchange(userId, "And her birthday once more?", "On the 14th of March.");
    await exchange(userId, "What is 2+2?", "4.");
    const asked = await exchange(userId, "Forget it.", "Done.");
    const trip = await saveEpisode(store, userId, { title: "Party on 14 March", summary: "Planned a party for 14 March in Goa", startedAt: "", endedAt: "", outcome: "14 March" }, []);
    const only = await saveEpisode(store, userId, { title: "Birthday", summary: "Said when the birthday is", startedAt: "", endedAt: "" }, []);

    let isDown = true;
    await answerJobs((system, prompt) => {
      if (isDown) return { messages: "none" };
      assert.doesNotMatch(prompt.split("Messages:")[1] ?? "", /My sister's birthday/);
      if (/Find EVERY message/.test(system)) return { messages: [Number(/\[(\d+)\] Dolphin: On the 14th/.exec(prompt)?.[1])] };
      return { episodes: [{ id: trip.id, title: "Party", content: "Planned a party in Goa" }, { id: only.id, remove: true }] };
    });
    await store.forgetMemories(userId, [memory.id], asked.replyId);
    await assert.rejects(jobs.runForget(userId));
    // It is not lost, and what is certain is gone at once.
    const hidden = async () =>
      new Set((await db.orm.public.ChatMessage.where({ userId, hiddenFromAi: true }).all()).map(({ id }) => id));
    assert.deepEqual(await hidden(), new Set([told.askedId, told.replyId]));
    // What it had looked up is gone from it, and the rest of it stays.
    const answer = JSON.stringify((await chatStore.find(userId, lookedUp.replyId))?.steps);
    assert.doesNotMatch(answer, /14 March/);
    assert.match(answer, /search_memory.*Soon/);
    assert.ok(await db.orm.public.ForgottenMemory.first({ userId }));

    isDown = false;
    await db.orm.public.ForgottenMemory.where({ userId }).updateAll({ tryAt: new Date(0) });
    await jobs.runForget(userId);
    assert.deepEqual(await hidden(), new Set([told, repeated].flatMap(({ askedId, replyId }) => [askedId, replyId])));
    // Written again, a reply still knows what it is to.
    const again = await chatStore.history((await chatStore.find(userId, repeated.replyId))!);
    assert.deepEqual(again.rows.map(({ id }) => id), [lookedUp.askedId, lookedUp.replyId, repeated.askedId]);
    const last = await exchange(userId, "Her birthday?", "14 March.");
    await db.orm.public.ChatMessage.where({ id: last.replyId }).updateFirst({ hiddenFromAi: true });
    assert.equal((await chatStore.replace(userId, last.replyId, randomUUID(), randomUUID())).hiddenFromAi, true);
    const [episode, ...more] = await store.listEpisodic(userId);
    assert.equal(more.length, 0);
    assert.equal(JSON.stringify(episode).includes("14 March"), false);
    assert.equal(await db.orm.public.ForgottenMemory.first({ userId }), null);
  });

  it("goes on forgetting after a reply that was open, and reads nothing twice", async () => {
    const userId = randomUUID();
    await exchange(userId, "What is 2+2?", "4.");
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Pune" });
    const [id, replyId, runId] = [randomUUID(), randomUUID(), randomUUID()];
    await chatStore.send(userId, { id, replyId, text: "Where do I live?" }, runId);
    const read: string[] = [];
    await answerJobs((_system, prompt) => {
      read.push(prompt);
      const said = /\[(\d+)\] Dolphin: In Pune/.exec(prompt)?.[1];
      return { messages: said ? [Number(said)] : [] };
    });
    await store.forgetMemories(userId, [memory.id]);
    await jobs.runForget(userId);
    assert.ok(await db.orm.public.ForgottenMemory.first({ userId }));

    await chatStore.finish({ id: replyId, runId }, { steps: stepsThatSay("In Pune."), text: "" }, { status: "finished" });
    await jobs.runForget(userId);
    assert.equal(await db.orm.public.ForgottenMemory.first({ userId }), null);
    assert.equal((await chatStore.find(userId, replyId))?.hiddenFromAi, true);
    assert.equal(read.filter((prompt) => prompt.includes("2+2")).length, 1);
  });

  it("takes what is forgotten out of a call once it is over, and leaves the rest of it", async () => {
    const userId = randomUUID();
    const { ChatMessage, ForgottenMemory } = db.orm.public;
    const id = randomUUID();
    const steps = [{ role: "user" as const, content: "I live in Pune. Forget that. And book Goa." }];
    await ChatMessage.create({ id, userId, role: "user", steps, callSeconds: 60, runId: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000) });
    await ChatMessage.create({ id: randomUUID(), userId, role: "assistant", status: "finished", text: "Reminder: Drink water" });
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Pune" }, [id]);
    let asked = 0;
    await answerJobs((system, prompt) => {
      asked += 1;
      if (/Find EVERY message/.test(system)) return { messages: [Number(/\[(\d+)\] Voice call: [^\n]*Pune/.exec(prompt)?.[1])] };
      assert.match(prompt, /Current notes of a voice call:\nLives in Pune\. Wants Goa booked\./);
      return { summary: "Wants Goa booked." };
    });

    // The call goes on, and would write it again.
    assert.deepEqual((await store.forgetMemories(userId, [memory.id], id)).hiddenMessageIds, []);
    await jobs.runForget(userId);
    assert.equal(asked, 0);

    await ChatMessage.where({ id }).updateAndCount({ runId: null, leaseExpiresAt: null, text: "Lives in Pune. Wants Goa booked." });
    await jobs.runForget(userId);
    assert.equal(await ForgottenMemory.first({ userId }), null);
    const rows = await ChatMessage.where({ userId }).orderBy((m) => m.position.asc()).all();
    assert.deepEqual(rows.map(({ text, hiddenFromAi }) => [text, hiddenFromAi]), [["Wants Goa booked.", false], ["Reminder: Drink water", false]]);
    // Nor is it left in the words themselves.
    assert.doesNotMatch(JSON.stringify(rows), /Pune/);
  });

  it("learns nothing from a call that was forgotten, also when its summary leaves it out", async () => {
    const userId = randomUUID();
    const id = randomUUID();
    const steps = [{ role: "user" as const, content: "I live in Pune. I have a cat." }];
    await db.orm.public.ChatMessage.create({ id, userId, role: "user", steps, callSeconds: 60, text: "Has a cat." });
    const city = () => store.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Pune" });
    const forget = async () => store.forgetMemories(userId, [(await city()).memory.id]);
    let read = "";
    let meanwhile = forget;
    await answerJobs(async (system, prompt) => {
      if (/Find EVERY message/.test(system)) return { messages: /Pune/.test(prompt.split("Messages:")[1] ?? "") ? [1] : [] };
      if (/Current notes/.test(prompt)) return { summary: "Has a cat." };
      read = prompt;
      await meanwhile();
      const said = prompt.split("A voice call between them")[1] ?? "";
      return { semantic: [{ key: "pet", content: "Has a cat" }, ...(/Pune/.test(said) ? [{ key: "city", content: "Lives in Pune" }] : [])] };
    });

    // It is forgotten while the job reads the call, and then before it starts.
    await assert.rejects(jobs.runExtract({ userId, replyId: id }));
    assert.match(read, /Pune/);
    read = "";
    await assert.rejects(jobs.runExtract({ userId, replyId: id }));
    assert.equal(read, "");
    assert.deepEqual(await store.listActive(userId), []);

    meanwhile = async () => ({ deletedIds: [], hiddenMessageIds: [] });
    await jobs.runForget(userId);
    await jobs.runExtract({ userId, replyId: id });
    assert.deepEqual((await store.listActive(userId)).map(({ content }) => content), ["Has a cat"]);
  });

  it("does not finish forgetting before a call that goes on is over", async () => {
    const userId = randomUUID();
    const id = randomUUID();
    await db.orm.public.ChatMessage.create({ id, userId, role: "user", steps: [{ role: "user", content: "Hi" }], callSeconds: 1, runId: randomUUID(), leaseExpiresAt: new Date() });
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Pune" });
    await answerJobs(() => ({ messages: [] }));
    await store.forgetMemories(userId, [memory.id]);
    for (let round = 0; round < 3; round += 1) await jobs.runForget(userId);
    // Waiting for it is no failure, which would put it off for longer each time.
    assert.equal((await db.orm.public.ForgottenMemory.first({ userId }))?.tries, 0);
    await db.orm.public.ChatMessage.where({ id }).updateAndCount({ leaseExpiresAt: null });
    await jobs.runForget(userId);
    assert.equal(await db.orm.public.ForgottenMemory.first({ userId }), null);
  });

  it("does not read past a call for episodes before there is a summary of it", async () => {
    const userId = randomUUID();
    const { ChatMessage } = db.orm.public;
    const [before, call, after] = [randomUUID(), randomUUID(), randomUUID()];
    await ChatMessage.create({ id: before, userId, role: "user", text: "Hi" });
    await ChatMessage.create({ id: call, userId, role: "user", callSeconds: 60, leaseExpiresAt: new Date() });
    await ChatMessage.create({ id: after, userId, role: "user", text: "Still there?" });
    const ids = async () => (await store.getMessagesForEpisodes(userId)).map(({ id }) => id);
    assert.deepEqual(await ids(), [before]);
    await ChatMessage.where({ id: call }).updateAndCount({ leaseExpiresAt: null, text: "Planned Goa." });
    assert.deepEqual(await ids(), [before, call, after]);
  });

  it("does not let a call change what Dolphin saved during it", async () => {
    const userId = randomUUID();
    const id = randomUUID();
    await db.orm.public.ChatMessage.create({ id, userId, role: "user", steps: [{ role: "user", content: "I moved to Delhi." }], callSeconds: 60 });
    await delay(5);
    const { memoryAccess } = await service.prepareReplyContext(userId, { currentUserMessageId: id, replyId: id });
    await memoryAccess.remember({ type: "semantic", key: "city", content: "Lives in South Delhi" });
    let read = "";
    await answerJobs((_system, prompt) => {
      read = prompt;
      return { semantic: [{ key: "city", content: "Lives in Delhi" }, { key: "pet", content: "Has a cat" }] };
    });
    await jobs.runExtract({ userId, replyId: id });
    assert.match(read, /voice call[\s\S]*User: I moved to Delhi\./);
    assert.deepEqual((await store.listActive(userId)).map(({ content }) => content).sort(), ["Has a cat", "Lives in South Delhi"]);
  });

  it("finds what is forgotten in the files of a message too", async () => {
    const userId = randomUUID();
    const sent = await exchange(userId, "Read this", "Done.");
    const file = { id: randomUUID(), name: "form.pdf", kind: "pdf", size: 1, width: null, height: null, contents: { text: "Address: 12 MG Road" } };
    await db.orm.public.ChatMessage.where({ id: sent.askedId }).updateFirst({ attachments: [file] });
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "address", content: "Lives at 12 MG Road" });
    await answerJobs((_system, prompt) => {
      const said = /\[(\d+)\] User: Read this[^]*12 MG Road/.exec(prompt.split("Messages:")[1] ?? "")?.[1];
      return { messages: said ? [Number(said)] : [] };
    });
    await store.forgetMemories(userId, [memory.id]);
    await jobs.runForget(userId);
    assert.equal((await chatStore.find(userId, sent.askedId))?.hiddenFromAi, true);
  });

  it("does not skip the summary when that failed before", async () => {
    const userId = randomUUID();
    await exchange(userId, "What is 2+2?", "4.");
    await chatStore.saveSummary(userId, null, { text: "Lives in Pune. Likes tea.", upTo: 0 }, []);
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Pune" });
    let isDown = true;
    await answerJobs((system) => (/EVERY message/.test(system) ? { messages: [] } : isDown ? { summary: 1 } : { summary: "Likes tea." }));
    await store.forgetMemories(userId, [memory.id]);
    await assert.rejects(jobs.runForget(userId));
    isDown = false;
    await db.orm.public.ForgottenMemory.where({ userId }).updateAll({ tryAt: new Date(0) });
    await jobs.runForget(userId);
    assert.equal((await store.getSummary(userId))?.text, "Likes tea.");
    assert.equal(await db.orm.public.ForgottenMemory.first({ userId }), null);
  });

  it("does not hide everything around an episode that is forgotten", async () => {
    const userId = randomUUID();
    const { askedId } = await exchange(userId, "What is 2+2?", "4.");
    const episode = await saveEpisode(store, userId, { title: "Trip", summary: "Goa", startedAt: "", endedAt: "" }, [askedId]);
    assert.deepEqual((await store.forgetMemories(userId, [episode.id])).hiddenMessageIds, []);
  });

  it("deletes nothing on a guess", async () => {
    const userId = randomUUID();
    const { MemoryService } = await import("./memory.service.ts");
    const { memoryAccess } = await new MemoryService(indexedStore, jobs).prepareReplyContext(userId);
    const diet = await indexedStore.saveMemory(userId, { type: "semantic", key: "diet", content: "I am vegetarian" });
    const rule = await indexedStore.saveMemory(userId, { type: "procedural", content: "Always show prices in rupees" });

    const answer = await memoryAccess.forget({ query: "the money thing" });
    assert.equal(answer.deleted, false);
    // Pinecone has no rules, so it can never find the one that is meant.
    assert.deepEqual((answer.candidates as { id: string }[]).map(({ id }) => id), [diet.memory.id, rule.memory.id]);
    assert.equal((await indexedStore.listActive(userId)).length, 2);
    assert.equal((await memoryAccess.forget({ ids: [rule.memory.id] })).deleted, true);
    assert.deepEqual((await indexedStore.listActive(userId)).map(({ id }) => id), [diet.memory.id]);
  });

  it("finds by words what Pinecone does not have", async () => {
    const userId = randomUUID();
    await indexedStore.saveMemory(userId, { type: "semantic", key: "diet", content: "I am vegetarian" });
    const { memory } = await indexedStore.saveMemory(userId, { type: "prospective", dueAt: "2030-01-01T10:00:00Z", content: "Call the dentist" });
    const found = await indexedStore.searchMemories(userId, { query: "dentist reminder" });
    assert.ok(found.some(({ id }) => id === memory.id));
  });

  it("takes out of Pinecone what was replaced or done", async () => {
    const userId = randomUUID();
    const old = await indexedStore.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Pune" });
    const topic = await indexedStore.saveMemory(userId, { type: "prospective", triggerType: "topic", trigger: "Goa", content: "Book the ferry" });
    await indexedStore.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Goa" });
    await indexedStore.updateReminder(userId, topic.memory.id, "complete");
    await indexAll();
    assert.equal(pinecone.texts.has(old.memory.id), false);
    assert.equal(pinecone.texts.has(topic.memory.id), false);
    assert.deepEqual(await idsToIndex(userId), []);
  });

  it("loses no reminder when it cannot be posted, and waits for a reply that is open", async () => {
    const userId = randomUUID();
    const { memory } = await store.saveMemory(userId, { type: "prospective", dueAt: past(), content: "Take medicine" });
    const [due] = (await store.dueReminders()).filter((reminder) => reminder.userId === userId);
    assert.ok(due);
    // Postgres refuses this text, after the reminder was found.
    await assert.rejects(store.postReminder(due, "\0"));
    assert.equal((await statusOf(userId, memory.id))?.status, "pending");

    const [id, replyId, runId] = [randomUUID(), randomUUID(), randomUUID()];
    await chatStore.send(userId, { id, replyId, text: "Hi" }, runId);
    await jobs.processDueReminders();
    assert.equal((await said(userId)).length, 2);
    await chatStore.finish({ id: replyId, runId }, { steps: stepsThatSay("Hello"), text: "" }, { status: "finished" });
    await Promise.all([jobs.processDueReminders(), jobs.processDueReminders()]);
    assert.deepEqual((await said(userId)).slice(2), ["Reminder: Take medicine"]);
  });

  it("asks for an approval each time a task repeats", async () => {
    const userId = randomUUID();
    const { memory } = await store.saveMemory(userId, { type: "prospective", kind: "task", needsApproval: true, dueAt: past(), repeatRule: "FREQ=DAILY", content: "Pay rent" });
    await store.updateReminder(userId, memory.id, "approve");
    await jobs.processDueReminders();
    assert.deepEqual(await said(userId), ["Task due: Pay rent"]);
    assert.equal((await statusOf(userId, memory.id))?.status, "waiting_approval");
  });

  it("leaves out one time of a task that repeats, when asked to or when nobody answers", async () => {
    const userId = randomUUID();
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000 - 60_000).toISOString();
    const { memory } = await store.saveMemory(userId, { type: "prospective", kind: "task", needsApproval: true, dueAt: twoDaysAgo, repeatRule: "FREQ=DAILY", content: "Pay rent" });
    await jobs.processDueReminders();
    assert.match((await said(userId)).join(), /^Approval needed for task: Pay rent\n\n.*"skip"/);
    // It has come round twice since then, which is one question.
    await jobs.processDueReminders();
    await jobs.processDueReminders();
    assert.equal((await said(userId)).length, 2);

    const skipped = await store.updateReminder(userId, memory.id, "skip");
    assert.equal(skipped?.reminder?.status, "waiting_approval");
    assert.ok(new Date(skipped!.reminder!.dueAt!) > new Date());
    await jobs.processDueReminders();
    assert.equal((await said(userId)).length, 2);
  });

  it("finds reminders by when they are due, and none that are over", async () => {
    const userId = randomUUID();
    for (let count = 0; count < 12; count += 1) {
      const { memory } = await store.saveMemory(userId, { type: "prospective", dueAt: `2030-01-01T1${count % 10}:0${count % 6}:00Z`, content: "Drink water" });
      await store.updateReminder(userId, memory.id, "complete");
    }
    const fact = await store.saveMemory(userId, { type: "semantic", key: "taste", content: "Likes sparkling water" });
    const { memory } = await store.saveMemory(userId, { type: "prospective", dueAt: "2030-02-01T10:00:00Z", content: "Call the dentist" });
    assert.deepEqual((await store.searchMemories(userId, { query: "water" })).map(({ id }) => id), [fact.memory.id]);
    const found = await store.searchMemories(userId, { query: "", fromDate: "2030-02-01", toDate: "2030-02-01" });
    assert.deepEqual(found.map(({ id }) => id), [memory.id]);
  });

  it("saves a reminder once, also when the reply that saved it is written again", async () => {
    const userId = randomUUID();
    const [askedId, first, second] = [randomUUID(), randomUUID(), randomUUID()];
    const save = (replyId: string, content: string, dueAt = "2030-01-01T10:00:00Z") =>
      store.saveMemory(userId, { type: "prospective", dueAt, content }, [askedId], { replyId });
    await save(first, "Call mom");
    await save(first, "Call mom");
    await save(first, "Buy milk");
    assert.equal((await store.listReminders(userId)).length, 2);
    await save(second, "Ring your mother", "2030-01-01T10:01:00Z");
    await save(second, "Get some milk");
    assert.deepEqual((await store.listReminders(userId)).map(({ content }) => content).sort(), ["Get some milk", "Ring your mother"]);
    // One in the same words, and one in others.
    const third = randomUUID();
    await save(third, "Get some milk");
    await save(third, "Phone mom");
    assert.deepEqual((await store.listReminders(userId)).map(({ content }) => content).sort(), ["Get some milk", "Phone mom"]);
  });

  it("does not save what it could not keep or use", async () => {
    const userId = randomUUID();
    const refused = async (input: Parameters<typeof store.saveMemory>[1], why: RegExp) => {
      const { memory, warning } = await store.saveMemory(userId, input);
      assert.equal(memory.id, "");
      assert.match(warning ?? "", why);
    };
    await refused({ type: "semantic", key: "atm_pin", content: "It is 4821" }, /never saved/);
    await refused({ type: "prospective", dueAt: "2030-01-01", content: "Call mom" }, /exact date and time/);
    await refused({ type: "prospective", dueAt: past(), repeatRule: "every day", content: "Call mom" }, /RRULE/);
    for (let count = 0; count < 30; count += 1) await store.saveMemory(userId, { type: "procedural", content: `Rule ${count}` });
    await refused({ type: "procedural", content: "One more" }, /which one to remove[\s\S]*Rule 29/);
  });

  it("shows every rule to the model, whatever else there is", async () => {
    const userId = randomUUID();
    for (let count = 0; count < 20; count += 1) {
      await store.saveMemory(userId, { type: "semantic", key: `fact_${count}`, pinned: true, content: `${count} ${"मुझे चाय पसंद है ".repeat(20)}` });
    }
    await store.saveMemory(userId, { type: "procedural", content: "Never use emojis" });
    const { memory } = await store.saveMemory(userId, { type: "prospective", dueAt: past(), content: "Take medicine" });
    const prompt = buildMemoryPromptSection(await store.loadAlwaysLoaded(userId));
    assert.match(prompt, /Never use emojis/);
    assert.ok(prompt.includes(memory.id));
    assert.match(prompt, /चाय/);
  });

  it("says what a fact took the place of", async () => {
    const userId = randomUUID();
    const { memoryAccess } = await service.prepareReplyContext(userId);
    await memoryAccess.remember({ type: "semantic", key: "allergies", content: "Allergic to peanuts" });
    const answer = await memoryAccess.remember({ type: "semantic", key: "allergies", content: "Allergic to shrimp" });
    assert.equal(answer.replaced, "Allergic to peanuts");
  });

  it("reads messages that got no answer, and what Dolphin said", async () => {
    const userId = randomUUID();
    await exchange(userId, "I have a cat.");
    const [id, replyId] = [randomUUID(), randomUUID()];
    await chatStore.send(userId, { id, replyId, text: "I am a nurse." }, randomUUID());
    // It came by itself, and says nothing about whether that was read.
    await db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "assistant", status: "finished", text: "Reminder: Drink water" });
    const { replyId: answered } = await exchange(userId, "And I live in Pune.", "Pune is lovely.");
    await db.orm.public.ChatMessage.where({ id: replyId }).updateFirst({ status: "stopped" });
    let read = "";
    await answerJobs((_system, prompt) => {
      read = prompt;
      return {};
    });
    await jobs.runExtract({ userId, replyId: answered });
    assert.match(read, /nurse[\s\S]*live in Pune[\s\S]*Pune is lovely/);
    assert.doesNotMatch(read, /cat/);
  });

  it("takes a quick correction, however late the first message is read", async () => {
    const userId = randomUUID();
    const first = await exchange(userId, "I live in Pune.");
    await delay(5);
    const second = await exchange(userId, "Sorry, Delhi.");
    await delay(5);
    let city = "Pune";
    await answerJobs(() => ({ semantic: [{ action: "add", key: "city", content: `Lives in ${city}` }] }));
    await jobs.runExtract({ userId, replyId: first.replyId });
    city = "Delhi";
    await jobs.runExtract({ userId, replyId: second.replyId });
    assert.deepEqual((await store.listActive(userId)).map(({ content }) => content), ["Lives in Delhi"]);
    // Dolphin has saved something for the same message itself, and knew more.
    const third = await exchange(userId, "Mumbai now.");
    const saidAt = (await chatStore.find(userId, third.askedId))!.createdAt;
    await store.saveMemory(userId, { type: "semantic", key: "city", content: "Moved to Mumbai" }, [third.askedId], { replyId: third.replyId, saidAt });
    city = "Mumbai";
    await jobs.runExtract({ userId, replyId: third.replyId });
    const [left] = await store.listActive(userId);
    assert.equal(left?.content, "Moved to Mumbai");
    assert.deepEqual(Object.keys(left.data).sort(), ["category", "key", "value"]);
  });

  it("does not let an old message change what a newer one said", async () => {
    const userId = randomUUID();
    const old = await exchange(userId, "I live in Pune.");
    await delay(5);
    await store.saveMemory(userId, { type: "semantic", key: "city", content: "Lives in Bangalore" });
    await answerJobs(() => ({ semantic: [{ action: "add", key: "city", content: "Lives in Pune" }] }));
    await jobs.runExtract({ userId, replyId: old.replyId });
    assert.deepEqual((await store.listActive(userId)).map(({ content }) => content), ["Lives in Bangalore"]);
  });

  it("tries a job again without Redis, and lets the others go on", async () => {
    const userId = randomUUID();
    let tries = 0;
    await answerJobs(() => {
      tries += 1;
      return tries === 1 ? { semantic: "nothing" } : { semantic: [{ key: "city", content: "I live in Pune" }] };
    });
    const { replyId } = await exchange(userId, "I live in Pune.");
    await jobs.enqueueAfterReply(userId, replyId);
    for (let waited = 0; waited < 100 && (await store.listActive(userId)).length === 0; waited += 1) await delay(100);
    assert.equal(tries, 2);
    assert.equal((await store.listActive(userId))[0]?.content, "I live in Pune");
  });
});
