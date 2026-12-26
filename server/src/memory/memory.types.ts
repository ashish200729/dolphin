import { z } from "zod";

export const MEMORY_TYPES = ["semantic", "episodic", "procedural", "prospective"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const SEMANTIC_CATEGORIES = ["identity", "preference", "fact", "goal"] as const;
export type SemanticCategory = (typeof SEMANTIC_CATEGORIES)[number];

export const REMINDER_KINDS = ["remind", "task"] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export const REMINDER_TRIGGER_TYPES = ["time", "topic"] as const;
export type ReminderTriggerType = (typeof REMINDER_TRIGGER_TYPES)[number];

export const REMINDER_STATUSES = ["pending", "waiting_approval", "done", "cancelled"] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

export const REMINDER_ACTIONS = ["complete", "cancel", "approve", "skip", "reschedule"] as const;
export type ReminderAction = (typeof REMINDER_ACTIONS)[number];

/** Spec constants (Dolphin Memory Design and Build Specification v2.0). */
export const MEMORY_LIMITS = {
  /** Max pinned semantic memories always loaded in system prompt. */
  pinnedSemantic: 20,
  /** Max active procedural rules always loaded in system prompt. */
  procedural: 30,
  /** Memories of one kind that are read for that, because some may have expired. */
  loadedRows: 200,
  /** Prospective reminders/tasks due within this window are always loaded. */
  prospectiveWindowHours: 24,
  /** Max reminders waiting for a topic that are always loaded. A search finds the others. */
  topicReminders: 20,
  /** Max results returned from search_memory. */
  searchResults: 10,
  /** Target token budget for always-loaded memories (excluding the chat itself). */
  loadedTokens: 1_500,
  /** Messages not yet read for episodes that trigger episode creation. */
  episodeTriggerCount: 30,
  /** Number of the oldest of them that are read per batch. */
  episodeBatchSize: 10,
  /** Early trigger if they exceed about 8,000 tokens. */
  episodeTriggerTokens: 8_000,
  /** Minimum weighted score to keep a search result (drops weak matches). */
  minSearchScore: 0.25,
  /** How many memories go to Pinecone at a time when it is missing some. */
  indexBatchSize: 50,
  /** Share of the words of a query that a memory needs to be found among others found by meaning. */
  minWordShare: 0.3,
  /** Newest memories that a search by date looks through. */
  searchedByDate: 1_000,
  /** EmbeddingGemma-2 vector size. */
  embeddingDimension: 768,
} as const;

/** Ranking weights from spec Section 6. */
export const RANK_WEIGHTS = {
  similarity: 0.7,
  importance: 0.2,
  recency: 0.1,
} as const;

/** Semantic keys that are pinned and always loaded (spec Section 7.1). */
export const PINNED_SEMANTIC_KEYS = new Set([
  "name",
  "diet",
  "allergies",
  "allergy",
  "job",
  "role",
  "occupation",
  "city",
  "location",
  "home_city",
  "language",
  "languages",
  "timezone",
]);

export interface SemanticData {
  category: SemanticCategory;
  key: string;
  value: string;
}

export interface EpisodicData {
  title: string;
  startedAt: string;
  endedAt: string;
  outcome?: string;
}

export interface ProceduralData {
  trigger: string;
}

export type MemoryData = SemanticData | EpisodicData | ProceduralData | Record<string, never>;

export interface ReminderInfo {
  memoryId: string;
  kind: ReminderKind;
  triggerType: ReminderTriggerType;
  dueAt: string | null;
  repeatRule: string | null;
  needsApproval: boolean;
  status: ReminderStatus;
  lastRunAt: string | null;
}

export interface MemoryItem {
  id: string;
  type: MemoryType;
  content: string;
  data: Record<string, unknown>;
  importance: number;
  pinned: boolean;
  status: "active" | "replaced";
  replacesId: string | null;
  sourceMessageIds: string[];
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  reminder?: ReminderInfo | null;
}

export interface AlwaysLoadedMemory {
  timezone: string;
  pinnedSemantic: MemoryItem[];
  procedural: MemoryItem[];
  upcomingReminders: MemoryItem[];
  /** Those that wait for their topic to come up, newest first. */
  topicReminders: MemoryItem[];
}

export interface SearchMemoryResult {
  id: string;
  type: MemoryType;
  content: string;
  data: Record<string, unknown>;
  importance: number;
  score: number;
  similarity: number;
  createdAt: string;
  updatedAt: string;
  reminder?: ReminderInfo | null;
}

export interface RememberInput {
  type: "semantic" | "procedural" | "prospective";
  content: string;
  category?: SemanticCategory;
  key?: string;
  value?: string;
  importance?: number;
  pinned?: boolean;
  expiresAt?: string;
  trigger?: string;
  kind?: ReminderKind;
  triggerType?: ReminderTriggerType;
  dueAt?: string;
  repeatRule?: string;
  needsApproval?: boolean;
}

export const rememberInputSchema = z.object({
  type: z.enum(["semantic", "procedural", "prospective"]),
  content: z.string().trim().min(1).max(2_000),
  category: z.enum(SEMANTIC_CATEGORIES).optional(),
  key: z.string().trim().min(1).max(80).optional(),
  value: z.string().trim().min(1).max(500).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  pinned: z.boolean().optional(),
  expiresAt: z.string().optional(),
  trigger: z.string().trim().min(1).max(200).optional(),
  kind: z.enum(REMINDER_KINDS).optional(),
  triggerType: z.enum(REMINDER_TRIGGER_TYPES).optional(),
  dueAt: z.string().optional(),
  repeatRule: z.string().trim().min(1).max(200).optional(),
  needsApproval: z.boolean().optional(),
});

/** Normalize semantic keys to short lowercase labels so facts match across languages. */
export function normalizeMemoryKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

/** Three bytes a token is high for English and about right for Indian scripts (matches chat-message.ts). */
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 3);
}

/** Compute weighted relevance score per spec Section 6 (70% meaning, 20% importance, 10% recency). */
export function computeMemoryRankScore(
  similarity: number,
  importance: number,
  updatedAt: Date,
  now = new Date(),
): number {
  const clampedSim = Math.max(0, Math.min(1, similarity));
  const importanceScore = Math.max(1, Math.min(5, importance)) / 5;
  const ageDays = Math.max(0, (now.getTime() - updatedAt.getTime()) / 86_400_000);
  // Smooth decay: 1.0 today, ~0.5 at 30 days, ~0.25 at 90 days.
  const recencyScore = 1 / (1 + ageDays / 30);
  return (
    RANK_WEIGHTS.similarity * clampedSim +
    RANK_WEIGHTS.importance * importanceScore +
    RANK_WEIGHTS.recency * recencyScore
  );
}
