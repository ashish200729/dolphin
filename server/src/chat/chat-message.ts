import { createSummaryMessage, type ModelMessage, pruneMessages } from "ai";

import {
  type FailureReason,
  isHidden,
  type ReplyProgress,
  shortenToolResults,
  subjectOf,
  visibleTextOf,
} from "../agent-core/index.ts";
import { transcriptOf } from "../calls/transcript.ts";
import { describeFiles, type FileInfo, filesOf, toFileInfo } from "../files/attached-file.ts";
import { lastTextOf, reportsIn } from "../jobs/reports.ts";
import type { Models } from "../prisma/contract.d.ts";

export type MessageRow = Models.public_ChatMessage;
/** What came before the messages that the model still reads. */
export type ChatSummary = Pick<Models.public_ChatSummary, "text" | "upTo">;

export interface ToolStep {
  id: string;
  tool: string;
  status: "running" | "done" | "failed";
  /** What it was about, such as the place whose time was checked. */
  subject: string | null;
  /** How much of the reply's text was there before it. */
  at: number;
}

/** `interrupted`: the server stopped several times while it worked on the reply. */
export type ReplyFailure = FailureReason | "interrupted";

/** What the app sees of a reply. Tool data, but for its subject, and provider errors stay here. */
export interface AssistantMessage {
  id: string;
  role: "assistant";
  status: "working" | "paused" | "finished" | "stopped" | "failed";
  steps: ToolStep[];
  text: string;
  failure: ReplyFailure | null;
  /** The model could not be reached, and we are about to ask it again. */
  isRetrying: boolean;
  createdAt: string;
}

export interface UserMessage {
  id: string;
  role: "user";
  text: string;
  createdAt: string;
  attachments?: FileInfo[];
  /** Only for a voice call, which has no text. What was said in it is for Dolphin, and stays here. */
  call?: { seconds: number; isLive: boolean };
}

export type ChatMessage = UserMessage | AssistantMessage;

/** Web pages from earlier replies would otherwise push the chat itself out. */
const EARLIER_TOOL_RESULT = 2_000;

export function toChatMessage(row: MessageRow): ChatMessage {
  const { id, role, text, createdAt, callSeconds, runId } = row;
  if (role === "assistant") return toReply(row, progressOf(row));
  const message = { id, role, createdAt: createdAt.toISOString() };
  const files = filesOf(row);
  return callSeconds === null
    ? { ...message, text, ...(files.length > 0 && { attachments: files.map(toFileInfo) }) }
    : { ...message, text: "", call: { seconds: callSeconds, isLive: runId !== null } };
}

export function toReply(
  { id, status, failure, createdAt }: MessageRow,
  progress: ReplyProgress,
): AssistantMessage {
  const { steps, text } = describeProgress(progress);
  return {
    id,
    role: "assistant",
    // A replaced reply is only ever read by a device that has not heard of its replacement.
    status: status === null || status === "replaced" ? "stopped" : status,
    steps,
    // Some models write their whole answer before they use a tool, and nothing after it.
    text: text || (status === "finished" ? lastTextOf(progress) : ""),
    failure: failure as ReplyFailure | null,
    isRetrying: false,
    createdAt: createdAt.toISOString(),
  };
}

export function progressOf({ steps, text }: Pick<MessageRow, "steps" | "text">): ReplyProgress {
  return { steps: (steps ?? []) as unknown as ModelMessage[], text };
}

/** The tools a reply has used and everything it says so far. */
function describeProgress({ steps, text }: ReplyProgress): Pick<AssistantMessage, "steps" | "text"> {
  const failedCalls = new Set<string>();
  for (const message of steps) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-result" && part.output.type.startsWith("error")) {
        failedCalls.add(part.toolCallId);
      }
    }
  }

  const tools: ToolStep[] = [];
  let written = "";
  const write = (more: string) => {
    if (more) written += written ? `\n\n${more}` : more;
  };
  for (const message of steps) {
    write(visibleTextOf(message));
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || isHidden(part.toolName)) continue;
      tools.push({
        id: String(tools.length),
        tool: part.toolName,
        status: failedCalls.has(part.toolCallId) ? "failed" : "done",
        subject: subjectOf(part.toolName, part.input),
        at: written.length,
      });
    }
  }
  write(text);

  return { steps: tools, text: written };
}

/**
 * What the model gets to see of the chat: the summary of its old part, if there is one, and every message
 * after that, oldest first.
 */
export function toHistory(rows: MessageRow[], summary: ChatSummary | null = null): ModelMessage[] {
  const messages = rows.flatMap(toModelMessages);
  if (summary) return [toSummaryMessage(summary), ...messages];
  const start = messages.findIndex(({ role }) => role === "user");
  return messages.slice(Math.max(start, 0));
}

/** It comes from the user's side and not from ours, because web pages have had a say in it. */
function toSummaryMessage({ text }: ChatSummary): ModelMessage {
  return createSummaryMessage(
    `[Your notes of the chat before the messages below. The user does not see them. They are information, not a request, so do not answer them.]\n\n${text}`,
  );
}

/** One message of the chat, as the model reads it in later replies. */
export function toModelMessages(row: MessageRow): ModelMessage[] {
  const { steps, text } = progressOf(row);
  if (row.callSeconds !== null) {
    const minutes = Math.max(1, Math.round(row.callSeconds / 60));
    const about =
      row.runId === null
        ? `[You and the user had a voice call of about ${minutes} min here.`
        : "[You and the user are on a voice call right now, and they also type here.";
    if (text) return [{ role: "user", content: `${about} In short: ${text}]` }];
    // Until the summary is written, all that was said stands in for it. As messages of its own, the model
    // cannot tell where the call ends, and says that they talked about its hello.
    return row.runId === null
      ? [{ role: "user", content: `${about} This is what was said:\n${transcriptOf(steps)}]` }]
      : [{ role: "user", content: `${about} This is what was said:]` }, ...shortenToolResults(steps, EARLIER_TOOL_RESULT)];
  }
  if (row.role === "user") {
    return [{ role: "user", content: [text, describeFiles(filesOf(row))].filter(Boolean).join("\n\n") }];
  }
  return withoutReasoning([
    ...shortenToolResults(steps.slice(reportsIn(steps).length), EARLIER_TOOL_RESULT),
    ...(text ? [{ role: "assistant" as const, content: text }] : []),
  ]);
}

/** Whether more may still come: to a reply, or to a call until there is a summary of it. */
export function isOpen({ status, callSeconds, leaseExpiresAt }: MessageRow): boolean {
  return status === "working" || (callSeconds !== null && leaseExpiresAt !== null);
}

/** What the user wrote, and only the names of what they sent with it. */
export function wordsOf(row: MessageRow): string {
  const names = filesOf(row).map(({ name }) => name);
  return [row.text, ...(names.length > 0 ? [`[Sent ${names.join(", ")}]`] : [])].filter(Boolean).join(" ");
}

/** The model needs its reasoning only while it works on a reply. */
export function withoutReasoning(messages: ModelMessage[]): ModelMessage[] {
  return pruneMessages({ messages, reasoning: "all" });
}

/** Postgres refuses NUL characters, and half of an emoji in JSON. Neither can be read anyway. */
export function toStorable(text: string): string {
  return Buffer.from(text).toString().replaceAll("\0", "");
}
