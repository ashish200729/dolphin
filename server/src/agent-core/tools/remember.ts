import { tool } from "ai";
import { z } from "zod";

import { memoryAccessSchema } from "./memory-access.ts";

export function rememberSubjectOf({ content }: { content?: unknown }): string | null {
  if (typeof content !== "string") return null;
  const trimmed = content.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  return trimmed.length <= 50 ? trimmed : `${trimmed.slice(0, 50).replace(/\s+\S*$/, "")}…`;
}

export const remember = tool({
  description: [
    "Save a memory for the user: a semantic fact/preference/identity/goal, a procedural rule for how Dolphin should behave, or a prospective reminder or task.",
    "Always write `content` in the user's own language and style.",
    "For semantic memories, provide a short English `key` (e.g. `diet`, `name`, `city`, `job`, `allergies`) so updates match across languages. It takes the place of what was saved with the same key, so when the user adds to that (such as another allergy), `content` must say the old and the new.",
    "For procedural rules, provide `trigger` (`always` or a situation like `writing emails`).",
    "For prospective reminders or tasks, provide `kind` (`remind` or `task`), `triggerType` (`time` or `topic`), and for time triggers include `dueAt` as an ISO-8601 timestamp WITH the user's timezone offset (e.g. `2026-12-26T18:00:00+05:30`). If the time is unclear, ask the user before calling this tool. For topic triggers put the topic in `trigger`.",
    "The `content` of a reminder or task says only what to do, as in `Drink water`, not `Remind me to drink water`.",
    "Never save passwords, OTPs, or card numbers.",
  ].join(" "),
  inputSchema: z.object({
    type: z.enum(["semantic", "procedural", "prospective"]),
    content: z
      .string()
      .trim()
      .min(1)
      .max(2_000)
      .describe("The memory text, written in the user's own language and style."),
    category: z
      .enum(["identity", "preference", "fact", "goal"])
      .optional()
      .describe("For semantic memories."),
    key: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe("Short English label such as diet, name, allergies, job, city."),
    value: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("Short normalized value for semantic memories."),
    importance: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe("1 (minor) to 5 (critical)."),
    pinned: z
      .boolean()
      .optional()
      .describe("Pin important profile facts so they are always loaded."),
    expiresAt: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp when temporary facts expire."),
    trigger: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "For procedural rules: 'always' or a situation like 'writing emails'. Required for topic reminders: the topic that has to come up, like 'Goa'.",
      ),
    kind: z
      .enum(["remind", "task"])
      .optional()
      .describe("For prospective memories: remind the user or do a task."),
    triggerType: z
      .enum(["time", "topic"])
      .optional()
      .describe("For prospective memories: fires at a time or when a topic comes up."),
    dueAt: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp with timezone offset for time-triggered reminders/tasks."),
    repeatRule: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional RFC 5545 RRULE like FREQ=DAILY or FREQ=WEEKLY;BYDAY=MO."),
    needsApproval: z
      .boolean()
      .optional()
      .describe("For tasks: false for reading/summarising chats or memories; true for sending, changing, deleting, or spending."),
  }),
  contextSchema: memoryAccessSchema,
  execute: async (input, { context }) => context.remember(input),
});
