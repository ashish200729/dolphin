import { z } from "zod";

export interface RememberToolInput {
  type: "semantic" | "procedural" | "prospective";
  content: string;
  category?: "identity" | "preference" | "fact" | "goal";
  key?: string;
  value?: string;
  importance?: number;
  pinned?: boolean;
  expiresAt?: string;
  trigger?: string;
  kind?: "remind" | "task";
  triggerType?: "time" | "topic";
  dueAt?: string;
  repeatRule?: string;
  needsApproval?: boolean;
}

export interface SearchMemoryToolInput {
  query: string;
  type?: "semantic" | "episodic" | "procedural" | "prospective";
  fromDate?: string;
  toDate?: string;
}

export interface ForgetToolInput {
  ids?: string[];
  query?: string;
}

export interface UpdateReminderToolInput {
  id: string;
  action: "complete" | "cancel" | "approve" | "skip" | "reschedule";
  dueAt?: string;
  repeatRule?: string;
}

/** Per-reply interface passed to memory tools via AI SDK toolsContext. */
export type MemoryAccess = {
  userId: string;
  timezone: string;
  remember: (input: RememberToolInput) => Promise<Record<string, unknown>>;
  searchMemory: (input: SearchMemoryToolInput) => Promise<Record<string, unknown>>;
  forget: (input: ForgetToolInput) => Promise<Record<string, unknown>>;
  updateReminder: (input: UpdateReminderToolInput) => Promise<Record<string, unknown>>;
};

export const memoryAccessSchema = z.custom<MemoryAccess>();
