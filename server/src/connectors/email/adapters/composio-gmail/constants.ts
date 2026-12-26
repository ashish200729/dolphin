export const GMAIL_CONNECTOR_ID = "gmail";
export const EMAIL_CAPABILITY = "email";
export const GMAIL_TOOLKIT = "gmail";

/**
 * Pinned Gmail toolkit version (upgrade deliberately after contract tests pass).
 * Override via COMPOSIO_GMAIL_TOOLKIT_VERSION if pinned to another dated snapshot.
 */
export const DEFAULT_GMAIL_TOOLKIT_VERSION = "20260401_00";

export function getGmailToolkitVersion(): string {
  return (process.env.COMPOSIO_GMAIL_TOOLKIT_VERSION ?? "").trim() || DEFAULT_GMAIL_TOOLKIT_VERSION;
}

export function getGmailAuthConfigId(): string {
  return (process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID ?? "").trim();
}

export const GMAIL_REQUIRED_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.modify",
];

/**
 * Exact allowlist of Composio Gmail tool slugs (Spec Section 6).
 * Explicitly EXCLUDED:
 *  - permanent delete tools (messages, drafts, labels)
 *  - batch delete / batch modify
 *  - attachment download
 *  - filters, forwarding settings, send-as, vacation/settings tools
 *  - contacts
 */
export const GMAIL_ALLOWED_OPERATIONS: string[] = [
  // Read & search
  "GMAIL_FETCH_EMAILS",
  "GMAIL_LIST_THREADS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
  "GMAIL_LIST_LABELS",
  // Drafts
  "GMAIL_GET_DRAFT",
  "GMAIL_CREATE_EMAIL_DRAFT",
  "GMAIL_UPDATE_DRAFT",
  // Send, reply, forward
  "GMAIL_SEND_EMAIL",
  "GMAIL_SEND_DRAFT",
  "GMAIL_REPLY_TO_THREAD",
  "GMAIL_FORWARD_MESSAGE",
  // Labels, archive, read state, star, spam
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_MODIFY_THREAD_LABELS",
  // Trash & untrash
  "GMAIL_MOVE_TO_TRASH",
  "GMAIL_UNTRASH_MESSAGE",
  "GMAIL_MOVE_THREAD_TO_TRASH",
  "GMAIL_UNTRASH_THREAD",
];

/** Personal @gmail.com accounts only in this version (Spec Section 1 & 5). */
export function validatePersonalGmail(email: string): { valid: boolean; reason?: string } {
  const normalized = email.trim().toLowerCase();
  if (!normalized) {
    // Some OAuth responses omit email until profile fetch; let adapter verify or reject if non-gmail.
    return { valid: true };
  }
  if (!normalized.endsWith("@gmail.com")) {
    return {
      valid: false,
      reason: "Only personal @gmail.com accounts are supported right now. Google Workspace accounts are not yet supported.",
    };
  }
  return { valid: true };
}
