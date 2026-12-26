import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";

import { PrismaService } from "../../prisma.service.ts";
import { ConnectorRegistry } from "../platform/connector-registry.service.ts";
import { EncryptedCache } from "../platform/encrypted-cache.ts";
import type {
  ActionHandler,
  ActionPreview,
  ConnectorDefinition,
  DolphinTool,
  RoutineDefinition,
} from "../platform/types.ts";
import {
  EMAIL_CAPABILITY,
  getGmailAuthConfigId,
  getGmailToolkitVersion,
  GMAIL_ALLOWED_OPERATIONS,
  GMAIL_CONNECTOR_ID,
  GMAIL_REQUIRED_SCOPES,
  GMAIL_TOOLKIT,
  validatePersonalGmail,
} from "./adapters/composio-gmail/constants.ts";
import { EMAIL_PROVIDER, type EmailProvider } from "./email-provider.ts";
import { EmailService } from "./email.service.ts";
import type { ModifyAction, OutgoingSnapshot, Target } from "./types.ts";

const modifyActionEnum = z.enum([
  "archive",
  "unarchive",
  "markRead",
  "markUnread",
  "star",
  "unstar",
  "addLabel",
  "removeLabel",
  "markSpam",
  "unmarkSpam",
  "trash",
  "untrash",
]);

/**
 * Registers Gmail as a ConnectorDefinition on the shared ConnectorRegistry.
 * Shared platform code never references Gmail or email directly.
 */
@Injectable()
export class GmailConnector implements OnModuleInit {
  constructor(
    @Inject(ConnectorRegistry) private readonly registry: ConnectorRegistry,
    @Inject(EMAIL_PROVIDER) private readonly provider: EmailProvider,
    @Inject(EmailService) private readonly emailService: EmailService,
    @Inject(EncryptedCache) private readonly cache: EncryptedCache,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    const definition: ConnectorDefinition = {
      id: GMAIL_CONNECTOR_ID,
      capability: EMAIL_CAPABILITY,
      displayName: "Gmail",
      description: "Read, search, draft, organize, and send emails with your approval.",
      vendor: {
        toolkit: GMAIL_TOOLKIT,
        version: getGmailToolkitVersion(),
        authConfigId: getGmailAuthConfigId(),
      },
      allowedOperations: GMAIL_ALLOWED_OPERATIONS,
      requiredScopes: GMAIL_REQUIRED_SCOPES,
      validateExternalAccount: validatePersonalGmail,
      tools: this.buildTools(),
      actions: this.buildActions(),
      routines: this.buildRoutines(),
      maxConnectionsPerUser: 1,
      onDisconnect: async (userId: string, connectionId: string) => {
        // Spec section 13: delete email-sourced reminders on disconnect.
        await this.prisma.db.orm.public.Reminder.where({
          userId,
          sourceConnectionId: connectionId,
        }).deleteAll();
      },
    };

    this.registry.register(definition);
  }

  private buildTools(): DolphinTool[] {
    return [
      {
        name: "email_search",
        description: "Search the user's connected email inbox by query, sender, subject, date, unread or important status.",
        readOnly: true,
        subjectOf: (input) => (typeof input.query === "string" ? input.query.slice(0, 60) : "inbox"),
        inputSchema: z.object({
          query: z.string().optional(),
          from: z.string().optional(),
          subject: z.string().optional(),
          after: z.string().optional(),
          before: z.string().optional(),
          unreadOnly: z.boolean().optional(),
          importantOnly: z.boolean().optional(),
          labelIds: z.array(z.string()).optional(),
          maxResults: z.number().int().min(1).max(50).optional(),
          pageToken: z.string().optional(),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as {
            query?: string;
            from?: string;
            subject?: string;
            after?: string;
            before?: string;
            unreadOnly?: boolean;
            importantOnly?: boolean;
            labelIds?: string[];
            maxResults?: number;
            pageToken?: string;
            connectionId?: string;
          };
          const res = await this.emailService.searchEmails(
            userId,
            input,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            data: res.promptSafeSummary,
          };
        },
      },
      {
        name: "email_get_message",
        description: "Read a single email message by its ID.",
        readOnly: true,
        subjectOf: () => "an email",
        inputSchema: z.object({
          messageId: z.string().min(1),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as { messageId: string; connectionId?: string };
          const res = await this.emailService.getEmail(
            userId,
            input.messageId,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            data: res.promptSafeBody,
          };
        },
      },
      {
        name: "email_get_thread",
        description: "Read all messages in an email thread by thread ID.",
        readOnly: true,
        subjectOf: () => "an email thread",
        inputSchema: z.object({
          threadId: z.string().min(1),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as { threadId: string; connectionId?: string };
          const res = await this.emailService.getThread(
            userId,
            input.threadId,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            data: res.promptSafeThread,
          };
        },
      },
      {
        name: "email_list_labels",
        description: "List available labels in the user's email account.",
        readOnly: true,
        subjectOf: () => "email labels",
        inputSchema: z.object({
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as { connectionId?: string };
          const res = await this.emailService.listLabels(
            userId,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            data: res.labels,
          };
        },
      },
      {
        name: "email_create_draft",
        description: "Save a draft email in the user's Gmail account. Use only when the user asks to save a draft.",
        readOnly: false,
        subjectOf: (input) => (typeof input.subject === "string" ? input.subject.slice(0, 60) : "draft"),
        inputSchema: z.object({
          to: z.array(z.string().email()).min(1),
          cc: z.array(z.string().email()).optional(),
          bcc: z.array(z.string().email()).optional(),
          subject: z.string(),
          bodyText: z.string(),
          threadId: z.string().optional(),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as {
            to: string[];
            cc?: string[];
            bcc?: string[];
            subject: string;
            bodyText: string;
            threadId?: string;
            connectionId?: string;
          };
          const res = await this.emailService.createDraft(
            userId,
            input,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            data: { draftId: res.draft.id, subject: res.draft.subject },
          };
        },
      },
      {
        name: "email_update_draft",
        description: "Update an existing saved draft email.",
        readOnly: false,
        subjectOf: () => "update draft",
        inputSchema: z.object({
          draftId: z.string().min(1),
          to: z.array(z.string().email()).min(1),
          cc: z.array(z.string().email()).optional(),
          bcc: z.array(z.string().email()).optional(),
          subject: z.string(),
          bodyText: z.string(),
          threadId: z.string().optional(),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as {
            draftId: string;
            to: string[];
            cc?: string[];
            bcc?: string[];
            subject: string;
            bodyText: string;
            threadId?: string;
            connectionId?: string;
          };
          const res = await this.emailService.updateDraft(
            userId,
            input.draftId,
            input,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            data: { draftId: res.draft.id, subject: res.draft.subject },
          };
        },
      },
      {
        name: "email_request_send",
        description:
          "Request approval to send a new email, send an existing draft, reply to a thread, or forward a message. NEVER sends directly; always returns pending_approval.",
        readOnly: false,
        subjectOf: () => "send approval",
        inputSchema: z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("new"),
            to: z.array(z.string().email()).min(1),
            cc: z.array(z.string().email()).optional(),
            bcc: z.array(z.string().email()).optional(),
            subject: z.string().min(1),
            bodyText: z.string(),
            connectionId: z.string().uuid().optional(),
          }),
          z.object({
            kind: z.literal("draft"),
            draftId: z.string().min(1),
            connectionId: z.string().uuid().optional(),
          }),
          z.object({
            kind: z.literal("reply"),
            threadId: z.string().min(1),
            to: z.array(z.string().email()).min(1),
            cc: z.array(z.string().email()).optional(),
            bcc: z.array(z.string().email()).optional(),
            bodyText: z.string(),
            connectionId: z.string().uuid().optional(),
          }),
          z.object({
            kind: z.literal("forward"),
            messageId: z.string().min(1),
            to: z.array(z.string().email()).min(1),
            cc: z.array(z.string().email()).optional(),
            bcc: z.array(z.string().email()).optional(),
            bodyText: z.string().optional(),
            connectionId: z.string().uuid().optional(),
          }),
        ]),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as Parameters<EmailService["requestSend"]>[1] & {
            connectionId?: string;
          };
          const res = await this.emailService.requestSend(
            userId,
            input,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            pendingApproval: res.pendingApproval,
            data: {
              status: "pending_approval",
              actionId: res.pendingApproval.actionId,
              message:
                "Created a pending approval card. Do NOT say the email has been sent. Ask the user to approve it in Pending approvals.",
            },
          };
        },
      },
      {
        name: "email_modify",
        description:
          "Archive, unarchive, mark read/unread, star/unstar, add/remove label, untrash, unmark spam, trash, or mark as spam. Trash, spam, and any bulk change (or multi-message thread) require user approval first.",
        readOnly: false,
        subjectOf: (input) => (typeof input.action === "string" ? input.action : "email"),
        inputSchema: z.object({
          action: modifyActionEnum,
          targets: z
            .array(
              z.object({
                kind: z.enum(["message", "thread"]),
                id: z.string().min(1),
                labelIds: z.array(z.string()).optional(),
              }),
            )
            .min(1)
            .max(10),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ userId, connectionId }, raw) => {
          const input = raw as {
            action: ModifyAction;
            targets: Target[];
            connectionId?: string;
          };
          const res = await this.emailService.modify(
            userId,
            input.targets,
            input.action,
            input.connectionId ?? connectionId,
          );
          return {
            sourceConnectionId: res.sourceConnectionId,
            pendingApproval: res.pendingApproval,
            data: res,
          };
        },
      },
      {
        name: "email_propose_reminder",
        description:
          "Propose a follow-up reminder from an email. Never saves automatically — asks the user to confirm the title and date first.",
        readOnly: true,
        subjectOf: (input) => (typeof input.title === "string" ? input.title.slice(0, 60) : "reminder"),
        inputSchema: z.object({
          title: z.string().min(1).max(200),
          dueAt: z.string().min(1),
          connectionId: z.string().uuid().optional(),
        }),
        execute: async ({ connectionId }, raw) => {
          const input = raw as { title: string; dueAt: string; connectionId?: string };
          return {
            sourceConnectionId: input.connectionId ?? connectionId,
            data: {
              status: "confirmation_required",
              proposedTitle: input.title,
              proposedDueAt: input.dueAt,
              message:
                "Ask the user to confirm saving this reminder (title and date only). Only save it with remember after they say yes.",
            },
          };
        },
      },
    ];
  }

  private buildActions(): ActionHandler<any>[] {
    const buildOutgoingPreview = (snapshot: OutgoingSnapshot): ActionPreview => {
      const fields: { label: string; value: string }[] = [
        { label: "To", value: snapshot.to.join(", ") },
      ];
      if (snapshot.cc.length > 0) fields.push({ label: "CC", value: snapshot.cc.join(", ") });
      if (snapshot.bcc.length > 0) fields.push({ label: "BCC", value: snapshot.bcc.join(", ") });
      fields.push({ label: "Subject", value: snapshot.subject });

      const title =
        snapshot.kind === "reply"
          ? "Reply to email"
          : snapshot.kind === "forward"
            ? "Forward email"
            : snapshot.kind === "draft"
              ? "Send saved draft"
              : "Send email";

      return {
        title,
        summary: `${title} to ${snapshot.to.join(", ")}`,
        fields,
        body: snapshot.bodyText,
        ...(snapshot.kind === "forward" && snapshot.attachmentNames.length > 0
          ? { attachments: snapshot.attachmentNames }
          : {}),
        ...(snapshot.kind === "reply"
          ? { originalContext: `Replying to thread message ${snapshot.quotedMessageId}` }
          : snapshot.kind === "forward"
            ? { originalContext: `Forwarding message ${snapshot.messageId}` }
            : {}),
      };
    };

    const outgoingHandler = (action: string): ActionHandler<OutgoingSnapshot> => ({
      action,
      riskClass: "approval_required",
      buildPreview: buildOutgoingPreview,
      verifySnapshot: async ({ connection, snapshot }) => {
        const ctx = {
          ref: connection,
          toolkit: GMAIL_TOOLKIT,
          version: snapshot.toolkitVersion || getGmailToolkitVersion(),
        };
        if (snapshot.kind === "reply") {
          const thread = await this.provider.getThread(ctx, snapshot.threadId);
          if (thread.latestMessageId && thread.latestMessageId !== snapshot.quotedMessageId) {
            return {
              valid: false,
              reason:
                "Cancelled because a newer message arrived in that thread before you approved. Please review the updated thread and try again.",
            };
          }
        }
        if (snapshot.kind === "draft") {
          const draft = await this.provider.getDraft(ctx, snapshot.draftId);
          if (
            draft.subject !== snapshot.subject ||
            draft.bodyText !== snapshot.bodyText ||
            draft.to.join(",") !== snapshot.to.join(",")
          ) {
            return {
              valid: false,
              reason:
                "Cancelled because the saved draft was edited after approval was requested. Please review and try again.",
            };
          }
        }
        return { valid: true };
      },
      execute: async ({ connection, snapshot }) => {
        const ctx = {
          ref: connection,
          toolkit: GMAIL_TOOLKIT,
          version: snapshot.toolkitVersion || getGmailToolkitVersion(),
        };
        const result = await this.provider.sendEmail(ctx, snapshot);
        if (result.status === "unknown") {
          return {
            status: "unknown",
            vendorLogId: result.vendorLogId,
            conversationMessage:
              "Sending timed out, so I am not sure whether the email went out. Please check your Sent folder and Drafts before trying again.",
          };
        }
        if (result.status === "failed") {
          return {
            status: "failed",
            errorCode: result.errorCode,
            vendorLogId: result.vendorLogId,
            conversationMessage: "I could not send that email. Nothing was retried automatically.",
          };
        }
        return {
          status: "executed",
          result: { messageId: result.messageId, threadId: result.threadId },
          vendorLogId: result.vendorLogId,
          conversationMessage: `Sent "${snapshot.subject}" to ${snapshot.to.join(", ")}.`,
        };
      },
    });

    const modifyActionHandler = (action: string): ActionHandler<{
      toolkitVersion: string;
      modifyAction: ModifyAction;
      targets: Target[];
    }> => ({
      action,
      riskClass: "approval_required",
      buildPreview: (snapshot) => ({
        title: `${snapshot.modifyAction} (${snapshot.targets.length} item${snapshot.targets.length === 1 ? "" : "s"})`,
        summary: `Apply "${snapshot.modifyAction}" to ${snapshot.targets.length} email item${snapshot.targets.length === 1 ? "" : "s"}`,
        fields: [
          { label: "Action", value: snapshot.modifyAction },
          { label: "Count", value: String(snapshot.targets.length) },
          { label: "Targets", value: snapshot.targets.map((t) => `${t.kind}:${t.id}`).join(", ") },
        ],
      }),
      execute: async ({ connection, snapshot }) => {
        const ctx = {
          ref: connection,
          toolkit: GMAIL_TOOLKIT,
          version: snapshot.toolkitVersion || getGmailToolkitVersion(),
        };
        const successes: string[] = [];
        const failures: string[] = [];
        let lastUnknown = false;

        // Spec section 8: bulk changes run one tool call per message or thread; report partial failures.
        for (const target of snapshot.targets) {
          const res = await this.provider.modify(ctx, target, snapshot.modifyAction);
          if (res.status === "completed") successes.push(target.id);
          else if (res.status === "unknown") lastUnknown = true;
          else failures.push(target.id);
        }

        await this.cache.deleteByPrefix(`conn:${connection.connectionId}:`);

        if (lastUnknown) {
          return {
            status: "unknown",
            result: { successes, failures },
            conversationMessage: `Applied "${snapshot.modifyAction}" to ${successes.length} item(s); some results were unknown. Please check your inbox.`,
          };
        }
        if (failures.length > 0 && successes.length === 0) {
          return {
            status: "failed",
            result: { successes, failures },
            conversationMessage: `Could not apply "${snapshot.modifyAction}" to the selected item(s).`,
          };
        }
        return {
          status: "executed",
          result: { successes, failures },
          conversationMessage:
            failures.length > 0
              ? `Applied "${snapshot.modifyAction}" to ${successes.length} item(s). ${failures.length} failed.`
              : `Applied "${snapshot.modifyAction}" to ${successes.length} item(s).`,
        };
      },
    });

    return [
      outgoingHandler("send_email"),
      outgoingHandler("reply_email"),
      outgoingHandler("forward_email"),
      modifyActionHandler("trash_email"),
      modifyActionHandler("mark_spam"),
      modifyActionHandler("bulk_modify"),
    ];
  }

  private buildRoutines(): RoutineDefinition[] {
    return [
      {
        id: "check_new_email",
        description: "Poll inbox for new messages and notify with privacy-safe text.",
        run: async (ctx) => {
          const intervalMs = ctx.settings.checkIntervalHours * 60 * 60_000;
          const lastCheck = ctx.settings.lastCheckedAt?.getTime() ?? 0;
          if (Date.now() - lastCheck < intervalMs) return;

          // Overlap by 5 minutes to avoid missing boundary arrivals.
          const afterEpoch = Math.max(
            0,
            Math.floor(((lastCheck || Date.now() - intervalMs) - 5 * 60_000) / 1000),
          );
          const page = await this.provider.searchEmails(
            {
              ref: ctx.connection,
              toolkit: GMAIL_TOOLKIT,
              version: getGmailToolkitVersion(),
            },
            { query: `in:inbox after:${afterEpoch}`, maxResults: 15 },
          );

          const alreadyNotified = new Set(ctx.settings.notifiedItemIds);
          const newItems = page.items.filter((m) => m.id && !alreadyNotified.has(m.id));
          const updatedIds = [...ctx.settings.notifiedItemIds, ...newItems.map((m) => m.id)];

          if (ctx.settings.urgentNotifications && newItems.length > 0) {
            const hasUrgent = newItems.some((m) => m.isImportant || m.isUnread);
            if (hasUrgent) {
              // Spec section 9: push text contains NO sender, subject, or body.
              await ctx.notifyUser(
                "Email update",
                "You have an urgent email waiting in your inbox.",
                { screen: "/chat" },
              );
            }
          }

          await ctx.updateCursor({
            lastCheckedAt: new Date(),
            notifiedItemIds: updatedIds,
          });
        },
      },
      {
        id: "daily_summary",
        description: "Notify the user once per day when their daily email summary is ready.",
        run: async (ctx) => {
          if (!ctx.settings.dailySummaryEnabled) return;

          const now = new Date();
          const localDate = now.toLocaleDateString("en-CA", {
            timeZone: ctx.settings.timezone || "Asia/Kolkata",
          });
          if (ctx.settings.lastSummaryDate === localDate) return;

          const localTime = now.toLocaleTimeString("en-GB", {
            timeZone: ctx.settings.timezone || "Asia/Kolkata",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          });
          if (localTime < ctx.settings.dailySummaryTime) return;

          // Spec section 9: push text contains NO sender, subject, or body.
          await ctx.notifyUser(
            "Daily summary ready",
            "Open Dolphin to review your email summary for today.",
            { screen: "/chat" },
          );
          await ctx.updateCursor({ lastSummaryDate: localDate });
        },
      },
    ];
  }
}
