import { createHash } from "node:crypto";

import { Inject, Injectable } from "@nestjs/common";

import { ActionService } from "../platform/action.service.ts";
import { AuditLog } from "../platform/audit-log.service.ts";
import { ConnectionService } from "../platform/connection.service.ts";
import { ContentTagger } from "../platform/content-tagger.ts";
import { EncryptedCache } from "../platform/encrypted-cache.ts";
import { ConnectorError } from "../platform/errors.ts";
import type { ConnectionCtx } from "../platform/types.ts";
import {
  getGmailToolkitVersion,
  GMAIL_CONNECTOR_ID,
  GMAIL_TOOLKIT,
} from "./adapters/composio-gmail/constants.ts";
import { EMAIL_PROVIDER, type EmailProvider } from "./email-provider.ts";
import {
  APPROVAL_REQUIRED_MODIFY_ACTIONS,
  type DraftParams,
  type Email,
  type EmailDraft,
  type EmailThread,
  type Label,
  MAX_BULK_ITEMS,
  type ModifyAction,
  type OutgoingSnapshot,
  type Page,
  type SearchParams,
  type Target,
} from "./types.ts";

const CACHE_TTL_SECONDS = 10 * 60; // 10 minutes per spec section 13

/**
 * Domain service for email capability.
 * Enforces ownership, approval policy, bulk limits, content tagging, encrypted caching,
 * audit logging, and reconnect-required handling on auth expiry.
 */
@Injectable()
export class EmailService {
  constructor(
    @Inject(EMAIL_PROVIDER) private readonly provider: EmailProvider,
    @Inject(ConnectionService) private readonly connections: ConnectionService,
    @Inject(ActionService) private readonly actions: ActionService,
    @Inject(EncryptedCache) private readonly cache: EncryptedCache,
    @Inject(ContentTagger) private readonly tagger: ContentTagger,
    @Inject(AuditLog) private readonly audit: AuditLog,
  ) {}

  private async resolveCtx(userId: string, connectionId?: string): Promise<ConnectionCtx> {
    const ref = await this.connections.resolveConnectionRef(userId, {
      connectionId,
      capability: "email",
    });
    return {
      ref,
      toolkit: GMAIL_TOOLKIT,
      version: getGmailToolkitVersion(),
    };
  }

  private async withAuthGuard<T>(ctx: ConnectionCtx, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "auth_expired") {
        await this.connections.markReconnectRequired(
          ctx.ref.connectionId,
          ctx.ref.userId,
          ctx.ref.connectorId,
        );
      }
      throw error;
    }
  }

  async searchEmails(
    userId: string,
    params: SearchParams,
    connectionId?: string,
  ): Promise<{ sourceConnectionId: string; page: Page<Email>; promptSafeSummary: string }> {
    const ctx = await this.resolveCtx(userId, connectionId);
    const cacheKey = `conn:${ctx.ref.connectionId}:search:${hashKey(params)}`;
    const cached = await this.cache.get<Page<Email>>(cacheKey);

    const page =
      cached ??
      (await this.withAuthGuard(ctx, () => this.provider.searchEmails(ctx, params)));

    if (!cached) {
      await this.cache.set(cacheKey, page, CACHE_TTL_SECONDS);
    }

    await this.audit.record({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: ctx.ref.connectorId,
      action: "email_search",
      targetIds: page.items.map((m) => m.id).slice(0, 20),
      result: "completed",
    });

    const formatted = page.items
      .map(
        (m) =>
          `[${m.id}] From: ${m.from} | Subject: ${m.subject} | Date: ${m.date} | Unread: ${m.isUnread}\nSnippet: ${m.snippet}`,
      )
      .join("\n---\n");

    return {
      sourceConnectionId: ctx.ref.connectionId,
      page,
      promptSafeSummary: this.tagger.wrapUntrusted("email_search", formatted || "(No emails found)"),
    };
  }

  async getEmail(
    userId: string,
    messageId: string,
    connectionId?: string,
  ): Promise<{ sourceConnectionId: string; email: Email; promptSafeBody: string }> {
    const ctx = await this.resolveCtx(userId, connectionId);
    const cacheKey = `conn:${ctx.ref.connectionId}:msg:${messageId}`;
    const cached = await this.cache.get<Email>(cacheKey);

    const email =
      cached ?? (await this.withAuthGuard(ctx, () => this.provider.getEmail(ctx, messageId)));
    if (!cached) {
      await this.cache.set(cacheKey, email, CACHE_TTL_SECONDS);
    }

    await this.audit.record({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: ctx.ref.connectorId,
      action: "email_get_message",
      targetIds: [messageId],
      result: "completed",
    });

    return {
      sourceConnectionId: ctx.ref.connectionId,
      email,
      promptSafeBody: this.tagger.wrapUntrusted(
        `email_message:${email.id}`,
        `From: ${email.from}\nTo: ${email.to.join(", ")}\nCc: ${email.cc.join(", ")}\nSubject: ${email.subject}\nDate: ${email.date}\nAttachments: ${email.attachmentNames.join(", ") || "none"}\n\n${email.bodyText}`,
      ),
    };
  }

  async getThread(
    userId: string,
    threadId: string,
    connectionId?: string,
  ): Promise<{ sourceConnectionId: string; thread: EmailThread; promptSafeThread: string }> {
    const ctx = await this.resolveCtx(userId, connectionId);
    const cacheKey = `conn:${ctx.ref.connectionId}:thread:${threadId}`;
    const cached = await this.cache.get<EmailThread>(cacheKey);

    const thread =
      cached ?? (await this.withAuthGuard(ctx, () => this.provider.getThread(ctx, threadId)));
    if (!cached) {
      await this.cache.set(cacheKey, thread, CACHE_TTL_SECONDS);
    }

    await this.audit.record({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: ctx.ref.connectorId,
      action: "email_get_thread",
      targetIds: [threadId],
      result: "completed",
    });

    const formatted = thread.messages
      .map(
        (m) =>
          `[${m.id}] From: ${m.from} | To: ${m.to.join(", ")} | Date: ${m.date}\n${m.bodyText}`,
      )
      .join("\n===\n");

    return {
      sourceConnectionId: ctx.ref.connectionId,
      thread,
      promptSafeThread: this.tagger.wrapUntrusted(`email_thread:${thread.id}`, formatted),
    };
  }

  async listLabels(
    userId: string,
    connectionId?: string,
  ): Promise<{ sourceConnectionId: string; labels: Label[] }> {
    const ctx = await this.resolveCtx(userId, connectionId);
    const labels = await this.withAuthGuard(ctx, () => this.provider.listLabels(ctx));
    return { sourceConnectionId: ctx.ref.connectionId, labels };
  }

  async createDraft(
    userId: string,
    params: DraftParams,
    connectionId?: string,
  ): Promise<{ sourceConnectionId: string; draft: EmailDraft }> {
    const ctx = await this.resolveCtx(userId, connectionId);
    const draft = await this.withAuthGuard(ctx, () => this.provider.createDraft(ctx, params));
    await this.audit.record({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: ctx.ref.connectorId,
      action: "email_create_draft",
      targetIds: draft.id ? [draft.id] : [],
      result: "completed",
    });
    return { sourceConnectionId: ctx.ref.connectionId, draft };
  }

  async updateDraft(
    userId: string,
    draftId: string,
    params: DraftParams,
    connectionId?: string,
  ): Promise<{ sourceConnectionId: string; draft: EmailDraft }> {
    const ctx = await this.resolveCtx(userId, connectionId);
    const draft = await this.withAuthGuard(ctx, () =>
      this.provider.updateDraft(ctx, draftId, params),
    );
    await this.audit.record({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: ctx.ref.connectorId,
      action: "email_update_draft",
      targetIds: [draftId],
      result: "completed",
    });
    return { sourceConnectionId: ctx.ref.connectionId, draft };
  }

  /**
   * NEVER sends directly. Always builds an immutable snapshot and creates a pending approval.
   */
  async requestSend(
    userId: string,
    input:
      | { kind: "new"; to: string[]; cc?: string[]; bcc?: string[]; subject: string; bodyText: string }
      | { kind: "draft"; draftId: string }
      | { kind: "reply"; threadId: string; to: string[]; cc?: string[]; bcc?: string[]; bodyText: string }
      | { kind: "forward"; messageId: string; to: string[]; cc?: string[]; bcc?: string[]; bodyText?: string },
    connectionId?: string,
  ) {
    const ctx = await this.resolveCtx(userId, connectionId);
    let snapshot: OutgoingSnapshot;
    let actionName: string;
    let targetIds: string[] = [];

    if (input.kind === "new") {
      actionName = "send_email";
      snapshot = {
        kind: "new",
        toolkitVersion: ctx.version,
        to: input.to,
        cc: input.cc ?? [],
        bcc: input.bcc ?? [],
        subject: input.subject,
        bodyText: input.bodyText,
      };
    } else if (input.kind === "draft") {
      actionName = "send_email";
      const draft = await this.withAuthGuard(ctx, () =>
        this.provider.getDraft(ctx, input.draftId),
      );
      targetIds = [draft.id];
      snapshot = {
        kind: "draft",
        toolkitVersion: ctx.version,
        draftId: draft.id,
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        bodyText: draft.bodyText,
      };
    } else if (input.kind === "reply") {
      actionName = "reply_email";
      const thread = await this.withAuthGuard(ctx, () =>
        this.provider.getThread(ctx, input.threadId),
      );
      targetIds = [thread.id];
      snapshot = {
        kind: "reply",
        toolkitVersion: ctx.version,
        threadId: thread.id,
        quotedMessageId: thread.latestMessageId,
        to: input.to,
        cc: input.cc ?? [],
        bcc: input.bcc ?? [],
        subject: thread.subject,
        bodyText: input.bodyText,
      };
    } else {
      actionName = "forward_email";
      const original = await this.withAuthGuard(ctx, () =>
        this.provider.getEmail(ctx, input.messageId),
      );
      targetIds = [original.id];
      snapshot = {
        kind: "forward",
        toolkitVersion: ctx.version,
        messageId: original.id,
        to: input.to,
        cc: input.cc ?? [],
        bcc: input.bcc ?? [],
        subject: original.subject.startsWith("Fwd:") ? original.subject : `Fwd: ${original.subject}`,
        bodyText: input.bodyText ?? "",
        attachmentNames: original.attachmentNames,
      };
    }

    const pending = await this.actions.createPendingAction({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: GMAIL_CONNECTOR_ID,
      capability: "email",
      action: actionName,
      snapshot: snapshot as unknown as Record<string, unknown>,
      targetIds,
    });

    return {
      sourceConnectionId: ctx.ref.connectionId,
      pendingApproval: {
        actionId: pending.id,
        action: pending.action,
        summary: pending.preview.summary,
      },
    };
  }

  /**
   * Enforces Spec Section 8 approval matrix:
   *  - trash, markSpam -> ALWAYS approval required
   *  - more than 1 target (or thread with >1 message) -> ALWAYS approval required (bulk override)
   *  - single non-bulk archive/unarchive/read/unread/star/unstar/label/untrash/unmarkSpam -> direct
   */
  async modify(
    userId: string,
    targets: Target[],
    action: ModifyAction,
    connectionId?: string,
  ) {
    if (targets.length === 0) {
      throw new ConnectorError("invalid_input", "No email or thread specified.");
    }
    if (targets.length > MAX_BULK_ITEMS) {
      throw new ConnectorError(
        "bulk_limit_exceeded",
        `You can modify at most ${MAX_BULK_ITEMS} emails or threads per request.`,
      );
    }

    const ctx = await this.resolveCtx(userId, connectionId);
    let isBulk = targets.length > 1;

    // A thread action affecting several messages counts as bulk (Spec Section 8).
    if (!isBulk && targets[0].kind === "thread") {
      try {
        const thread = await this.withAuthGuard(ctx, () =>
          this.provider.getThread(ctx, targets[0].id),
        );
        if (thread.messages.length > 1) isBulk = true;
      } catch {
        // Conservatively require approval when thread size cannot be confirmed.
        isBulk = true;
      }
    }

    const needsApproval = isBulk || APPROVAL_REQUIRED_MODIFY_ACTIONS.has(action);
    if (needsApproval) {
      const actionName =
        isBulk ? "bulk_modify" : action === "trash" ? "trash_email" : "mark_spam";
      const pending = await this.actions.createPendingAction({
        userId,
        connectionId: ctx.ref.connectionId,
        connectorId: GMAIL_CONNECTOR_ID,
        capability: "email",
        action: actionName,
        snapshot: {
          toolkitVersion: ctx.version,
          modifyAction: action,
          targets,
        },
        targetIds: targets.map((t) => t.id),
      });
      return {
        sourceConnectionId: ctx.ref.connectionId,
        status: "pending_approval" as const,
        pendingApproval: {
          actionId: pending.id,
          action: pending.action,
          summary: pending.preview.summary,
        },
      };
    }

    const target = targets[0];
    const result = await this.withAuthGuard(ctx, () =>
      this.provider.modify(ctx, target, action),
    );
    await this.cache.deleteByPrefix(`conn:${ctx.ref.connectionId}:`);
    await this.audit.record({
      userId,
      connectionId: ctx.ref.connectionId,
      connectorId: ctx.ref.connectorId,
      action: `email_modify_${action}`,
      targetIds: [target.id],
      result: result.status,
      vendorLogId: result.vendorLogId,
      errorCode: result.errorCode,
    });

    return {
      sourceConnectionId: ctx.ref.connectionId,
      status: result.status,
      targetId: target.id,
      action,
    };
  }
}

function hashKey(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex").slice(0, 16);
}
