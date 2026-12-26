import { randomUUID } from "node:crypto";

import { Inject, Injectable, Logger } from "@nestjs/common";

import { PrismaService } from "../../prisma.service.ts";

export interface AuditRecordInput {
  userId: string;
  connectionId?: string | null;
  connectorId: string;
  action: string;
  targetIds?: string[];
  result:
    | "completed"
    | "failed"
    | "unknown"
    | "pending_approval"
    | "rejected"
    | "expired"
    | "revoked";
  vendorLogId?: string | null;
  errorCode?: string | null;
}

/**
 * Content-free audit log for connector actions.
 * Never records email bodies, subjects, recipient names, tokens, or vendor API keys.
 */
@Injectable()
export class AuditLog {
  private readonly logger = new Logger(AuditLog.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async record(entry: AuditRecordInput): Promise<void> {
    try {
      await this.prisma.db.orm.public.AuditLogEntry.create({
        id: randomUUID(),
        userId: entry.userId,
        connectionId: entry.connectionId ?? null,
        connectorId: entry.connectorId,
        action: entry.action,
        targetIds: entry.targetIds ?? [],
        result: entry.result,
        vendorLogId: entry.vendorLogId ?? null,
        errorCode: entry.errorCode ?? null,
      });
    } catch (error) {
      // Audit failures must not leak content or silently break user-facing responses.
      this.logger.warn(
        `Failed to write audit log for ${entry.connectorId}/${entry.action}: ${String(error)}`,
      );
    }
  }
}
