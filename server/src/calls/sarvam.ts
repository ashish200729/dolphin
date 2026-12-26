import { WebSocket } from "ws";
import { z } from "zod";

import { sarvamKey } from "../agent-core/index.ts";
import type { Voice } from "./voices.ts";

const KEEP_ALIVE_MS = 20_000;
const OPEN_MS = 8_000;
const HEARD_RATE = 16_000;
export const SPOKEN_RATE = 24_000;

const addressSchema = z.url({ protocol: /^wss?$/ }).default("wss://api.sarvam.ai");

function settings(): { url: string; key: string } | null {
  const url = addressSchema.safeParse(process.env.SARVAM_SPEECH_URL);
  const key = sarvamKey();
  return url.success && key ? { url: url.data.replace(/\/$/, ""), key } : null;
}

export function canSpeak(): boolean {
  return settings() !== null;
}

/** Stays open while nothing is said. `onEnd` is called once, whatever ends it but `close`. */
function connect(
  path: string,
  { onMessage, onEnd }: { onMessage: (message: unknown) => void; onEnd: (why: string) => void },
) {
  const to = settings();
  if (!to) throw new Error("Set SARVAM_API_KEY in server/.env.");
  const socket = new WebSocket(`${to.url}${path}`, {
    headers: { "api-subscription-key": to.key },
    handshakeTimeout: OPEN_MS,
    perMessageDeflate: false,
  });
  /** What was sent before the connection was there. */
  let waiting: (string | Buffer)[] = [];
  let isOver = false;
  const end = (why: string) => {
    if (isOver) return;
    isOver = true;
    socket.terminate();
    onEnd(why);
  };
  socket.on("open", () => {
    for (const data of waiting) socket.send(data);
    waiting = [];
  });
  socket.on("message", (data) => {
    if (isOver) return;
    try {
      onMessage(JSON.parse(String(data)));
    } catch (error) {
      end(`unexpected message: ${String(error)}`);
    }
  });
  socket.on("error", (error) => end(error.message));
  socket.on("close", (code, reason) => end(`closed with ${code} ${String(reason)}`));

  return {
    send: (data: string | Buffer) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
      else if (socket.readyState === WebSocket.CONNECTING) waiting.push(data);
    },
    close: () => {
      isOver = true;
      waiting = [];
      socket.terminate();
    },
  };
}

export type Heard =
  | { type: "started" }
  | { type: "words"; text: string }
  | { type: "stopped" }
  /** All that was said since it started. Can be empty. */
  | { type: "said"; text: string };

const heardSchema = z.object({ event: z.string(), text: z.string().default(""), message: z.string().default(""), is_fatal: z.boolean().default(false) });

export interface Ears {
  /** 16 kHz, mono, 16 bit. */
  hear: (sound: Buffer) => void;
  close: () => void;
}

/** See https://docs.sarvam.ai/api-reference/speech-to-text/transcribe/realtime/ws. */
export function openEars(onHeard: (heard: Heard) => void, onLost: (why: string) => void): Ears {
  const query = new URLSearchParams({
    model: "saaras:v4",
    language_code: "auto",
    mode: "codemix",
    stream_type: "fast",
    endpointing: "vad",
    encoding: "linear16",
    sample_rate: String(HEARD_RATE),
    silence_duration_ms: "400",
    threshold: "0.4",
  });
  const connection = connect(`/speech-to-text-realtime/ws?${query}`, {
    onMessage: (message) => {
      const { event, text, message: problem, is_fatal } = heardSchema.parse(message);
      if (event === "vad.speech_start") onHeard({ type: "started" });
      else if (event === "transcript.partial") onHeard({ type: "words", text });
      else if (event === "vad.speech_end") onHeard({ type: "stopped" });
      else if (event === "transcript.final") onHeard({ type: "said", text: text.trim() });
      else if (event === "error" && is_fatal) throw new Error(problem);
    },
    onEnd: (why) => {
      clearInterval(keepAlive);
      onLost(why);
    },
  });
  let heardAt = Date.now();
  // It hangs up after a minute without sound, and a muted user sends none.
  const silence = Buffer.alloc((HEARD_RATE * 2) / 20);
  const keepAlive = setInterval(() => {
    if (Date.now() - heardAt >= KEEP_ALIVE_MS) connection.send(silence);
  }, KEEP_ALIVE_MS / 2);
  return {
    hear: (sound) => {
      heardAt = Date.now();
      connection.send(sound);
    },
    close: () => {
      clearInterval(keepAlive);
      connection.close();
    },
  };
}

const spokenSchema = z.object({
  type: z.string(),
  data: z.object({ audio: z.string().default(""), event_type: z.string().default(""), message: z.string().default("") }).default({ audio: "", event_type: "", message: "" }),
});

export interface Mouth {
  /** Says a sentence after those before it. */
  say: (text: string, language: string) => void;
  close: () => void;
}

/** See https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/streaming-api/web-socket. */
export function openMouth(
  voice: Voice,
  /** 24 kHz, mono, 16 bit. */
  onSound: (sound: Buffer) => void,
  /** Once for each sentence, after its last sound. */
  onSaid: () => void,
  onLost: (why: string) => void,
): Mouth {
  let language = "";
  const connection = connect("/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true", {
    onMessage: (message) => {
      const { type, data } = spokenSchema.parse(message);
      if (type === "audio") onSound(Buffer.from(data.audio, "base64"));
      else if (type === "event" && data.event_type === "final") onSaid();
      else if (type === "error") throw new Error(data.message);
    },
    onEnd: (why) => {
      clearInterval(keepAlive);
      onLost(why);
    },
  });
  const send = (type: string, data?: object) => connection.send(JSON.stringify({ type, ...(data && { data }) }));
  const keepAlive = setInterval(() => send("ping"), KEEP_ALIVE_MS);
  return {
    say: (text, spoken) => {
      if (spoken !== language) {
        language = spoken;
        send("config", {
          language_code: language,
          speaker: voice.speaker,
          pace: voice.pace,
          output_audio_codec: "linear16",
          speech_sample_rate: SPOKEN_RATE,
          min_buffer_size: 30,
        });
      }
      send("text", { text });
      send("flush");
    },
    close: () => {
      clearInterval(keepAlive);
      connection.close();
    },
  };
}
