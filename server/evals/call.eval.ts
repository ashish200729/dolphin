import "dotenv/config";

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { WebSocket } from "ws";

/**
 * Calls Dolphin the way the app does, with a real voice, and says when each answer began. It needs a server
 * that `.agents/skills/verify-dolphin/scripts/up.sh` has started, and costs a few rupees.
 *
 *   npm run eval:call -- [part of a flow's name]
 */
type Act =
  /** Speaks once Dolphin is done, and waits for the answer. */
  | { say: string; lang?: string }
  /** Speaks this long after Dolphin has begun to answer. */
  | { cutIn: string; afterMs: number; lang?: string }
  | { wait: number }
  /** Until something new is in the chat, for at most two minutes. */
  | { waitForChat: true }
  /** Until this much is remembered, for at most 40 seconds. */
  | { waitForMemory: number }
  | { drop: number }
  | { hangUp: true };

const FLOWS: Record<string, Act[]> = {
  talk: [
    { say: "हाँ यार, आज office में बहुत काम था, थक गया हूँ" },
    { say: "Can you tell me one easy thing to cook tonight?", lang: "en-IN" },
    { say: "अच्छा ठीक है, अब call रखता हूँ, bye" },
  ],
  weather: [{ say: "कल Pune में मौसम कैसा रहेगा?" }, { say: "और रात को ठंड होगी क्या?" }, { hangUp: true }],
  cutIn: [
    { say: "मुझे समझाओ कि black hole कैसे बनता है, थोड़ा detail में" },
    { cutIn: "हम्म", afterMs: 1_500 },
    { cutIn: "रुको रुको, पहले ये बताओ कि star कितने साल जीता है", afterMs: 3_000 },
    { hangUp: true },
  ],
  research: [
    { say: "मेरे लिए Pune के पास weekend treks पर research करो और chat में भेज दो" },
    { say: "ठीक है, तब तक एक joke सुनाओ" },
    { waitForChat: true },
    { wait: 12_000 },
    { hangUp: true },
  ],
  note: [
    { say: "Please send me a simple recipe for lemon rice in the chat.", lang: "en-IN" },
    { waitForChat: true },
    { say: "Thanks, bye bye, you can hang up now.", lang: "en-IN" },
    { wait: 6_000 },
  ],
  remembers: [
    { say: "Hey, can you remind me in one minute to drink some water?", lang: "en-IN" },
    { say: "And please remember that I am allergic to peanuts.", lang: "en-IN" },
    { waitForChat: true },
    { wait: 6_000 },
    { say: "Thanks! By the way, I moved to Pune last week. What am I allergic to?", lang: "en-IN" },
    { hangUp: true },
    { waitForMemory: 3 },
  ],
  lost: [{ say: "मेरा नाम Rohan है, याद रखना" }, { drop: 4_000 }, { say: "मेरा नाम क्या है?" }, { hangUp: true }],
};

// `server/.env` has the PORT of the developer's own server.
const PORT = Number(process.env.CALL_PORT ?? 3111);
const API = `http://127.0.0.1:${PORT}`;
const RATE = 16_000;
const CHUNK_MS = 40;
const session = (await (await fetch(`http://127.0.0.1:${PORT + 1}`)).json()) as { access_token: string };
const wanted = process.argv[2] ?? "";

function voiceOf(text: string, language: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = new WebSocket("wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true", {
      headers: { "api-subscription-key": process.env.LLM_API_KEY },
    });
    socket.on("error", reject);
    socket.on("open", () => {
      socket.send(JSON.stringify({ type: "config", data: { language_code: language, speaker: "simran_enhi_customer", output_audio_codec: "linear16", speech_sample_rate: RATE } }));
      socket.send(JSON.stringify({ type: "text", data: { text } }));
      socket.send(JSON.stringify({ type: "flush" }));
    });
    socket.on("message", (data) => {
      const { type, data: part } = JSON.parse(String(data));
      if (type === "audio") chunks.push(Buffer.from(part.audio, "base64"));
      if (type === "event") {
        socket.close();
        resolve(Buffer.concat(chunks));
      }
      if (type === "error") reject(new Error(part.message));
    });
  });
}

async function call(name: string, acts: Act[]): Promise<number[]> {
  const callId = randomUUID();
  const token = ((await (await fetch(`http://127.0.0.1:${PORT + 1}`)).json()) as typeof session).access_token;
  const headers = { authorization: `Bearer ${token}` };
  const messages = async () =>
    ((await (await fetch(`${API}/chat/messages`, { headers })).json()) as { messages: { role: string; text: string; call?: object }[] }).messages;
  const memories = async () =>
    ((await (await fetch(`${API}/memory`, { headers })).json()) as { memories: { type: string; content: string; reminder?: { status: string } }[] }).memories;
  const voices = new Map<string, Buffer>();
  for (const act of acts) {
    const text = "say" in act ? act.say : "cutIn" in act ? act.cutIn : null;
    if (text) voices.set(text, await voiceOf(text, ("lang" in act && act.lang) || "hi-IN"));
  }

  const began = Date.now();
  const log = (line: string) => console.log(`  ${name} ${((Date.now() - began) / 1000).toFixed(1).padStart(5)}  ${line}`);
  let state = "connecting";
  let playsUntil = 0;
  let heldFor: number | null = null;
  let stoppedTalkingAt = 0;
  let isOver = false;
  let captions = "";
  let chats = 0;
  const waits: number[] = [];
  /** What the microphone picks up. Without a voice it is a quiet room. */
  let queue = Buffer.alloc(0);
  let socket: WebSocket;

  const connect = () =>
    new Promise<void>((resolve, reject) => {
      socket = new WebSocket(`ws://127.0.0.1:${PORT}/calls`);
      socket.on("error", reject);
      socket.on("open", () => socket.send(JSON.stringify({ type: "start", token, callId, hasCaptions: true })));
      socket.on("close", (code, why) => log(`line closed ${code} ${String(why)}`));
      socket.on("message", (data, isSound) => {
        if (isSound) {
          const ms = (data as Buffer).length / 48;
          if (stoppedTalkingAt) {
            waits.push(Date.now() - stoppedTalkingAt);
            log(`first sound after ${waits.at(-1)} ms`);
            stoppedTalkingAt = 0;
          }
          playsUntil = Math.max(playsUntil, Date.now()) + ms;
          return;
        }
        const message = JSON.parse(String(data));
        if (message.type === "state") {
          state = message.state;
          resolve();
        } else if (message.type === "caption") {
          if (message.who === "dolphin") captions = message.text;
          else log(`   hears: ${message.text}`);
        } else if (message.type === "hold") heldFor = playsUntil - Date.now();
        else if (message.type === "goOn") {
          playsUntil = Date.now() + (heldFor ?? 0);
          heldFor = null;
          log("goes on");
        } else if (message.type === "drop") {
          playsUntil = 0;
          heldFor = null;
          log(`drops the rest of: ${captions}`);
        } else if (message.type === "chat") {
          chats += 1;
          log("something is in the chat");
        } else if (message.type === "ended") {
          isOver = true;
          log(`ended: ${message.reason}, ${message.seconds} s`);
        }
      });
    });

  await connect();
  const microphone = setInterval(() => {
    const size = (RATE * 2 * CHUNK_MS) / 1000;
    const next = Buffer.alloc(size);
    queue.copy(next, 0, 0, size);
    if (queue.length > 0) {
      queue = queue.subarray(size);
      if (queue.length === 0) stoppedTalkingAt = Date.now();
    }
    // A room is never quite silent.
    for (let at = 0; at < size; at += 2) next.writeInt16LE(Math.max(-32768, Math.min(32767, next.readInt16LE(at) + Math.round((Math.random() - 0.5) * 60))), at);
    if (socket.readyState === WebSocket.OPEN) socket.send(next);
  }, CHUNK_MS);
  const until = async (isTrue: () => boolean, ms: number) => {
    for (let waited = 0; waited < ms && !isTrue() && !isOver; waited += 50) await delay(50);
  };
  const isListening = () => state === "listening" && Date.now() > playsUntil;

  for (const act of acts) {
    if ("waitForMemory" in act) {
      for (let tries = 0; tries < 40 && (await memories()).length < act.waitForMemory; tries += 1) await delay(1_000);
      continue;
    }
    if (isOver) break;
    if ("say" in act) {
      await until(isListening, 30_000);
      if (captions) log(`Dolphin: ${captions}`);
      captions = "";
      await delay(500);
      log(`User: ${act.say}`);
      queue = Buffer.from(voices.get(act.say) ?? []);
      await until(() => stoppedTalkingAt > 0, 15_000);
      await until(() => state !== "listening", 6_000);
      if (acts[acts.indexOf(act) + 1] && "cutIn" in acts[acts.indexOf(act) + 1]!) await until(() => state === "speaking", 8_000);
      else await until(isListening, 30_000);
    } else if ("cutIn" in act) {
      await until(() => state === "speaking", 8_000);
      await delay(act.afterMs);
      log(`User cuts in: ${act.cutIn}`);
      queue = Buffer.from(voices.get(act.cutIn) ?? []);
      await until(() => queue.length === 0, 15_000);
      await delay(2_500);
      stoppedTalkingAt = 0;
    } else if ("wait" in act) await delay(act.wait);
    else if ("waitForChat" in act) await until(() => chats > 0, 120_000);
    else if ("drop" in act) {
      await until(isListening, 20_000);
      log("the network is gone");
      socket!.terminate();
      await delay(act.drop);
      await connect();
    } else {
      await until(isListening, 20_000);
      if (captions) log(`Dolphin: ${captions}`);
      captions = "";
      socket!.send(JSON.stringify({ type: "end" }));
    }
  }
  await until(() => isOver, 8_000);
  if (captions) log(`Dolphin: ${captions}`);
  clearInterval(microphone);
  for (const { role, text, call } of await messages()) log(`chat: ${role} ${call ? JSON.stringify(call) : ""} ${text.replaceAll("\n", " ").slice(0, 400)}`);
  for (const { type, content, reminder } of await memories()) log(`remembers: ${type} ${reminder?.status ?? ""} ${content}`);
  return waits;
}

const waits: number[] = [];
for (const [name, acts] of Object.entries(FLOWS)) {
  if (!name.toLowerCase().includes(wanted.toLowerCase())) continue;
  console.log(name);
  waits.push(...(await call(name, acts)));
}
waits.sort((a, b) => a - b);
console.log(`${waits.length} answers. Half began within ${waits[Math.floor(waits.length / 2)]} ms, the slowest after ${waits.at(-1)} ms.`);
process.exit(0);
