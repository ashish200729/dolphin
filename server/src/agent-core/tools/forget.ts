import { tool } from "ai";
import { z } from "zod";

import { memoryAccessSchema } from "./memory-access.ts";

export function forgetSubjectOf({ query }: { query?: unknown }): string | null {
  if (typeof query !== "string") return null;
  const trimmed = query.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  return trimmed.length <= 50 ? trimmed : `${trimmed.slice(0, 50).replace(/\s+\S*$/, "")}…`;
}

export const forget = tool({
  description: [
    "Permanently delete saved memories (and their older versions) everywhere, and hide the messages that say them from future AI context (they stay visible in chat).",
    "Give the `ids` of what to delete. When you do not have them, first call it with a `query`: that deletes nothing, and returns the closest memories to choose from.",
  ].join(" "),
  inputSchema: z.object({
    ids: z
      .array(z.string().uuid())
      .optional()
      .describe("Exact memory IDs to permanently delete."),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("Describe the memory to forget when you don't have exact IDs. Deletes nothing yet."),
  }),
  contextSchema: memoryAccessSchema,
  execute: async (input, { context }) => context.forget(input),
});
