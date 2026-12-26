import {
  type AlwaysLoadedMemory,
  estimateTextTokens,
  MEMORY_LIMITS,
  type MemoryItem,
} from "./memory.types.ts";

/**
 * Formats the always-loaded portion of memory for the system prompt:
 * 1. Pinned semantic facts (user profile & basic details, up to 20)
 * 2. All active procedural rules (up to 30)
 * 3. Prospective reminders/tasks due in the next 24 hours (or overdue pending/waiting)
 * 4. Reminders that wait for a topic (up to 20). Left to a search, one in four never came up.
 *
 * Unpinned semantic facts and episodic memories are NOT pre-injected;
 * the model calls `search_memory` whenever it needs them. The summary of a long chat is not here either:
 * it comes with the chat itself (`toHistory`).
 */
export function buildMemoryPromptSection(memory: AlwaysLoadedMemory, now = new Date()): string {
  const parts: string[] = [];
  let left = MEMORY_LIMITS.loadedTokens;
  /** Adds as many lines as there is room for. False when that is not all. */
  const add = (title: string, lines: string[]): boolean => {
    const fitting: string[] = [];
    for (const line of lines) {
      const tokens = estimateTextTokens(line);
      if (tokens > left) break;
      left -= tokens;
      fitting.push(line);
    }
    if (fitting.length > 0) parts.push(`${title}\n${fitting.join("\n")}`);
    return fitting.length === lines.length;
  };

  // All of them, whatever room they take, because a rule that is not here is not followed.
  if (memory.procedural.length > 0) {
    parts.push(`User rules (always follow these):\n${memory.procedural.map(formatProcedural).join("\n")}`);
  }
  add(
    "Reminders & tasks due in the next 24 hours:",
    memory.upcomingReminders.map((item) => formatReminder(item, memory.timezone, now)),
  );
  add("User profile & pinned facts:", memory.pinnedSemantic.map(formatSemantic));
  const areAllShown = add(
    "Reminders that wait for a topic. When the user's message is about the topic of one, even if they ask something else about it, first call `update_reminder` with its id and the action complete, and then remind them in the same reply. Otherwise do not mention it.",
    // Those from before the topic was kept apart have it in their text.
    memory.topicReminders.map(({ id, content, data }) =>
      typeof data.trigger === "string" ? `- [${id}] (topic: ${data.trigger}) ${content}` : `- [${id}] ${content}`,
    ),
  );
  if (!areAllShown || memory.topicReminders.length === MEMORY_LIMITS.topicReminders) {
    parts.push("There are more reminders that wait for a topic. When a new topic comes up, call `search_memory` for it with the type prospective.");
  }

  if (parts.length === 0) return "";
  return `Known about the user (the user's current message always overrides older memories):\n${parts.join("\n\n")}`;
}

function formatSemantic(item: MemoryItem): string {
  const key = typeof item.data.key === "string" ? item.data.key : null;
  return key ? `- [${key}] ${item.content}` : `- ${item.content}`;
}

function formatProcedural(item: MemoryItem): string {
  const trigger = typeof item.data.trigger === "string" ? item.data.trigger : "always";
  return trigger === "always" ? `- ${item.content}` : `- (when: ${trigger}) ${item.content}`;
}

function formatReminder(item: MemoryItem, timezone: string, now: Date): string {
  const r = item.reminder;
  if (!r) return `- ${item.content}`;
  const kindLabel = r.kind === "task" ? "task" : "reminder";
  const statusNote = r.status === "waiting_approval" ? ", waiting approval" : "";
  const due = r.dueAt
    ? formatLocalDateTime(new Date(r.dueAt), timezone)
    : "no time set";
  const overdue = r.dueAt && new Date(r.dueAt) < now && r.status === "pending" ? ", overdue" : "";
  const repeat = r.repeatRule ? `, repeats: ${r.repeatRule}` : "";
  return `- [${r.memoryId}] (${kindLabel}${statusNote}${overdue}${repeat}, due: ${due}) ${item.content}`;
}

export function formatLocalDateTime(date: Date, timezone: string): string {
  try {
    return date.toLocaleString("en-IN", {
      timeZone: timezone,
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return date.toISOString();
  }
}
