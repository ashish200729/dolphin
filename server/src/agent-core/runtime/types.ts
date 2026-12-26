import type { LanguageModelUsage, ModelMessage } from "ai";

import type { CallLine } from "../tools/call.ts";
import type { MailAccess } from "../tools/mail-access.ts";
import type { MemoryAccess } from "../tools/memory-access.ts";
import type { WorkDesk } from "../tools/work.ts";
import type { SpeakingStyle } from "./instructions.ts";

/** How far a reply has got. Pass it back to `runAgent` to go on from there. */
export interface ReplyProgress {
  /** Every finished step: what the model wrote, its tool calls and their results. */
  steps: ModelMessage[];
  /** What the model wrote in the step it has not finished. */
  text: string;
}

type AgentRole = "dolphin" | "caller" | "helper" | "writer" | "summarizer" | "callSummarizer";

export interface AgentInput {
  /** The conversation up to and including the message to answer. */
  history: ModelMessage[];
  progress?: ReplyProgress;
  /** Who the reply is for. */
  userId?: string;
  /** The user's IANA time zone, such as Asia/Kolkata. */
  timeZone?: string;
  /** What Dolphin always knows of the user: pinned facts, rules and upcoming reminders. */
  memoryContext?: string;
  /** What the memory tools of this reply do. Without it, Dolphin has no memory. */
  memoryAccess?: MemoryAccess;
  /** The Gmail of the user. Without it, Dolphin can only say where to connect it. */
  mail?: MailAccess;
  /**
   * A helper does one part of longer work for Dolphin. It only reads, and reports. The writer turns the
   * reports into an answer, and uses no tools. The summarizer keeps the notes of a long chat. The caller
   * is Dolphin on a voice call, and the call summarizer writes what was said in one.
   */
  role?: AgentRole;
  /**
   * Opens the desk where Dolphin hands over longer work, anew for each step. Without it, Dolphin does
   * everything itself.
   */
  desk?: () => WorkDesk;
  /** The voice call that a caller is on, and how to speak on it. */
  line?: CallLine;
  style?: SpeakingStyle;
  /**
   * Called at most once, when the history no longer fits in what the model can read. Returns the history
   * to go on with, which is shorter. Without it, the oldest messages are left out.
   */
  compact?: () => Promise<ModelMessage[]>;
  /** Nobody is looking at this one, so it lets the replies go first when the model is busy. */
  isBackground?: boolean;
  /** From then on the web tools tell the model to finish. */
  wrapUpAt?: Date;
  signal?: AbortSignal;
  limits?: Partial<AgentLimits>;
}

/** None of these limit how long a reply may be or how long it may take. Only a model that is stuck is stopped. */
export interface AgentLimits {
  /** Tries for one step before the run fails. */
  attempts: number;
  /** The first wait between tries. Each later wait is twice as long. */
  retryDelayMs: number;
  /** Silence from the model, before or during its answer, that counts as a lost connection. */
  modelSilenceMs: number;
  toolMs: number;
}

/**
 * - `busy`: the model provider is limiting how much we may ask.
 * - `unavailable`: the model could not be reached, or kept dropping the connection.
 * - `empty`: the model answered with nothing.
 * - `refused`: the provider blocked the answer.
 * - `internal`: a mistake in our setup or code, which trying again will not fix.
 */
export type FailureReason = "busy" | "unavailable" | "empty" | "refused" | "internal";

export interface Failure {
  reason: FailureReason;
  /** For the logs. It may hold provider details, so never show it to the user. */
  message: string;
}

export type AgentEvent =
  | { type: "text"; text: string }
  /**
   * The unfinished text is now this. Sent when going on from a text that was cut off mid-word: the
   * last word is gone, and the first new ones are in its place.
   */
  | { type: "rewind"; text: string }
  | { type: "tool-call"; callId: string; tool: string; input: unknown }
  | { type: "tool-result"; callId: string; tool: string; output: unknown }
  | { type: "tool-error"; callId: string; tool: string; message: string }
  /** A step is finished. Its messages replace the unfinished text and tool calls. */
  | { type: "step"; messages: ModelMessage[]; usage: LanguageModelUsage }
  | { type: "retrying"; attempt: number; delayMs: number; failure: Failure }
  | { type: "finished" }
  | { type: "cancelled" }
  | { type: "failed"; failure: Failure };
