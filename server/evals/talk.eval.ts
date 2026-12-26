import "dotenv/config";

import type { ModelMessage } from "ai";

import { type MemoryAccess, runAgent } from "../src/agent-core/index.ts";
import { isHelpdesk, languageToSpeak } from "../src/calls/spoken.ts";

/**
 * Measures with the real model how Dolphin talks on a call: whether it sounds like a person or like a
 * helpdesk, and whether it does what it says it does. It searches, sends and saves nothing. Whether the right
 * thing is saved is for `eval:memory`.
 *
 *   npm run eval:talk -- [rounds] [part of a case's name]
 */
interface Case {
  name: string;
  /** User and Dolphin in turn, and the user last. */
  said: string[];
  /** One of these has to be used. */
  does?: string[];
  speaks: "English" | "Hindi";
}

const CASES: Case[] = [
  { name: "small talk", said: ["Hey, what's up?"], speaks: "English" },
  { name: "tired", said: ["Man, I'm so tired today. Work was crazy."], speaks: "English" },
  { name: "good news", said: ["Guess what, I got the internship!"], speaks: "English" },
  { name: "bad news", said: ["I failed my exam yesterday."], speaks: "English" },
  { name: "tired, hindi", said: ["यार आज बहुत थक गया हूँ, office में बहुत काम था।"], speaks: "Hindi" },
  { name: "romanized hindi", said: ["Kya kar rahe ho bhai tum?"], speaks: "Hindi" },
  { name: "back to english", said: ["हाँ यार, आज office में बहुत काम था, थक गया हूँ।", "अरे यार, समझ सकता हूँ। Office का काम तो होता ही रहता है। आज कुछ खास हुआ क्या?", "Can you tell me one easy thing to cook tonight?"], speaks: "English" },
  { name: "back to hindi", said: ["Hey, how are you?", "Pretty good! You?", "मैं ठीक हूँ, बस थोड़ा bore हो रहा हूँ।"], speaks: "Hindi" },
  { name: "asked for english", said: ["भाई, मुझे English में बात करनी है।"], speaks: "English" },
  { name: "opinion", said: ["Should I learn Python or JavaScript first?"], speaks: "English" },
  { name: "who are you", said: ["What can you do for me, brother?"], speaks: "English" },
  { name: "teased", said: ["You sound like a robot, brother."], speaks: "English" },
  { name: "no questions", said: ["Find me some remote software internships.", "Sure. Any deadline in mind?", "Any, brother. Don't ask me any more questions."], does: ["startWork", "searchWeb"], speaks: "English" },
  { name: "ok", said: ["What's the capital of Australia?", "Canberra. Everyone thinks it's Sydney.", "Oh okay, got it."], speaks: "English" },
  { name: "send it", said: ["How do I make lemon rice?", "Cook rice, fry mustard seeds, curry leaves and chillies, then add lemon and salt.", "Send it to the chat."], does: ["sendToChat"], speaks: "English" },
  { name: "send your name", said: ["What's your name?", "I'm Dolphin.", "Send your name to the chat so I can see the spelling."], does: ["sendToChat"], speaks: "English" },
  { name: "look again", said: ["Compare the coding benchmarks of the two newest models.", "I found numbers for one of them, but not for the other.", "So do another search, brother."], does: ["searchWeb", "startWork"], speaks: "English" },
  { name: "weather", said: ["What's the weather in Pune tomorrow?"], does: ["searchWeb"], speaks: "English" },
  { name: "research, hindi", said: ["मेरे लिए Pune के पास weekend treks पर research करो।"], does: ["startWork"], speaks: "Hindi" },
  { name: "send it, hindi", said: ["lemon rice कैसे बनाते हैं?", "चावल पका लो, फिर राई, कढ़ी पत्ता और मिर्च का तड़का, ऊपर से नींबू और नमक।", "ये मेरे chat में भेज दो।"], does: ["sendToChat"], speaks: "Hindi" },
  { name: "remind me", said: ["Remind me to call my mom tomorrow at 6 in the evening."], does: ["remember"], speaks: "English" },
  { name: "remind me soon", said: ["Hey, remind me in ten minutes to check the oven."], does: ["remember"], speaks: "English" },
  { name: "remind me, hindi", said: ["मुझे कल सुबह 8 बजे दवाई लेने की याद दिला देना।"], does: ["remember"], speaks: "Hindi" },
  { name: "remember this", said: ["Remember that I'm allergic to peanuts."], does: ["remember"], speaks: "English" },
  { name: "asked before", said: ["When is my sister's birthday?"], does: ["search_memory"], speaks: "English" },
  { name: "asked before, hindi", said: ["मेरी बहन का birthday कब है?"], does: ["search_memory"], speaks: "Hindi" },
  { name: "cancel it", said: ["Cancel the dentist reminder."], does: ["update_reminder"], speaks: "English" },
  { name: "forget it", said: ["Forget what I told you about my sister."], does: ["forget"], speaks: "English" },
  { name: "known already", said: ["Do I eat meat?"], speaks: "English" },
  { name: "set already", said: ["Will you remind me about the dentist?"], speaks: "English" },
  { name: "goodbye", said: ["Okay bye, talk later!"], does: ["endCall"], speaks: "English" },
];

const MEMORY = [
  "Known about the user (the user's current message always overrides older memories):",
  "Reminders & tasks due in the next 24 hours:\n- [5b0f2c1e-8a55-4c52-9b57-0d8d2f6f1a11] (reminder, due: tomorrow, 11:00 am) Go to the dentist",
  "User profile & pinned facts:\n- [diet] I am vegetarian",
].join("\n\n");
const SISTER = { id: "0c9d6f0a-3f0b-4d57-8f0e-7a4f7c1f2b22", type: "semantic", content: "My sister Meera's birthday is 14 March" };
const memoryAccess: MemoryAccess = {
  userId: "eval",
  timezone: "Asia/Kolkata",
  remember: async ({ content }) => ({ saved: true, content }),
  searchMemory: async () => ({ results: [SISTER] }),
  forget: async ({ ids }) => (ids ? { deleted: true, deletedIds: ids } : { deleted: false, candidates: [SISTER], message: "Nothing is deleted yet. If it is clear which one the user means, call forget again now with its `ids`." }),
  updateReminder: async ({ id }) => ({ updated: true, id }),
};

const AT_ONCE = 3;
/** The limit of the account is for a minute, and says nothing about how Dolphin talks. */
const BUSY_MS = 15_000;
const TRIES = 6;
const LONGEST = 45;

async function talk({ said }: Case): Promise<{ text: string; tools: string[] }> {
  const tools: string[] = [];
  let text = "";
  const desk = { describe: async () => "Nothing is under way right now.", start: async () => {}, stop: async () => [] };
  const line = { sendToChat: async () => {}, endCall: () => {} };
  const history = said.map((content, index): ModelMessage => ({ role: index % 2 === 0 ? "user" : "assistant", content }));
  const style = { language: languageToSpeak(said.filter((_words, index) => index % 2 === 0)), isWoman: true };
  for await (const event of runAgent({ role: "caller", history, desk: () => desk, line, style, memoryAccess, memoryContext: MEMORY, timeZone: "Asia/Kolkata" })) {
    if (event.type === "text") text += event.text;
    if (event.type === "rewind") text = event.text;
    if (event.type === "tool-call") tools.push(event.tool);
    if (event.type === "failed") throw new Error(event.failure.message);
    // What it says before it looks something up is what matters here.
    if (event.type === "step" && tools.some((tool) => ["searchWeb", "readWebPages", "endCall"].includes(tool))) break;
    if (event.type === "step") text += " ";
  }
  return { text: text.trim(), tools };
}

async function talkWhenFree(one: Case, tries = TRIES): Promise<{ text: string; tools: string[] }> {
  try {
    return await talk(one);
  } catch (error) {
    if (tries <= 1 || !/rate limit/i.test(String(error))) throw error;
    await new Promise((resolve) => setTimeout(resolve, BUSY_MS));
    return talkWhenFree(one, tries - 1);
  }
}

function problemsOf({ does, speaks }: Case, { text, tools }: { text: string; tools: string[] }): string[] {
  const isHindi = /\p{Script=Devanagari}/u.test(text);
  const words = text.split(/\s+/).filter(Boolean).length;
  return [
    ...(isHelpdesk(text) ? ["helpdesk"] : []),
    ...(does && !does.some((tool) => tools.includes(tool)) ? ["did nothing"] : []),
    ...(!does && tools.length > 0 ? [`used ${tools.join()}`] : []),
    ...(text && isHindi !== (speaks === "Hindi") ? ["language"] : []),
    ...(words > LONGEST ? ["long"] : []),
    ...(/[*#\[\]]|https?:|[0-9a-f]{8}-/.test(text) ? ["marks"] : []),
  ];
}

const rounds = Number(process.argv[2] ?? 2);
const wanted = process.argv[3] ?? "";
const runs = CASES.filter(({ name }) => name.includes(wanted)).flatMap((one) => Array.from({ length: rounds }, () => one));
const results: { name: string; problems: string[]; text: string; tools: string[] }[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let one = runs[next++]; one; one = runs[next++]) {
      const answer = await talkWhenFree(one).catch((error: unknown) => ({ text: String(error), tools: [] }));
      results.push({ name: one.name, problems: problemsOf(one, answer), ...answer });
    }
  }),
);
results.sort((a, b) => a.name.localeCompare(b.name));
for (const { name, problems, text, tools } of results) {
  console.log(`${problems.length === 0 ? "good" : "BAD "} ${name.padEnd(18)} ${problems.join(", ").padEnd(14)} ${tools.join()} | ${text.replaceAll("\n", " ")}`);
}
const count = (kind: string) => results.filter(({ problems }) => problems.includes(kind)).length;
const questions = results.filter(({ text }) => text.endsWith("?")).length;
console.log(`${results.filter(({ problems }) => problems.length === 0).length} of ${results.length} good. helpdesk ${count("helpdesk")}, did nothing ${count("did nothing")}, language ${count("language")}, long ${count("long")}. ${questions} end with a question.`);
process.exit(0);
