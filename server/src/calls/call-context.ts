import type { ModelMessage } from "ai";

import { type ChatSummary, type MessageRow, progressOf, toHistory, wordsOf } from "../chat/chat-message.ts";
import { visibleTextOf } from "../agent-core/index.ts";
import { filesOf } from "../files/attached-file.ts";

/** The more the model reads, the longer the user waits for each answer. */
export const EARLIER_MESSAGES = 24;
const LONGEST_MESSAGE = 1_200;

/** What Dolphin knows of the chat when the phone rings: what was said, and not what was looked up. */
export function toCallContext(summary: ChatSummary | null, rows: MessageRow[]): ModelMessage[] {
  const said = rows.map((row): MessageRow => {
    if (row.callSeconds !== null) return row;
    const { steps, text } = progressOf(row);
    const words = [...steps.filter(({ role }) => role === "assistant").map(visibleTextOf), text].filter(Boolean).join("\n\n");
    return { ...row, steps: null, text: shorten(words), attachments: shortenFiles(row) };
  });
  return toHistory(said, summary);
}

/**
 * What was typed and answered in the chat while they talk. `known` is what Dolphin put there from the call,
 * or has brought up in it.
 */
export function toChatNote(rows: MessageRow[], known: Set<string>): ModelMessage | null {
  const lines = rows
    .filter(({ id }) => !known.has(id))
    .flatMap((row) => {
      const { steps, text } = progressOf(row);
      const words = row.role === "user" ? wordsOf(row) : [...steps.filter(({ role }) => role === "assistant").map(visibleTextOf), text].filter(Boolean).join("\n");
      return words ? [`${row.role === "user" ? "User" : "You"}: ${shorten(words)}`] : [];
    });
  if (lines.length === 0) return null;
  return {
    role: "user",
    content: `[The user also typed in the chat during this call, and you answered there:\n${lines.join("\n")}\nYou know this, but do not bring it up unless they do.]`,
  };
}

function shortenFiles(row: MessageRow): MessageRow["attachments"] {
  if (!row.attachments) return null;
  const files = filesOf(row).map(({ contents, ...file }) =>
    contents && "text" in contents ? { ...file, contents: { text: shorten(contents.text) } } : { ...file, contents },
  );
  return JSON.parse(JSON.stringify(files));
}

function shorten(text: string): string {
  return text.length > LONGEST_MESSAGE ? `${text.slice(0, LONGEST_MESSAGE)}…` : text;
}
