import type { z } from "zod";

import type { GatewayErrorCode } from "./errors.ts";

export type ConnectionState =
  | "active"
  | "reconnect_required"
  | "revoking"
  | "disconnected";

export interface ConnectionRef {
  /** Dolphin user UUID (from authenticated session, never from model). */
  userId: string;
  /** Dolphin connection UUID (never exposed as vendor ID). */
  connectionId: string;
  /** Vendor-side connected account ID (stays inside server/gateway). */
  vendorConnectionId: string;
  /** Connector identifier (e.g. 'gmail'). */
  connectorId: string;
  /** Capability identifier (e.g. 'email'). */
  capability: string;
  /** External account identifier (e.g. email address). */
  externalAccount: string;
  /** Allowed vendor operation names for this connector. */
  allowedOperations: ReadonlySet<string>;
}

export interface ConnectionCtx {
  ref: ConnectionRef;
  toolkit: string;
  version: string;
}

export interface VendorOperation {
  toolkit: string;
  toolName: string;
  version: string;
  args: Record<string, unknown>;
}

export type ExecResult<T = unknown> =
  | { status: "completed"; data: T; vendorLogId?: string }
  | { status: "failed"; error: GatewayErrorCode; message?: string; vendorLogId?: string }
  | { status: "unknown"; message?: string; vendorLogId?: string };

export interface GatewayConnectionStatus {
  status: "active" | "pending" | "expired" | "revoked" | "failed" | "unknown";
  externalAccount?: string;
  scopes: string[];
  toolkitSlug?: string;
}

export interface DolphinToolResult {
  /** Untrusted external content should be delimited and tagged with sourceConnectionId. */
  data: unknown;
  sourceConnectionId?: string;
  /** If true, tool did not execute an action and created a pending approval instead. */
  pendingApproval?: {
    actionId: string;
    action: string;
    summary: string;
  };
}

export interface DolphinTool {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  /** Whether the tool is safe to run during read-only background routines. */
  readOnly: boolean;
  /** Short human-readable label for the UI activity indicator. */
  subjectOf?: (input: Record<string, unknown>) => string | null;
  execute: (
    ctx: { userId: string; connectionId?: string },
    input: unknown,
  ) => Promise<DolphinToolResult>;
}

export type ActionRiskClass = "direct" | "approval_required";

export type PendingActionStatus =
  | "pending"
  | "approved"
  | "executing"
  | "executed"
  | "failed"
  | "unknown"
  | "rejected"
  | "expired";

export interface ActionPreview {
  title: string;
  summary: string;
  fields: { label: string; value: string }[];
  /** Optional list of attachment filenames for forwarded emails (no file bytes). */
  attachments?: string[];
  /** Optional body/text shown verbatim for user review before approval. */
  body?: string;
  /** Optional context about the quoted or forwarded original message. */
  originalContext?: string;
}

export interface ActionExecutionOutcome {
  status: "executed" | "failed" | "unknown";
  result?: Record<string, unknown>;
  errorCode?: string;
  vendorLogId?: string;
  /** Summary text added back into the conversation after execution. */
  conversationMessage: string;
}

export interface ActionHandler<TSnapshot = Record<string, unknown>> {
  action: string;
  riskClass: ActionRiskClass;
  buildPreview: (snapshot: TSnapshot) => ActionPreview;
  execute: (ctx: {
    userId: string;
    connection: ConnectionRef;
    snapshot: TSnapshot;
  }) => Promise<ActionExecutionOutcome>;
  /** Optional pre-flight verification right before execution (e.g. re-read thread/draft). */
  verifySnapshot?: (ctx: {
    userId: string;
    connection: ConnectionRef;
    snapshot: TSnapshot;
  }) => Promise<{ valid: boolean; reason?: string }>;
}

export interface RoutineContext {
  userId: string;
  connection: ConnectionRef;
  settings: {
    routinesEnabled: boolean;
    checkIntervalHours: number;
    urgentNotifications: boolean;
    dailySummaryEnabled: boolean;
    dailySummaryTime: string;
    timezone: string;
    lastCheckedAt: Date | null;
    lastSummaryDate: string | null;
    notifiedItemIds: string[];
  };
  notifyUser: (title: string, body: string, data?: Record<string, string>) => Promise<void>;
  updateCursor: (patch: {
    lastCheckedAt?: Date;
    lastSummaryDate?: string;
    notifiedItemIds?: string[];
  }) => Promise<void>;
}

export interface RoutineDefinition {
  id: string;
  description: string;
  /** Runs a read-only routine for one connected user. */
  run: (ctx: RoutineContext) => Promise<void>;
}

export interface ConnectorDefinition {
  id: string;
  capability: string;
  displayName: string;
  description: string;
  vendor: {
    toolkit: string;
    version: string;
    authConfigId: string;
  };
  /** Exact vendor tool names allowed; all others are refused by the gateway. */
  allowedOperations: string[];
  /** Required OAuth scopes validated when completing a connection. */
  requiredScopes: string[];
  /** Optional policy hook to validate external account (e.g. @gmail.com only). */
  validateExternalAccount?: (account: string) => { valid: boolean; reason?: string };
  tools: DolphinTool[];
  actions: ActionHandler<any>[];
  routines: RoutineDefinition[];
  maxConnectionsPerUser: number;
  onDisconnect: (userId: string, connectionId: string) => Promise<void>;
}
