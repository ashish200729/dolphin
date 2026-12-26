import type { ModelMessage } from "ai";

import { contextWindow, estimateTokens, textOf } from "../agent-core/index.ts";
import { type ChatSummary, type MessageRow, progressOf, toModelMessages } from "./chat-message.ts";

/** The last few messages stay as they were said, so that "make it shorter" still has something to refer to. */
const KEPT_SHARE = 1 / 16;
/** What one summary takes in: all of a full window but what is kept. A chat from before there were summaries can need several. */
const TAKEN_SHARE = 0.85;
const LONGEST_MESSAGE = 20_000;
/** More than the model is asked for. A summary that only grows would push out the chat. */
export const LONGEST_SUMMARY = 12_000;

/**
 * The messages for the next summary: all but the last few, or as many of them as the model can read at
 * once. What stays starts with a message of the user, and always has their last one with its reply.
 * `part` takes less, for when that much did not work.
 */
export function toFold(rows: MessageRow[], part = 1): MessageRow[] {
  const mostKept = contextWindow() * KEPT_SHARE;
  let keptFrom = rows.length;
  let kept = 0;
  while (keptFrom > 0) {
    kept += estimateTokens(rows.slice(keptFrom - 1, keptFrom).flatMap(toModelMessages));
    if (kept > mostKept) break;
    keptFrom -= 1;
  }
  const isUser = ({ role }: MessageRow) => role === "user";
  const nextTurn = rows.findIndex((row, index) => index >= keptFrom && isUser(row));
  const end = nextTurn === -1 ? rows.map(isUser).lastIndexOf(true) : nextTurn;

  const most = contextWindow() * TAKEN_SHARE * part;
  let taken = 0;
  const tooMuch = rows.slice(0, Math.max(end, 0)).findIndex((row, index) => {
    taken += estimateTokens([{ role: "user", content: said(row) }]);
    return index > 0 && taken > most;
  });
  return rows.slice(0, tooMuch === -1 ? Math.max(end, 0) : tooMuch);
}

/**
 * What the summarizer reads. It gets the chat as words, so that it does not take it for its own and
 * answer it. What the tools found is left out: what mattered of it is in the replies.
 */
export function toSummarizerInput(summary: ChatSummary | null, rows: MessageRow[]): ModelMessage[] {
  const content = [
    `The notes so far:\n${summary?.text ?? "None. The chat starts here."}`,
    `The messages that came next:\n${rows.map(said).join("\n\n")}`,
  ].join("\n\n");
  return [{ role: "user", content }];
}

/** Cut between lines when it is too long. */
export function trimSummary(text: string): string {
  if (text.length <= LONGEST_SUMMARY) return text;
  const start = text.slice(0, LONGEST_SUMMARY);
  return start.slice(0, Math.max(start.lastIndexOf("\n"), 0)) || start;
}

function said(row: MessageRow): string {
  const { steps, text } = progressOf(row);
  const isCall = row.callSeconds !== null;
  const words = isCall || row.role === "user" ? sayUser(row) : [...steps.map(textOf), text].filter(Boolean).join("\n\n");
  const day = row.createdAt.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "full" });
  const who = row.role === "user" ? "User" : "Dolphin";
  return `[${day}] ${who}: ${words.slice(0, LONGEST_MESSAGE) || "(No answer.)"}`;
}

/** What the user wrote with what is in their files, or a call as words of theirs. */
function sayUser(row: MessageRow): string {
  return toModelMessages(row)
    .map((message, index) => {
      const words = message.role === "user" ? String(message.content) : textOf(message);
      return index === 0 || !words ? words : `${message.role === "user" ? "User" : "Dolphin"}: ${words}`;
    })
    .filter(Boolean)
    .join("\n");
}
