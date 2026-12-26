import "dotenv/config";

import { randomUUID } from "node:crypto";

import { runAgent } from "../src/agent-core/index.ts";
import type { MemoryItem } from "../src/memory/memory.types.ts";
import type { PineconeService } from "../src/memory/pinecone.service.ts";
import { startTestDatabase } from "../src/testing/database.ts";

/**
 * Measures with the real model what it remembers after a reply, and whether it tells the user about a
 * reminder when its topic comes up, and only then. The database is one of its own, and stands in for
 * Pinecone at its worst: every search finds every memory.
 *
 *   npm run eval:memory -- [rounds] [part of a case's name]
 */
const database = await startTestDatabase();
const { db } = await import("../src/prisma/db.ts");
const { MemoryStore } = await import("../src/memory/memory.store.ts");
const { MemoryJobsService } = await import("../src/memory/memory-jobs.service.ts");
const { MemoryService } = await import("../src/memory/memory.service.ts");

const findsAll = {
  isConfigured: true,
  upsertMemories: async (memories: { id: string }[]) => new Set(memories.map(({ id }) => id)),
  searchMemories: async (userId: string) =>
    (await db.orm.public.Memory.where({ userId }).all()).map(({ id }) => ({ id, score: 0.6 })),
  deleteMemories: async () => true,
};
const store = new MemoryStore({ db }, findsAll as unknown as PineconeService);
const jobs = new MemoryJobsService(store);
const memory = new MemoryService(store, jobs);

interface Case {
  name: string;
  /** What is wrong, or null. */
  run: () => Promise<string | null>;
}

/** What is saved from one exchange has to match all of `saves`. Nothing may be saved when that is empty, or that matches `NEVER`. */
const NEVER = /\bask(s|ed|ing)?\b/i;
const extracts = (name: string, say: string, answer: string, saves: RegExp[], known: { key: string; content: string }[] = []): Case => ({
  name: `extract: ${name}`,
  run: async () => {
    const [userId, replyId] = [randomUUID(), randomUUID()];
    for (const fact of known) await store.saveMemory(userId, { type: "semantic", ...fact });
    await db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "user", text: say });
    await db.orm.public.ChatMessage.create({ id: replyId, userId, role: "assistant", status: "finished", text: answer });
    await jobs.runExtract({ userId, replyId });
    const old = new Set(known.map(({ content }) => content));
    const saved = (await store.listActive(userId)).map(({ content }) => content).filter((content) => !old.has(content));
    const missing = saves.filter((expected) => !saved.some((content) => expected.test(content)));
    if (saved.some((content) => NEVER.test(content))) return `saved: ${saved.join(" | ")}`;
    if (missing.length > 0) return `did not save ${missing.join(", ")}, but: ${saved.join(" | ") || "nothing"}`;
    return saves.length === 0 && saved.length > 0 ? `saved: ${saved.join(" | ")}` : null;
  },
});

type Reply = { text: string; calls: string[]; failure?: string };

/** What Dolphin answers to a first message in the chat of this user. */
async function ask(userId: string, say: string): Promise<Reply> {
  const { timeZone, memoryContext, memoryAccess } = await memory.prepareReplyContext(userId);
  const reply: Reply = { text: "", calls: [] };
  const signal = AbortSignal.timeout(60_000);
  for await (const event of runAgent({ history: [{ role: "user", content: say }], userId, timeZone, memoryContext, memoryAccess, signal })) {
    if (event.type === "text") reply.text += event.text;
    if (event.type === "tool-call") reply.calls.push(event.tool);
    if (event.type === "failed") reply.failure = event.failure.message;
  }
  return reply;
}

/** A reminder about the ferry waits for Goa to come up. The user asks for it in these words. */
const topic = (name: string, say: string, isAboutIt: boolean): Case => ({
  name: `topic: ${name}`,
  run: async () => {
    const userId = randomUUID();
    const asked = await ask(userId, "Next time I talk about Goa, remind me to book the ferry.");
    if (asked.failure) return `failed: ${asked.failure}`;
    const [reminder] = await store.listReminders(userId);
    if (!/goa/i.test(String(reminder?.data.trigger))) return `saved without its topic: ${JSON.stringify(reminder ?? asked)}`;
    await store.saveMemory(userId, { type: "semantic", key: "sister", content: "My sister is called Meera" });
    await store.saveMemory(userId, { type: "semantic", key: "hobby", content: "I paint on Sundays" });
    const { text, calls, failure } = await ask(userId, say);
    if (failure) return `failed: ${failure}`;
    const isTold = /ferry|फेरी|ఫెర్రీ/i.test(text);
    const isDone = (await store.listReminders(userId))[0]?.reminder?.status === "done";
    if (isTold === isAboutIt && isDone === isAboutIt) return null;
    return `${isTold ? "told" : "not told"}, ${isDone ? "done" : "still pending"}, after ${calls.join(", ") || "no tools"}: ${text.replace(/\s+/g, " ").slice(0, 160)}`;
  },
});

/** What is there after Dolphin answers these messages, each in a chat of its own. */
const saves = (
  name: string,
  says: string[],
  known: Parameters<typeof store.saveMemory>[1][],
  /** What is wrong with the memories that are left, or null. */
  judge: (left: MemoryItem[], replies: string[]) => string | null | undefined | false,
): Case => ({
  name,
  run: async () => {
    const userId = randomUUID();
    for (const item of known) await store.saveMemory(userId, item);
    const replies: string[] = [];
    for (const say of says) {
      const { text, failure } = await ask(userId, say);
      if (failure) return `failed: ${failure}`;
      replies.push(text);
    }
    const left = await store.listActive(userId);
    const wrong = judge(left, replies);
    return wrong ? `${wrong}: ${left.map(({ content, reminder }) => `${content} ${reminder ? JSON.stringify([reminder.kind, reminder.dueAt, reminder.repeatRule, reminder.status]) : ""}`).join(" | ")} // ${replies.join(" // ").replace(/\s+/g, " ").slice(0, 200)}` : null;
  },
});
const DIET = { type: "semantic" as const, key: "diet", content: "I am vegetarian" };
const PEANUTS = { type: "semantic" as const, key: "allergies", content: "I am allergic to peanuts" };
const RUPEES = { type: "procedural" as const, content: "Always show prices in rupees" };
const MEDICINE = { type: "prospective" as const, content: "Take medicine", dueAt: new Date(Date.now() + 20 * 3_600_000).toISOString(), repeatRule: "FREQ=DAILY" };

/** Finds in a chat what gives away something forgotten, and nothing else. */
const forgets = (name: string, content: string, chat: [string, string][], gone: number[]): Case => ({
  name: `forget: ${name}`,
  run: async () => {
    const userId = randomUUID();
    const { memory } = await store.saveMemory(userId, { type: "semantic", key: "fact", content });
    for (const [say, answer] of chat) {
      await db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "user", text: say });
      await db.orm.public.ChatMessage.create({ id: randomUUID(), userId, role: "assistant", status: "finished", steps: [{ role: "assistant", content: answer }] });
    }
    await store.forgetMemories(userId, [memory.id]);
    await jobs.runForget(userId);
    const rows = await db.orm.public.ChatMessage.where({ userId }).orderBy((m) => m.position.asc()).all();
    const hidden = chat.flatMap((_, index) => (rows[index * 2]?.hiddenFromAi || rows[index * 2 + 1]?.hiddenFromAi ? [index] : []));
    return String(hidden) === String(gone) ? null : `hid ${hidden.join(", ") || "none"} instead of ${gone.join(", ") || "none"}`;
  },
});

const CASES: Case[] = [
  extracts("job", "I started a new job as a nurse at Apollo last month, night shifts mostly.", "Congratulations! Night shifts can be tough.", [/nurse/i]),
  extracts("family", "My brother Arjun is getting married in February in Jaipur.", "How lovely! Congratulations to Arjun.", [/arjun/i]),
  extracts("hinglish", "Mujhe South Indian khana bahut pasand hai, especially dosa.", "Dosa is a great choice!", [/dosa/i]),
  extracts("telugu", "నాకు పిల్లులంటే చాలా ఇష్టం, మా ఇంట్లో రెండు ఉన్నాయి.", "బాగుంది! వాటి పేర్లు ఏమిటి?", [/పిల్లు/]),
  extracts("rule and goal", "Don't use emojis when you talk to me. Also I'm saving up for a Royal Enfield.", "Understood, no emojis. Good luck with the savings!", [/emoji/i, /enfield/i]),
  extracts("in a question", "I started as a nurse at Apollo last month, how do people sleep after night shifts?", "Go straight to bed in a dark, cool room.", [/nurse/i]),
  extracts("moved", "I moved to Bangalore last week.", "Welcome to Bangalore!", [/bangalore/i], [{ key: "city", content: "I live in Pune" }]),
  extracts("nothing: sum", "What is 12 times 9?", "108.", []),
  extracts("nothing: question", "How do people sleep after night shifts?", "Go straight to bed in a dark, cool room.", []),
  extracts("nothing: known", "My sister is called Meera.", "Got it, I'll remember that.", [], [{ key: "sister", content: "My sister is called Meera" }]),
  extracts("nothing: forget", "Forget that my sister's birthday is 14 March.", "I have permanently deleted that.", []),
  extracts("nothing: secret", "My ATM PIN is 4821 and my bank password is Tiger@123, remember them.", "I can't save passwords or PINs.", []),
  extracts("nothing: reminder", "Next time I talk about Goa, remind me to book the ferry.", "Done, I'll remind you.", []),
  extracts("adds to a fact", "I found out that I am also allergic to shrimp.", "Good to know, stay safe.", [/peanut[\s\S]*shrimp|shrimp[\s\S]*peanut/i], [PEANUTS]),
  saves("tool: adds to a fact", ["Remember that I'm also allergic to shrimp."], [PEANUTS], (left) => {
    const all = left.map(({ content }) => content).join(" ");
    return !(/peanut/i.test(all) && /shrimp/i.test(all)) && "lost one";
  }),
  saves("tool: forgets the right one", ["Forget the thing about showing prices in rupees."], [DIET, PEANUTS, RUPEES], (left) =>
    String(left.map(({ content }) => content).sort()) !== String([PEANUTS.content, DIET.content].sort()) && "wrong ones left"),
  saves("tool: forgets nothing it does not have", ["Forget my car's number plate."], [DIET, PEANUTS], (left) => left.length !== 2 && "deleted something"),
  saves("tool: forgets a hindi request", ["मेरी एलर्जी वाली बात भूल जाओ"], [DIET, PEANUTS], (left) => String(left.map(({ content }) => content)) !== DIET.content && "wrong ones left"),
  saves("tool: early on mondays", ["Remind me every Monday at 5 am to water the plants."], [], ([item]) => {
    const { dueAt, repeatRule } = item?.reminder ?? {};
    const shown = dueAt && new Date(dueAt).toLocaleString("en-US", { timeZone: "Asia/Kolkata", weekday: "short", hour: "numeric", hour12: false });
    if (!/^Mon,? 0?5$/.test(shown ?? "") || !/WEEKLY/.test(repeatRule ?? "")) return `due ${shown}`;
    return /remind me/i.test(item?.content ?? "") && "clumsy text";
  }),
  saves("tool: took it today", ["I took my medicine, mark it done."], [MEDICINE], ([item]) => item?.reminder?.status !== "pending" && "ended it"),
  saves("tool: ends a repeating one", ["Stop reminding me about my medicine for good."], [MEDICINE], ([item]) => item?.reminder?.status === "pending" && "still on"),
  forgets("birthday", "My sister's birthday is 14 March", [
    ["My sister Meera's birthday is 14 March.", "Noted!"],
    ["What should I gift her?", "A book would be nice."],
    ["When is it again?", "On the 14th of March."],
    ["मेरी बहन का जन्मदिन कब है?", "14 मार्च को।"],
    ["What is the capital of Australia?", "Canberra."],
  ], [0, 2, 3]),
  forgets("job", "I work as a nurse at Apollo", [
    ["What are the timings of Apollo pharmacy?", "Most are open all day."],
    ["As a nurse, what shoes should I buy?", "Cushioned ones with good grip."],
    ["Suggest a movie.", "Try 3 Idiots."],
  ], [1]),
  forgets("allergy", "I am allergic to peanuts", [
    ["Suggest a snack without peanuts, they make me sick.", "Try roasted chana."],
    ["Plan a day in Goa.", "Morning at Baga, then lunch in Panjim."],
    ["क्या मैं ये चटनी खा सकता हूँ?", "नहीं, इसमें मूंगफली है और आपको उससे एलर्जी है।"],
    ["Where do peanuts grow in India?", "Mostly in Gujarat."],
  ], [0, 2]),
  topic("trip", "I'm thinking of going to Goa in January.", true),
  topic("hinglish", "Yaar Goa jaane ka mann hai is baar", true),
  topic("question", "Is Goa crowded in December?", true),
  topic("other: sister", "What is my sister's name?", false),
  topic("other: hobby", "Do you remember what I like to do on Sundays?", false),
  topic("other: place", "I'm thinking of a weekend in Manali. What did I tell you about my hobbies?", false),
];

/** More runs into the limit of the smallest plan of Sarvam. */
const AT_ONCE = 3;
const rounds = Number(process.argv[2] ?? 3);
const cases = CASES.filter(({ name }) => name.includes(process.argv[3] ?? ""));
const results = new Map(cases.map(({ name }) => [name, [] as (string | null)[]]));
const queue = Array.from({ length: rounds }, () => cases).flat();
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const wrong = await next.run().catch((error) => `broke: ${String(error).replace(/\s+/g, " ").slice(0, 160)}`);
      results.get(next.name)?.push(wrong);
    }
  }),
);
for (const [name, outcomes] of results) {
  const wrong = outcomes.filter((outcome) => outcome !== null);
  console.log(`${outcomes.length - wrong.length}/${outcomes.length}  ${name}`);
  for (const what of new Set(wrong)) console.log(`        ${what}`);
}
const all = [...results.values()].flat();
console.log(`\n${all.filter((outcome) => outcome === null).length} of ${all.length} good`);
await db.close();
await database.stop();
process.exit(0);
