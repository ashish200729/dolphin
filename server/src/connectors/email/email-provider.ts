import type { ConnectionCtx } from "../platform/types.ts";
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
} from "./types.ts";

export const EMAIL_PROVIDER = Symbol("EMAIL_PROVIDER");

/**
 * Domain port for email providers (Gmail now; Outlook/Yahoo later).
 * Uses Dolphin types exclusively — no vendor SDK types or raw responses.
 */
export interface EmailProvider {
  capabilities(): ProviderCapabilities;
  searchEmails(c: ConnectionCtx, p: SearchParams): Promise<Page<Email>>;
  getEmail(c: ConnectionCtx, messageId: string): Promise<Email>;
  getThread(c: ConnectionCtx, threadId: string): Promise<EmailThread>;
  listLabels(c: ConnectionCtx): Promise<Label[]>;
  getDraft(c: ConnectionCtx, draftId: string): Promise<EmailDraft>;
  createDraft(c: ConnectionCtx, p: DraftParams): Promise<EmailDraft>;
  updateDraft(c: ConnectionCtx, draftId: string, p: DraftParams): Promise<EmailDraft>;
  sendEmail(c: ConnectionCtx, approved: OutgoingSnapshot): Promise<WriteResult>;
  modify(c: ConnectionCtx, target: Target, action: ModifyAction): Promise<WriteResult>;
}
