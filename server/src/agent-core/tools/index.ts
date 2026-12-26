import type { ModelMessage, ToolSet } from "ai";

import { textOf } from "../runtime/messages.ts";
import { forget, forgetSubjectOf } from "./forget.ts";
import { getCurrentTime, placeOf } from "./get-current-time.ts";
import { readWebPages, sitesOf } from "./read-web-pages.ts";
import { mailChangeOf, mailTools, recipientsOf } from "./mail.ts";
import { remember, rememberSubjectOf } from "./remember.ts";
import { searchMemory, searchMemorySubjectOf } from "./search-memory.ts";
import { queryOf, searchWeb } from "./search-web.ts";
import { endCall, sendToChat } from "./call.ts";
import { updateReminder, updateReminderSubjectOf } from "./update-reminder.ts";
import { startWork, stopWork } from "./work.ts";

export const agentTools = {
  getCurrentTime,
  searchWeb,
  readWebPages,
  startWork,
  stopWork,
  sendToChat,
  endCall,
  remember,
  search_memory: searchMemory,
  forget,
  update_reminder: updateReminder,
  ...mailTools,
} satisfies ToolSet;

export type ToolName = keyof typeof agentTools;

/** All that a helper may use. None of these changes anything. */
export const READING_TOOLS: ToolName[] = ["getCurrentTime", "searchWeb", "readWebPages"];
/** For handing over longer work. */
export const WORK_TOOLS: ToolName[] = ["startWork", "stopWork"];
export const MEMORY_TOOLS: ToolName[] = ["remember", "search_memory", "forget", "update_reminder"];
/** Only while the user has their Gmail connected. */
export const MAIL_TOOLS = Object.keys(mailTools) as (keyof typeof mailTools)[];
/** Only while the user is on a voice call. */
export const LINE_TOOLS: ToolName[] = ["sendToChat", "endCall"];

/**
 * What each tool call is about, in a few words that the user may see. Leave out anything private: the
 * rest of a call never leaves the server. The user hears of tools that are not here only from what
 * Dolphin says.
 */
const SUBJECTS: Partial<Record<ToolName, (input: Record<string, unknown>) => string | null>> = {
  getCurrentTime: placeOf,
  searchWeb: queryOf,
  readWebPages: sitesOf,
  remember: rememberSubjectOf,
  search_memory: searchMemorySubjectOf,
  forget: forgetSubjectOf,
  update_reminder: updateReminderSubjectOf,
  search_mail: queryOf,
  read_mail: () => null,
  send_mail: recipientsOf,
  reply_mail: () => null,
  forward_mail: recipientsOf,
  draft_mail: () => null,
  send_draft: () => null,
  organize_mail: mailChangeOf,
};

/** The input is what the model wrote, so it can be anything. */
export function subjectOf(tool: string, input: unknown): string | null {
  if (!Object.hasOwn(SUBJECTS, tool) || typeof input !== "object" || input === null) return null;
  return SUBJECTS[tool as ToolName]?.(input as Record<string, unknown>) ?? null;
}

export function isHidden(tool: string): boolean {
  return !Object.hasOwn(SUBJECTS, tool);
}

/**
 * The text of a message that the user gets to see. What the model writes before it uses a tool is a draft
 * of the answer that comes after it, so showing both would say the same thing twice. Before a hidden tool,
 * such as `startWork`, it is all that the model has to say.
 */
export function visibleTextOf(message: ModelMessage): string {
  const { role, content } = message;
  const isDraft =
    role === "assistant" &&
    typeof content !== "string" &&
    content.some((part) => part.type === "tool-call" && !isHidden(part.toolName));
  return isDraft ? "" : textOf(message);
}
