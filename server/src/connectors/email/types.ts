export interface ProviderCapabilities {
  push: boolean;
  history: boolean;
  attachments: boolean;
}

export interface EmailAddress {
  name?: string;
  email: string;
}

export interface Email {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  snippet: string;
  bodyText: string;
  date: string;
  labelIds: string[];
  isUnread: boolean;
  isImportant: boolean;
  isStarred: boolean;
  /** Attachment file names only — Dolphin never downloads or stores attachment bytes. */
  attachmentNames: string[];
}

export interface EmailThread {
  id: string;
  subject: string;
  messages: Email[];
  latestMessageId: string;
}

export interface Label {
  id: string;
  name: string;
  type: "system" | "user";
}

export interface EmailDraft {
  id: string;
  messageId?: string;
  threadId?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyText: string;
  updatedAt?: string;
}

export interface Page<T> {
  items: T[];
  nextPageToken?: string;
}

export interface SearchParams {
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
}

export interface DraftParams {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  threadId?: string;
  inReplyToMessageId?: string;
}

export type OutgoingSnapshot =
  | {
      kind: "new";
      toolkitVersion: string;
      to: string[];
      cc: string[];
      bcc: string[];
      subject: string;
      bodyText: string;
    }
  | {
      kind: "draft";
      toolkitVersion: string;
      draftId: string;
      to: string[];
      cc: string[];
      bcc: string[];
      subject: string;
      bodyText: string;
    }
  | {
      kind: "reply";
      toolkitVersion: string;
      threadId: string;
      quotedMessageId: string;
      to: string[];
      cc: string[];
      bcc: string[];
      subject: string;
      bodyText: string;
    }
  | {
      kind: "forward";
      toolkitVersion: string;
      messageId: string;
      to: string[];
      cc: string[];
      bcc: string[];
      subject: string;
      bodyText: string;
      attachmentNames: string[];
    };

export type ModifyAction =
  | "archive"
  | "unarchive"
  | "markRead"
  | "markUnread"
  | "star"
  | "unstar"
  | "addLabel"
  | "removeLabel"
  | "markSpam"
  | "unmarkSpam"
  | "trash"
  | "untrash";

export interface Target {
  kind: "message" | "thread";
  id: string;
  labelIds?: string[];
}

export interface WriteResult {
  status: "completed" | "failed" | "unknown";
  messageId?: string;
  threadId?: string;
  errorCode?: string;
  vendorLogId?: string;
}

/** Actions that require explicit Dolphin approval even for a single item. */
export const APPROVAL_REQUIRED_MODIFY_ACTIONS = new Set<ModifyAction>([
  "trash",
  "markSpam",
]);

export const MAX_BULK_ITEMS = 10; // Spec section 13 default: at most 10 emails or threads per request.
