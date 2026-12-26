import { randomUUID } from "node:crypto";

import { Inject, Injectable, Logger } from "@nestjs/common";

import { PrismaService } from "../../prisma.service.ts";
import { AuditLog } from "./audit-log.service.ts";
import { ConnectionService } from "./connection.service.ts";
import { ConnectorRegistry } from "./connector-registry.service.ts";
import { EncryptedCache } from "./encrypted-cache.ts";
import { ConnectorError } from "./errors.ts";
import type { ActionPreview, PendingActionStatus } from "./types.ts";

const APPROVAL_TTL_MS = 24 * 60 * 60_000; // 24 hours per spec section 13

export interface PublicPendingAction {
  id: string;
  connectionId: string;
  capability: string;
  connectorId: string;
  action: string;
  preview: ActionPreview;
  status: PendingActionStatus;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  createdAt: string;
}

/**
 * Shared approval queue for all connectors.
 * Enforces:
 *  - encrypted, immutable snapshots executed verbatim
 *  - atomic state transitions (double tap cannot execute twice)
 *  - owner-only access
 *  - zero "always allow" rules
 *  - writes action outcome back into the user's conversation
 */
@Injectable()
export class ActionService {
  private readonly logger = new Logger(ActionService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectorRegistry) private readonly registry: ConnectorRegistry,
    @Inject(ConnectionService) private readonly connections: ConnectionService,
    @Inject(EncryptedCache) private readonly cache: EncryptedCache,
    @Inject(AuditLog) private readonly audit: AuditLog,
  ) {}

  async createPendingAction<TSnapshot extends Record<string, unknown>>(input: {
    userId: string;
    connectionId: string;
    connectorId: string;
    capability: string;
    action: string;
    snapshot: TSnapshot;
    targetIds?: string[];
  }): Promise<PublicPendingAction> {
    const handler = this.registry.findAction(input.connectorId, input.action);
    if (!handler) {
      throw new ConnectorError("invalid_input", `Unknown action "${input.action}".`);
    }

    const preview = handler.buildPreview(input.snapshot);
    const encryptedSnapshot = this.cache.encryptJson(input.snapshot);
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);

    const row = await this.prisma.db.orm.public.PendingAction.create({
      id,
      userId: input.userId,
      connectionId: input.connectionId,
      capability: input.capability,
      connectorId: input.connectorId,
      action: input.action,
      preview: preview as never,
      encryptedSnapshot,
      status: "pending",
      expiresAt,
    });

    await this.audit.record({
      userId: input.userId,
      connectionId: input.connectionId,
      connectorId: input.connectorId,
      action: input.action,
      targetIds: input.targetIds ?? [],
      result: "pending_approval",
    });

    return this.toPublic(row);
  }

  async listActions(
    userId: string,
    options: { status?: PendingActionStatus } = {},
  ): Promise<PublicPendingAction[]> {
    const rows = await this.prisma.db.orm.public.PendingAction.where({
      userId,
      ...(options.status ? { status: options.status } : {}),
    })
      .orderBy((a) => a.createdAt.desc())
      .limit(100)
      .all();

    // Lazily expire past-due pending actions.
    const now = Date.now();
    const results: PublicPendingAction[] = [];
    for (const row of rows) {
      if (row.status === "pending" && row.expiresAt.getTime() <= now) {
        await this.prisma.db.orm.public.PendingAction.where({
          id: row.id,
          status: "pending",
        }).updateAndCount({ status: "expired" });
        results.push(this.toPublic({ ...row, status: "expired" }));
      } else {
        results.push(this.toPublic(row));
      }
    }
    return results;
  }

  async getAction(userId: string, actionId: string): Promise<PublicPendingAction> {
    const row = await this.prisma.db.orm.public.PendingAction.first({ id: actionId, userId });
    if (!row) {
      throw new ConnectorError("not_found", "Pending action not found.");
    }
    if (row.status === "pending" && row.expiresAt.getTime() <= Date.now()) {
      await this.prisma.db.orm.public.PendingAction.where({
        id: row.id,
        status: "pending",
      }).updateAndCount({ status: "expired" });
      return this.toPublic({ ...row, status: "expired" });
    }
    return this.toPublic(row);
  }

  /**
   * Atomically claims `pending -> approved -> executing` so a double tap or retry
   * can NEVER execute the same send/write action twice.
   */
  async approveAndExecute(userId: string, actionId: string): Promise<PublicPendingAction> {
    const existing = await this.prisma.db.orm.public.PendingAction.first({
      id: actionId,
      userId,
    });
    if (!existing) {
      throw new ConnectorError("not_found", "Pending action not found.");
    }
    if (existing.status !== "pending") {
      throw new ConnectorError(
        "invalid_action_state",
        `This action is already ${existing.status}.`,
      );
    }
    if (existing.expiresAt.getTime() <= Date.now()) {
      await this.prisma.db.orm.public.PendingAction.where({
        id: actionId,
        userId,
        status: "pending",
      }).updateAndCount({ status: "expired" });
      await this.audit.record({
        userId,
        connectionId: existing.connectionId,
        connectorId: existing.connectorId,
        action: existing.action,
        result: "expired",
      });
      throw new ConnectorError("action_expired", "This approval has expired.");
    }

    // Atomic claim: only one concurrent approve request wins.
    const claimed = await this.prisma.db.orm.public.PendingAction.where({
      id: actionId,
      userId,
      status: "pending",
    }).updateAndCount({
      status: "approved",
      decidedAt: new Date(),
    });
    if (claimed === 0) {
      throw new ConnectorError(
        "invalid_action_state",
        "This action has already been processed.",
      );
    }

    const handler = this.registry.findAction(existing.connectorId, existing.action);
    if (!handler) {
      await this.markTerminal(actionId, "failed", undefined, "connector_not_found");
      throw new ConnectorError("connector_not_found", "Action handler is unavailable.");
    }

    let connection;
    let snapshot: Record<string, unknown>;
    try {
      connection = await this.connections.resolveConnectionRef(userId, {
        connectionId: existing.connectionId,
      });
      snapshot = this.cache.decryptJson<Record<string, unknown>>(existing.encryptedSnapshot);

      // Optional pre-flight verification (e.g. re-read thread for reply or draft before sending).
      if (handler.verifySnapshot) {
        const check = await handler.verifySnapshot({ userId, connection, snapshot });
        if (!check.valid) {
          await this.markTerminal(actionId, "failed", { reason: check.reason }, "snapshot_stale");
          await this.audit.record({
            userId,
            connectionId: existing.connectionId,
            connectorId: existing.connectorId,
            action: existing.action,
            result: "failed",
            errorCode: "snapshot_stale",
          });
          await this.appendConversationNote(
            userId,
            existing.connectionId,
            check.reason ?? "Cancelled because the message or draft changed before sending. Please review again.",
          );
          return this.getAction(userId, actionId);
        }
      }
    } catch (error) {
      const code = error instanceof ConnectorError ? error.code : "provider_error";
      await this.markTerminal(actionId, "failed", undefined, code);
      await this.audit.record({
        userId,
        connectionId: existing.connectionId,
        connectorId: existing.connectorId,
        action: existing.action,
        result: "failed",
        errorCode: code,
      });
      throw error;
    }

    // Transition approved -> executing.
    await this.prisma.db.orm.public.PendingAction.where({
      id: actionId,
      userId,
      status: "approved",
    }).updateAndCount({
      status: "executing",
    });

    try {
      const outcome = await handler.execute({ userId, connection, snapshot });
      await this.markTerminal(
        actionId,
        outcome.status,
        outcome.result,
        outcome.errorCode ?? null,
      );
      await this.audit.record({
        userId,
        connectionId: existing.connectionId,
        connectorId: existing.connectorId,
        action: existing.action,
        result: outcome.status === "executed" ? "completed" : outcome.status,
        vendorLogId: outcome.vendorLogId ?? null,
        errorCode: outcome.errorCode ?? null,
      });
      await this.appendConversationNote(userId, existing.connectionId, outcome.conversationMessage);
    } catch (error) {
      this.logger.error(`Action execution threw unexpectedly for ${actionId}: ${String(error)}`);
      await this.markTerminal(actionId, "unknown", undefined, "provider_error");
      await this.audit.record({
        userId,
        connectionId: existing.connectionId,
        connectorId: existing.connectorId,
        action: existing.action,
        result: "unknown",
        errorCode: "provider_error",
      });
      await this.appendConversationNote(
        userId,
        existing.connectionId,
        "I tried to carry out your approved action, but the result is unknown. Please check your account before retrying.",
      );
    }

    return this.getAction(userId, actionId);
  }

  async rejectAction(userId: string, actionId: string): Promise<PublicPendingAction> {
    const existing = await this.prisma.db.orm.public.PendingAction.first({
      id: actionId,
      userId,
    });
    if (!existing) {
      throw new ConnectorError("not_found", "Pending action not found.");
    }
    const updated = await this.prisma.db.orm.public.PendingAction.where({
      id: actionId,
      userId,
      status: "pending",
    }).updateAndCount({
      status: "rejected",
      decidedAt: new Date(),
    });
    if (updated === 0) {
      throw new ConnectorError(
        "invalid_action_state",
        `This action is already ${existing.status}.`,
      );
    }

    await this.audit.record({
      userId,
      connectionId: existing.connectionId,
      connectorId: existing.connectorId,
      action: existing.action,
      result: "rejected",
    });

    await this.appendConversationNote(
      userId,
      existing.connectionId,
      `Cancelled the pending action: ${((existing.preview as { title?: string })?.title) ?? existing.action}. Nothing was changed.`,
    );

    return this.getAction(userId, actionId);
  }

  private async markTerminal(
    actionId: string,
    status: "executed" | "failed" | "unknown",
    result?: Record<string, unknown>,
    errorCode?: string | null,
  ): Promise<void> {
    await this.prisma.db.orm.public.PendingAction.where({ id: actionId }).updateAndCount({
      status,
      ...(result !== undefined ? { result: result as never } : {}),
      errorCode: errorCode ?? null,
      executedAt: new Date(),
    });
  }

  private async appendConversationNote(
    userId: string,
    connectionId: string,
    text: string,
  ): Promise<void> {
    try {
      await this.prisma.db.orm.public.ChatMessage.create({
        id: randomUUID(),
        userId,
        role: "assistant",
        text,
        status: "finished",
        sourceConnectionId: connectionId,
      });
    } catch (error) {
      this.logger.warn(`Failed to append action result to chat: ${String(error)}`);
    }
  }

  private toPublic(row: {
    id: string;
    connectionId: string;
    capability: string;
    connectorId: string;
    action: string;
    preview: unknown;
    status: string;
    result: unknown;
    errorCode: string | null;
    expiresAt: Date;
    decidedAt: Date | null;
    executedAt: Date | null;
    createdAt: Date;
  }): PublicPendingAction {
    return {
      id: row.id,
      connectionId: row.connectionId,
      capability: row.capability,
      connectorId: row.connectorId,
      action: row.action,
      preview: row.preview as ActionPreview,
      status: row.status as PendingActionStatus,
      result: (row.result as Record<string, unknown> | null) ?? null,
      errorCode: row.errorCode,
      expiresAt: row.expiresAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      executedAt: row.executedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
