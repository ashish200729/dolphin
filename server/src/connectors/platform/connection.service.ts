import { randomUUID } from "node:crypto";

import { Inject, Injectable, Logger } from "@nestjs/common";

import { NotificationsService } from "../../notifications/notifications.service.ts";
import { PrismaService } from "../../prisma.service.ts";
import { INTEGRATION_GATEWAY, type IntegrationGateway } from "../gateway/integration-gateway.ts";
import { AuditLog } from "./audit-log.service.ts";
import { ConnectorRegistry } from "./connector-registry.service.ts";
import { EncryptedCache } from "./encrypted-cache.ts";
import { ConnectorError } from "./errors.ts";
import type { ConnectionRef, ConnectionState } from "./types.ts";

const ATTEMPT_TTL_MS = 15 * 60_000; // 15 minutes

export interface PublicConnection {
  id: string;
  connectorId: string;
  capability: string;
  displayName: string;
  externalAccount: string;
  status: ConnectionState;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PublicConnectorSettings {
  connectionId: string;
  connectorId: string;
  routinesEnabled: boolean;
  checkIntervalHours: 3 | 4;
  urgentNotifications: boolean;
  dailySummaryEnabled: boolean;
  dailySummaryTime: string;
  timezone: string;
  lastCheckedAt: string | null;
}

/**
 * Shared connection lifecycle service for all connectors.
 * Holds ownership checks, single-use attempt verification, disconnect cleanup,
 * and reconnect-required notifications. Never exposes vendor connection IDs to clients or models.
 */
@Injectable()
export class ConnectionService {
  private readonly logger = new Logger(ConnectionService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectorRegistry) private readonly registry: ConnectorRegistry,
    @Inject(INTEGRATION_GATEWAY) private readonly gateway: IntegrationGateway,
    @Inject(EncryptedCache) private readonly cache: EncryptedCache,
    @Inject(AuditLog) private readonly audit: AuditLog,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  async listAvailableConnectors() {
    return this.registry.list().map((def) => ({
      id: def.id,
      capability: def.capability,
      displayName: def.displayName,
      description: def.description,
      maxConnectionsPerUser: def.maxConnectionsPerUser,
    }));
  }

  async listUserConnections(userId: string): Promise<PublicConnection[]> {
    const rows = await this.prisma.db.orm.public.ConnectorConnection.where({ userId }).all();
    return rows
      .filter((r) => r.status !== "disconnected")
      .map((row) => this.toPublic(row));
  }

  async startConnection(
    userId: string,
    connectorId: string,
    returnUrl: string,
  ): Promise<{ authorizationUrl: string; attemptId: string }> {
    const def = this.registry.require(connectorId);

    const existing = await this.prisma.db.orm.public.ConnectorConnection.where({
      userId,
      capability: def.capability,
    }).all();
    const activeExisting = existing.filter((r) => r.status !== "disconnected");
    if (activeExisting.length >= def.maxConnectionsPerUser) {
      throw new ConnectorError(
        "connection_limit_reached",
        `You already have the maximum number of ${def.displayName} connections (${def.maxConnectionsPerUser}). Disconnect it first to connect another account.`,
      );
    }

    const { authorizationUrl, vendorConnectionId } = await this.gateway.startConnection({
      userId,
      connectorId: def.id,
      authConfigId: def.vendor.authConfigId,
      returnUrl,
    });

    const attemptId = randomUUID();
    await this.prisma.db.orm.public.ConnectionAttempt.create({
      id: attemptId,
      userId,
      connectorId: def.id,
      vendorConnectionId,
      returnUrl,
      status: "pending",
      expiresAt: new Date(Date.now() + ATTEMPT_TTL_MS),
    });

    return { authorizationUrl, attemptId };
  }

  async completeConnection(
    userId: string,
    proof: string,
    connectorId?: string,
  ): Promise<PublicConnection> {
    if (!proof.trim()) {
      throw new ConnectorError("invalid_proof", "Missing verification proof.");
    }

    // Step 5: Redeem single-use session_uri against the JWT user's ID.
    // The vendor fails completion if a different user started the connection.
    const completed = await this.gateway.completeConnection({ userId, proof });
    const status = await this.gateway.getConnectionStatus(completed.vendorConnectionId);

    const def = connectorId
      ? this.registry.require(connectorId)
      : this.registry.list().find((d) => d.vendor.toolkit === completed.toolkitSlug) ??
        this.registry.list()[0];
    if (!def) {
      await this.safeAbortVendorConnection(completed.vendorConnectionId);
      throw new ConnectorError("connector_not_found", "Unknown connector.");
    }

    // Step 6: Validate ACTIVE, account policy (e.g. @gmail.com), and required scopes.
    if (status.status !== "active") {
      await this.safeAbortVendorConnection(completed.vendorConnectionId);
      throw new ConnectorError(
        "provider_error",
        "The account connection was not activated. Please try again.",
      );
    }

    const externalAccount = status.externalAccount ?? "";
    if (def.validateExternalAccount) {
      const check = def.validateExternalAccount(externalAccount);
      if (!check.valid) {
        await this.safeAbortVendorConnection(completed.vendorConnectionId);
        await this.audit.record({
          userId,
          connectorId: def.id,
          action: "connection_rejected_policy",
          result: "failed",
          errorCode: "account_policy_rejected",
        });
        throw new ConnectorError(
          "account_policy_rejected",
          check.reason ?? "This account is not supported.",
        );
      }
    }

    if (status.scopes.length > 0 && def.requiredScopes.length > 0) {
      const granted = new Set(status.scopes.map(normalizeScope));
      const missing = def.requiredScopes
        .map(normalizeScope)
        .filter((s) => !granted.has(s));
      if (missing.length > 0) {
        this.logger.warn(
          `Connection rejected for ${def.id}: missing scopes [${missing.join(", ")}] (granted: [${[...granted].join(", ")}])`,
        );
        await this.safeAbortVendorConnection(completed.vendorConnectionId);
        await this.audit.record({
          userId,
          connectorId: def.id,
          action: "connection_rejected_scopes",
          result: "failed",
          errorCode: "missing_required_scope",
        });
        throw new ConnectorError(
          "missing_required_scope",
          "Required permissions were not granted. Please try again and accept the requested permissions.",
        );
      }
    }

    // Clean up any stale disconnected row for (userId, capability) before inserting.
    const existingRows = await this.prisma.db.orm.public.ConnectorConnection.where({
      userId,
      capability: def.capability,
    }).all();
    for (const row of existingRows) {
      if (row.status === "disconnected") {
        await this.prisma.db.orm.public.ConnectorConnection.where({ id: row.id }).deleteAll();
      } else {
        await this.safeAbortVendorConnection(completed.vendorConnectionId);
        throw new ConnectorError(
          "connection_limit_reached",
          `You already have an active ${def.displayName} connection.`,
        );
      }
    }

    const profile = await this.prisma.db.orm.public.UserProfile.first({ id: userId });
    const timezone = profile?.timezone ?? "Asia/Kolkata";

    const connectionId = randomUUID();
    const created = await this.prisma.db.orm.public.ConnectorConnection.create({
      id: connectionId,
      userId,
      connectorId: def.id,
      capability: def.capability,
      vendor: this.gateway.vendor,
      vendorConnectionId: completed.vendorConnectionId,
      externalAccount: externalAccount || `${def.displayName} account`,
      scopes: status.scopes,
      status: "active",
    });

    // All routines start OFF until the user explicitly opts in.
    await this.prisma.db.orm.public.ConnectorSetting.create({
      id: randomUUID(),
      userId,
      connectionId,
      connectorId: def.id,
      routinesEnabled: false,
      checkIntervalHours: 3,
      urgentNotifications: true,
      dailySummaryEnabled: false,
      dailySummaryTime: "08:00",
      timezone,
      notifiedItemIds: [],
    });

    // Mark matching pending attempts completed.
    const attempts = await this.prisma.db.orm.public.ConnectionAttempt.where({
      userId,
      status: "pending",
    }).all();
    for (const attempt of attempts) {
      if (
        attempt.connectorId === def.id ||
        attempt.vendorConnectionId === completed.vendorConnectionId
      ) {
        await this.prisma.db.orm.public.ConnectionAttempt.where({ id: attempt.id }).updateAndCount({
          status: "completed",
        });
      }
    }

    await this.audit.record({
      userId,
      connectionId,
      connectorId: def.id,
      action: "connection_activated",
      result: "completed",
    });

    return this.toPublic(created);
  }

  async resolveConnectionRef(
    userId: string,
    options: { connectionId?: string; capability?: string } = {},
  ): Promise<ConnectionRef> {
    const rows = options.connectionId
      ? await this.prisma.db.orm.public.ConnectorConnection.where({
          id: options.connectionId,
          userId,
        }).all()
      : await this.prisma.db.orm.public.ConnectorConnection.where({
          userId,
          ...(options.capability ? { capability: options.capability } : {}),
        }).all();

    const row = rows.find((r) => r.status !== "disconnected");
    if (!row) {
      throw new ConnectorError(
        "connection_not_found",
        "No matching connected account was found for your profile.",
      );
    }
    if (row.status === "reconnect_required") {
      throw new ConnectorError(
        "reconnect_required",
        "Your connection has expired. Please reconnect in Connections.",
      );
    }
    if (row.status !== "active") {
      throw new ConnectorError("connection_not_found", "Connection is no longer active.");
    }

    const def = this.registry.require(row.connectorId);
    return {
      userId: row.userId,
      connectionId: row.id,
      vendorConnectionId: row.vendorConnectionId,
      connectorId: row.connectorId,
      capability: row.capability,
      externalAccount: row.externalAccount,
      allowedOperations: new Set(def.allowedOperations),
    };
  }

  async getSettings(userId: string, connectionId: string): Promise<PublicConnectorSettings> {
    const conn = await this.prisma.db.orm.public.ConnectorConnection.first({
      id: connectionId,
      userId,
    });
    if (!conn || conn.status === "disconnected") {
      throw new ConnectorError("connection_not_found", "Connection not found.");
    }
    const settings = await this.prisma.db.orm.public.ConnectorSetting.first({
      connectionId,
      userId,
    });
    if (!settings) {
      throw new ConnectorError("not_found", "Settings not found for this connection.");
    }
    return this.toPublicSettings(settings);
  }

  async updateSettings(
    userId: string,
    connectionId: string,
    patch: {
      routinesEnabled?: boolean;
      checkIntervalHours?: 3 | 4;
      urgentNotifications?: boolean;
      dailySummaryEnabled?: boolean;
      dailySummaryTime?: string;
      timezone?: string;
    },
  ): Promise<PublicConnectorSettings> {
    const existing = await this.prisma.db.orm.public.ConnectorSetting.first({
      connectionId,
      userId,
    });
    if (!existing) {
      throw new ConnectorError("connection_not_found", "Connection settings not found.");
    }

    // Per spec section 9: turning off email checking turns urgent notifications off.
    const nextRoutinesEnabled = patch.routinesEnabled ?? existing.routinesEnabled;
    const nextUrgent = nextRoutinesEnabled
      ? (patch.urgentNotifications ?? existing.urgentNotifications)
      : false;

    const updated = await this.prisma.db.orm.public.ConnectorSetting.where({
      id: existing.id,
    }).updateAndCount({
      routinesEnabled: nextRoutinesEnabled,
      checkIntervalHours: patch.checkIntervalHours ?? existing.checkIntervalHours,
      urgentNotifications: nextUrgent,
      dailySummaryEnabled: nextRoutinesEnabled
        ? (patch.dailySummaryEnabled ?? existing.dailySummaryEnabled)
        : false,
      dailySummaryTime: patch.dailySummaryTime ?? existing.dailySummaryTime,
      timezone: patch.timezone ?? existing.timezone,
    });
    void updated;

    const fresh = await this.prisma.db.orm.public.ConnectorSetting.first({ id: existing.id });
    if (!fresh) throw new ConnectorError("not_found", "Settings not found.");
    return this.toPublicSettings(fresh);
  }

  async disconnect(
    userId: string,
    connectionId: string,
  ): Promise<{ disconnected: boolean; revoked: boolean; warning?: string }> {
    const conn = await this.prisma.db.orm.public.ConnectorConnection.first({
      id: connectionId,
      userId,
    });
    if (!conn || conn.status === "disconnected") {
      throw new ConnectorError("connection_not_found", "Connection not found.");
    }

    // Mark revoking so no new tool calls or routines run.
    await this.prisma.db.orm.public.ConnectorConnection.where({ id: conn.id }).updateAndCount({
      status: "revoking",
    });

    const { revoked, deleted } = await this.gateway.disconnect(conn.vendorConnectionId);

    // Stop routines and remove cursor.
    await this.prisma.db.orm.public.ConnectorSetting.where({ connectionId: conn.id }).deleteAll();

    // Cancel pending actions for this connection.
    await this.prisma.db.orm.public.PendingAction.where({
      connectionId: conn.id,
      userId,
      status: "pending",
    }).updateAndCount({
      status: "expired",
      decidedAt: new Date(),
    });

    // Clear encrypted cache entries for this connection.
    await this.cache.deleteByPrefix(`conn:${conn.id}:`);

    // Domain cleanup hook (e.g. delete reminders tagged with this connection).
    const def = this.registry.get(conn.connectorId);
    if (def) {
      await def.onDisconnect(userId, conn.id).catch((err: unknown) => {
        this.logger.warn(`onDisconnect hook failed for ${conn.connectorId}: ${String(err)}`);
      });
    }

    // Mark disconnected only when deleted from vendor (or keep revoking to allow retry).
    await this.prisma.db.orm.public.ConnectorConnection.where({ id: conn.id }).updateAndCount({
      status: deleted ? "disconnected" : "revoking",
    });
    if (deleted) {
      await this.prisma.db.orm.public.ConnectorConnection.where({ id: conn.id }).deleteAll();
    }

    await this.audit.record({
      userId,
      connectionId: conn.id,
      connectorId: conn.connectorId,
      action: "connection_disconnected",
      result: revoked ? "revoked" : "completed",
    });

    return {
      disconnected: deleted,
      revoked,
      ...(!revoked
        ? {
            warning:
              "Disconnected locally, but automatic revocation could not be confirmed. Remove Dolphin/Composio access in your Google Account settings.",
          }
        : {}),
    };
  }

  async markReconnectRequiredByVendorId(vendorConnectionId: string): Promise<void> {
    const conn = await this.prisma.db.orm.public.ConnectorConnection.first({
      vendorConnectionId,
    });
    if (!conn || conn.status !== "active") return;
    await this.markReconnectRequired(conn.id, conn.userId, conn.connectorId);
  }

  async markReconnectRequired(
    connectionId: string,
    userId: string,
    connectorId: string,
  ): Promise<void> {
    await this.prisma.db.orm.public.ConnectorConnection.where({
      id: connectionId,
      userId,
    }).updateAndCount({
      status: "reconnect_required",
    });

    // Stop routines while expired.
    await this.prisma.db.orm.public.ConnectorSetting.where({
      connectionId,
      userId,
    }).updateAndCount({
      routinesEnabled: false,
      urgentNotifications: false,
      dailySummaryEnabled: false,
    });

    await this.audit.record({
      userId,
      connectionId,
      connectorId,
      action: "connection_reconnect_required",
      result: "failed",
      errorCode: "auth_expired",
    });

    const def = this.registry.get(connectorId);
    await this.notifications.sendToUser(userId, {
      title: `${def?.displayName ?? "Connection"} needs reconnecting`,
      body: "Please open Connections in Dolphin to reconnect your account.",
      data: { screen: "/connections" },
    });
  }

  private async safeAbortVendorConnection(vendorConnectionId: string): Promise<void> {
    await this.gateway.disconnect(vendorConnectionId).catch(() => {});
  }

  private toPublic(row: {
    id: string;
    connectorId: string;
    capability: string;
    externalAccount: string;
    status: string;
    scopes: readonly string[];
    createdAt: Date;
    updatedAt: Date;
  }): PublicConnection {
    const def = this.registry.get(row.connectorId);
    return {
      id: row.id,
      connectorId: row.connectorId,
      capability: row.capability,
      displayName: def?.displayName ?? row.connectorId,
      externalAccount: row.externalAccount,
      status: row.status as ConnectionState,
      scopes: [...row.scopes],
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toPublicSettings(row: {
    connectionId: string;
    connectorId: string;
    routinesEnabled: boolean;
    checkIntervalHours: number;
    urgentNotifications: boolean;
    dailySummaryEnabled: boolean;
    dailySummaryTime: string;
    timezone: string;
    lastCheckedAt: Date | null;
  }): PublicConnectorSettings {
    return {
      connectionId: row.connectionId,
      connectorId: row.connectorId,
      routinesEnabled: row.routinesEnabled,
      checkIntervalHours: row.checkIntervalHours === 4 ? 4 : 3,
      urgentNotifications: row.urgentNotifications,
      dailySummaryEnabled: row.dailySummaryEnabled,
      dailySummaryTime: row.dailySummaryTime,
      timezone: row.timezone,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    };
  }
}

function normalizeScope(scope: string): string {
  const s = scope.trim();
  if (s === "https://www.googleapis.com/auth/userinfo.email") return "email";
  if (s === "https://www.googleapis.com/auth/userinfo.profile") return "profile";
  return s;
}
