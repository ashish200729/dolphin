import { Inject, Injectable } from "@nestjs/common";

import {
  INTEGRATION_GATEWAY,
  type IntegrationGateway,
} from "../../../gateway/integration-gateway.ts";
import { ConnectorError } from "../../../platform/errors.ts";
import type { ConnectionCtx } from "../../../platform/types.ts";
import type { EmailProvider } from "../../email-provider.ts";
import type {
  DraftParams,
  Email,
  EmailDraft,
  EmailThread,
  Label,
  ModifyAction,
  OutgoingSnapshot,
  Page,
  ProviderCapabilities,
  SearchParams,
  Target,
  WriteResult,
} from "../../types.ts";

/**
 * Gmail adapter over the vendor-neutral IntegrationGateway.
 * Contains ALL Gmail-specific tool slugs, argument shapes, label IDs, and response mapping.
 * Does NOT import `@composio/core` directly.
 * Returns Dolphin domain types only — raw vendor responses never leave this adapter.
 */
@Injectable()
export class ComposioGmailProvider implements EmailProvider {
  constructor(@Inject(INTEGRATION_GATEWAY) private readonly gateway: IntegrationGateway) {}

  capabilities(): ProviderCapabilities {
    return {
      push: false, // Polling is used per spec section 9
      history: false,
      attachments: false, // Attachments are out of scope (except carrying originals on forward)
    };
  }

  async searchEmails(c: ConnectionCtx, p: SearchParams): Promise<Page<Email>> {
    const query = buildGmailQuery(p);
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_FETCH_EMAILS",
        version: c.version,
        args: {
          user_id: "me",
          ...(query ? { q: query } : {}),
          ...(p.labelIds?.length ? { label_ids: p.labelIds } : {}),
          max_results: Math.min(Math.max(p.maxResults ?? 20, 1), 50),
          ...(p.pageToken ? { page_token: p.pageToken } : {}),
          include_payload: true,
        },
      },
      { kind: "read" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    const rawMessages = extractArray(result.data, ["messages", "emails", "items"]);
    const nextPageToken = asString(
      result.data.nextPageToken ?? result.data.next_page_token,
    );

    return {
      items: rawMessages.map(mapRawEmail),
      ...(nextPageToken ? { nextPageToken } : {}),
    };
  }

  async getEmail(c: ConnectionCtx, messageId: string): Promise<Email> {
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        version: c.version,
        args: {
          user_id: "me",
          message_id: messageId,
          format: "full",
        },
      },
      { kind: "read" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    return mapRawEmail(result.data);
  }

  async getThread(c: ConnectionCtx, threadId: string): Promise<EmailThread> {
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
        version: c.version,
        args: {
          user_id: "me",
          thread_id: threadId,
        },
      },
      { kind: "read" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    const rawMessages = extractArray(result.data, ["messages", "emails"]);
    const messages = rawMessages.length > 0 ? rawMessages.map(mapRawEmail) : [mapRawEmail(result.data)];
    const subject = messages[0]?.subject ?? "";
    const latestMessageId = messages.at(-1)?.id ?? "";

    return {
      id: threadId,
      subject,
      messages,
      latestMessageId,
    };
  }

  async listLabels(c: ConnectionCtx): Promise<Label[]> {
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_LIST_LABELS",
        version: c.version,
        args: { user_id: "me" },
      },
      { kind: "read" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    const rawLabels = extractArray(result.data, ["labels", "items"]);
    return rawLabels.map((l) => ({
      id: asString(l.id) ?? "",
      name: asString(l.name) ?? asString(l.id) ?? "",
      type: asString(l.type) === "system" ? "system" : "user",
    }));
  }

  async getDraft(c: ConnectionCtx, draftId: string): Promise<EmailDraft> {
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_GET_DRAFT",
        version: c.version,
        args: { user_id: "me", id: draftId, format: "full" },
      },
      { kind: "read" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    return mapRawDraft(result.data, draftId);
  }

  async createDraft(c: ConnectionCtx, p: DraftParams): Promise<EmailDraft> {
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_CREATE_EMAIL_DRAFT",
        version: c.version,
        args: {
          user_id: "me",
          recipient_email: p.to[0] ?? "",
          ...(p.to.length > 1 ? { extra_recipients: p.to.slice(1) } : {}),
          ...(p.cc?.length ? { cc: p.cc } : {}),
          ...(p.bcc?.length ? { bcc: p.bcc } : {}),
          subject: p.subject,
          body: p.bodyText,
          ...(p.threadId ? { thread_id: p.threadId } : {}),
          is_html: false,
        },
      },
      { kind: "write" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    const id = asString(result.data.id ?? result.data.draft_id) ?? "";
    return {
      id,
      threadId: p.threadId,
      to: p.to,
      cc: p.cc ?? [],
      bcc: p.bcc ?? [],
      subject: p.subject,
      bodyText: p.bodyText,
    };
  }

  async updateDraft(c: ConnectionCtx, draftId: string, p: DraftParams): Promise<EmailDraft> {
    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName: "GMAIL_UPDATE_DRAFT",
        version: c.version,
        args: {
          user_id: "me",
          id: draftId,
          recipient_email: p.to[0] ?? "",
          ...(p.to.length > 1 ? { extra_recipients: p.to.slice(1) } : {}),
          ...(p.cc?.length ? { cc: p.cc } : {}),
          ...(p.bcc?.length ? { bcc: p.bcc } : {}),
          subject: p.subject,
          body: p.bodyText,
          ...(p.threadId ? { thread_id: p.threadId } : {}),
          is_html: false,
        },
      },
      { kind: "write" },
    );

    if (result.status !== "completed") {
      throw toConnectorError(result.status === "failed" ? result.error : "provider_error");
    }

    return {
      id: draftId,
      threadId: p.threadId,
      to: p.to,
      cc: p.cc ?? [],
      bcc: p.bcc ?? [],
      subject: p.subject,
      bodyText: p.bodyText,
    };
  }

  async sendEmail(c: ConnectionCtx, approved: OutgoingSnapshot): Promise<WriteResult> {
    let toolName: string;
    let args: Record<string, unknown>;

    switch (approved.kind) {
      case "new":
        toolName = "GMAIL_SEND_EMAIL";
        args = {
          user_id: "me",
          recipient_email: approved.to[0] ?? "",
          ...(approved.to.length > 1 ? { extra_recipients: approved.to.slice(1) } : {}),
          ...(approved.cc.length ? { cc: approved.cc } : {}),
          ...(approved.bcc.length ? { bcc: approved.bcc } : {}),
          subject: approved.subject,
          body: approved.bodyText,
          is_html: false,
        };
        break;
      case "draft":
        toolName = "GMAIL_SEND_DRAFT";
        args = {
          user_id: "me",
          draft_id: approved.draftId,
        };
        break;
      case "reply":
        toolName = "GMAIL_REPLY_TO_THREAD";
        args = {
          user_id: "me",
          thread_id: approved.threadId,
          recipient_email: approved.to[0] ?? "",
          ...(approved.to.length > 1 ? { extra_recipients: approved.to.slice(1) } : {}),
          cc: approved.cc,
          bcc: approved.bcc,
          message_body: approved.bodyText,
          is_html: false,
        };
        break;
      case "forward":
        toolName = "GMAIL_FORWARD_MESSAGE";
        args = {
          user_id: "me",
          message_id: approved.messageId,
          recipient_email: approved.to[0] ?? "",
          ...(approved.to.length > 1 ? { extra_recipients: approved.to.slice(1) } : {}),
          ...(approved.cc.length ? { cc: approved.cc } : {}),
          ...(approved.bcc.length ? { bcc: approved.bcc } : {}),
          ...(approved.bodyText ? { additional_text: approved.bodyText } : {}),
        };
        break;
    }

    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName,
        version: approved.toolkitVersion || c.version,
        args,
      },
      { kind: "write" },
    );

    if (result.status === "unknown") {
      return { status: "unknown", vendorLogId: result.vendorLogId };
    }
    if (result.status === "failed") {
      return {
        status: "failed",
        errorCode: result.error,
        vendorLogId: result.vendorLogId,
      };
    }

    return {
      status: "completed",
      messageId: asString(result.data.id ?? result.data.message_id ?? result.data.messageId),
      threadId: asString(result.data.threadId ?? result.data.thread_id),
      vendorLogId: result.vendorLogId,
    };
  }

  async modify(c: ConnectionCtx, target: Target, action: ModifyAction): Promise<WriteResult> {
    if (action === "trash" || action === "untrash") {
      const toolName =
        target.kind === "thread"
          ? action === "trash"
            ? "GMAIL_MOVE_THREAD_TO_TRASH"
            : "GMAIL_UNTRASH_THREAD"
          : action === "trash"
            ? "GMAIL_MOVE_TO_TRASH"
            : "GMAIL_UNTRASH_MESSAGE";
      const result = await this.gateway.execute<Record<string, unknown>>(
        c.ref,
        {
          toolkit: c.toolkit,
          toolName,
          version: c.version,
          args:
            target.kind === "thread"
              ? { user_id: "me", thread_id: target.id }
              : { user_id: "me", message_id: target.id },
        },
        { kind: "write" },
      );
      return toWriteResult(result);
    }

    const { add, remove } = labelsForAction(action, target.labelIds);
    const toolName =
      target.kind === "thread" ? "GMAIL_MODIFY_THREAD_LABELS" : "GMAIL_ADD_LABEL_TO_EMAIL";
    const args =
      target.kind === "thread"
        ? {
            user_id: "me",
            thread_id: target.id,
            add_label_ids: add,
            remove_label_ids: remove,
          }
        : {
            user_id: "me",
            message_id: target.id,
            add_label_ids: add,
            remove_label_ids: remove,
          };

    const result = await this.gateway.execute<Record<string, unknown>>(
      c.ref,
      {
        toolkit: c.toolkit,
        toolName,
        version: c.version,
        args,
      },
      { kind: "write" },
    );
    return toWriteResult(result);
  }
}

function labelsForAction(
  action: Exclude<ModifyAction, "trash" | "untrash">,
  customLabelIds: string[] = [],
): { add: string[]; remove: string[] } {
  switch (action) {
    case "archive":
      return { add: [], remove: ["INBOX"] };
    case "unarchive":
      return { add: ["INBOX"], remove: [] };
    case "markRead":
      return { add: [], remove: ["UNREAD"] };
    case "markUnread":
      return { add: ["UNREAD"], remove: [] };
    case "star":
      return { add: ["STARRED"], remove: [] };
    case "unstar":
      return { add: [], remove: ["STARRED"] };
    case "markSpam":
      return { add: ["SPAM"], remove: ["INBOX"] };
    case "unmarkSpam":
      return { add: ["INBOX"], remove: ["SPAM"] };
    case "addLabel":
      return { add: customLabelIds, remove: [] };
    case "removeLabel":
      return { add: [], remove: customLabelIds };
  }
}

function buildGmailQuery(p: SearchParams): string {
  const parts: string[] = [];
  if (p.query?.trim()) parts.push(p.query.trim());
  if (p.from?.trim()) parts.push(`from:${p.from.trim()}`);
  if (p.subject?.trim()) parts.push(`subject:(${p.subject.trim()})`);
  if (p.after?.trim()) parts.push(`after:${p.after.trim()}`);
  if (p.before?.trim()) parts.push(`before:${p.before.trim()}`);
  if (p.unreadOnly) parts.push("is:unread");
  if (p.importantOnly) parts.push("is:important");
  return parts.join(" ");
}

function mapRawEmail(raw: Record<string, unknown>): Email {
  const labelIds = asStringArray(raw.labelIds ?? raw.label_ids);
  const headers = extractHeaders(raw);
  const subject = asString(raw.subject) ?? headers.subject ?? "";
  const from = asString(raw.sender ?? raw.from) ?? headers.from ?? "";
  const to = normalizeAddressList(raw.to ?? raw.recipient ?? headers.to);
  const cc = normalizeAddressList(raw.cc ?? headers.cc);
  const bcc = normalizeAddressList(raw.bcc ?? headers.bcc);
  const bodyText =
    asString(raw.messageText ?? raw.body_text ?? raw.body ?? raw.text) ??
    extractBodyFromPayload(raw.payload) ??
    asString(raw.snippet) ??
    "";
  const attachmentNames = extractAttachmentNames(raw);

  return {
    id: asString(raw.messageId ?? raw.message_id ?? raw.id) ?? "",
    threadId: asString(raw.threadId ?? raw.thread_id) ?? "",
    from,
    to,
    cc,
    bcc,
    subject,
    snippet: asString(raw.snippet) ?? bodyText.slice(0, 180),
    bodyText: stripHtmlIfNeeded(bodyText),
    date: asString(raw.messageTimestamp ?? raw.date ?? raw.internalDate) ?? "",
    labelIds,
    isUnread: labelIds.includes("UNREAD"),
    isImportant: labelIds.includes("IMPORTANT"),
    isStarred: labelIds.includes("STARRED"),
    attachmentNames,
  };
}

function mapRawDraft(raw: Record<string, unknown>, fallbackId: string): EmailDraft {
  const msg = (raw.message ?? raw) as Record<string, unknown>;
  const mapped = mapRawEmail(msg);
  return {
    id: asString(raw.id ?? raw.draft_id) ?? fallbackId,
    messageId: mapped.id || undefined,
    threadId: mapped.threadId || undefined,
    to: mapped.to,
    cc: mapped.cc,
    bcc: mapped.bcc,
    subject: mapped.subject,
    bodyText: mapped.bodyText,
    updatedAt: asString(raw.updated_at ?? raw.updatedAt),
  };
}

function extractArray(
  data: Record<string, unknown>,
  keys: string[],
): Record<string, unknown>[] {
  for (const key of keys) {
    const val = data[key];
    if (Array.isArray(val)) {
      return val.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
    }
  }
  return [];
}

function extractHeaders(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const payload = raw.payload as { headers?: { name?: string; value?: string }[] } | undefined;
  if (!Array.isArray(payload?.headers)) return out;
  for (const h of payload.headers) {
    if (typeof h.name === "string" && typeof h.value === "string") {
      out[h.name.toLowerCase()] = h.value;
    }
  }
  return out;
}

function extractBodyFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as {
    mimeType?: string;
    body?: { data?: string };
    parts?: unknown[];
  };
  if (p.mimeType === "text/plain" && typeof p.body?.data === "string") {
    return decodeBase64Url(p.body.data);
  }
  if (Array.isArray(p.parts)) {
    for (const part of p.parts) {
      const found = extractBodyFromPayload(part);
      if (found) return found;
    }
  }
  if (typeof p.body?.data === "string") {
    return decodeBase64Url(p.body.data);
  }
  return undefined;
}

function extractAttachmentNames(raw: Record<string, unknown>): string[] {
  const names: string[] = [];
  const list = raw.attachmentList ?? raw.attachments;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === "string") names.push(item);
      else if (item && typeof item === "object") {
        const name = asString(
          (item as Record<string, unknown>).filename ??
            (item as Record<string, unknown>).name,
        );
        if (name) names.push(name);
      }
    }
  }
  return names;
}

function decodeBase64Url(data: string): string {
  try {
    const normalized = data.replaceAll("-", "+").replaceAll("_", "/");
    return Buffer.from(normalized, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function stripHtmlIfNeeded(input: string): string {
  if (!/<[a-z][\s\S]*>/i.test(input)) return input;
  // Remove remote images, scripts, styles and HTML tags for safe plain-text rendering.
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<img[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeAddressList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function toWriteResult(result: {
  status: "completed" | "failed" | "unknown";
  error?: string;
  vendorLogId?: string;
}): WriteResult {
  if (result.status === "unknown") return { status: "unknown", vendorLogId: result.vendorLogId };
  if (result.status === "failed") {
    return { status: "failed", errorCode: result.error, vendorLogId: result.vendorLogId };
  }
  return { status: "completed", vendorLogId: result.vendorLogId };
}

function toConnectorError(code: string): ConnectorError {
  switch (code) {
    case "auth_expired":
      return new ConnectorError("auth_expired", "Your Gmail connection expired. Please reconnect.");
    case "rate_limited":
      return new ConnectorError("rate_limited", "Gmail rate limit reached. Please try again shortly.");
    case "not_found":
      return new ConnectorError("not_found", "That email or thread was not found.");
    case "invalid_input":
      return new ConnectorError("invalid_input", "Invalid email request.");
    default:
      return new ConnectorError("provider_error", "Could not complete the email request.");
  }
}
