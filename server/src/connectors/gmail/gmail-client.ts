import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";

import type { MailChange, MailDraft, NewMail } from "../../agent-core/tools/mail-access.ts";
import { ComposioService } from "../composio.service.ts";
import { ConnectorError } from "../connector-error.ts";
import { addressesInHeader } from "./addresses.ts";
import { plainTextOf } from "./plain-text.ts";

/**
 * Composio changes what its tools take and give, so we name the version that this file was written for. Before
 * you raise it, run `npm run check:gmail`, which compares every call below with what Composio says of it.
 */
export const GMAIL_VERSION = "20261216_01";

/** All that we ever do in a mailbox. Nothing here deletes for good. */
export const GMAIL_TOOLS = {
  GMAIL_GET_PROFILE: [],
  GMAIL_FETCH_EMAILS: ["query", "max_results", "include_payload", "ids_only"],
  GMAIL_FETCH_MESSAGE_BY_THREAD_ID: ["thread_id"],
  GMAIL_LIST_LABELS: [],
  GMAIL_SEND_EMAIL: ["recipient_email", "extra_recipients", "cc", "bcc", "subject", "body", "is_html"],
  GMAIL_REPLY_TO_THREAD: ["thread_id", "recipient_email", "extra_recipients", "cc", "message_body", "is_html", "timezone"],
  GMAIL_FORWARD_MESSAGE: ["message_id", "recipients", "additional_text"],
  GMAIL_CREATE_EMAIL_DRAFT: ["recipient_email", "extra_recipients", "cc", "bcc", "subject", "body", "is_html", "thread_id"],
  GMAIL_UPDATE_DRAFT: ["draft_id", "recipient_email", "extra_recipients", "cc", "bcc", "subject", "body", "is_html", "thread_id"],
  GMAIL_GET_DRAFT: ["draft_id", "format"],
  GMAIL_SEND_DRAFT: ["draft_id"],
  GMAIL_MODIFY_THREAD_LABELS: ["thread_id", "add_label_ids", "remove_label_ids"],
  GMAIL_MOVE_THREAD_TO_TRASH: ["thread_id"],
  GMAIL_UNTRASH_THREAD: ["thread_id"],
} as const satisfies Record<string, readonly string[]>;

type GmailTool = keyof typeof GMAIL_TOOLS;
type Input<T extends GmailTool> = Partial<Record<(typeof GMAIL_TOOLS)[T][number], unknown>>;

/** Whose mailbox it is, with the id that Composio gave the account. */
export interface Mailbox {
  userId: string;
  accountId: string;
}

export interface Mail {
  messageId: string;
  threadId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  date: string;
  text: string;
  isUnread: boolean;
  files: string[];
}

const text = z.string().nullish().transform((value) => value ?? "");
const mailSchema = z
  .object({
    messageId: text,
    threadId: text,
    sender: text,
    to: text,
    subject: text,
    messageText: text,
    messageTimestamp: text,
    labelIds: z.array(z.string()).nullish(),
    attachmentList: z.array(z.object({ filename: text }).loose()).nullish(),
    payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })).nullish() }).loose().nullish(),
  })
  .transform((raw): Mail => {
    const header = (name: string) => raw.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
    return {
      messageId: raw.messageId,
      threadId: raw.threadId,
      from: raw.sender || header("from"),
      to: addressesInHeader(raw.to || header("to")),
      cc: addressesInHeader(header("cc")),
      subject: raw.subject || header("subject"),
      date: raw.messageTimestamp || header("date"),
      text: plainTextOf(raw.messageText),
      isUnread: raw.labelIds?.includes("UNREAD") ?? false,
      files: raw.attachmentList?.map(({ filename }) => filename).filter(Boolean) ?? [],
    };
  });
const mailsSchema = z.object({ messages: z.array(mailSchema) }).transform(({ messages }) => messages);
const profileSchema = z.object({ emailAddress: z.email() });
const labelsSchema = z.object({ labels: z.array(z.object({ id: z.string(), name: z.string(), type: text })) });
const draftSchema = z.object({ id: z.string().min(1) });
/** Only the headers name everyone, also those in Bcc. A draft without them is not one that we understand. */
const wholeDraftSchema = z.object({
  message: z.object({ payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })).min(1) }) }),
});
/** With `ids_only`, there is nothing else in them. */
const foundSchema = z.object({ messages: z.array(z.unknown()) });
const labelledSchema = z.object({ success: z.boolean() });

const LABELS: Partial<Record<MailChange, { add?: string; remove?: string }>> = {
  archive: { remove: "INBOX" },
  move_to_inbox: { add: "INBOX" },
  mark_read: { remove: "UNREAD" },
  mark_unread: { add: "UNREAD" },
  star: { add: "STARRED" },
  unstar: { remove: "STARRED" },
  mark_spam: { add: "SPAM", remove: "INBOX" },
  not_spam: { add: "INBOX", remove: "SPAM" },
};

/** Gmail as Composio offers it. What it is allowed to do for whom is decided in `GmailService`. */
@Injectable()
export class GmailClient {
  constructor(@Inject(ComposioService) private readonly composio: ComposioService) {}

  async accountOf(mailbox: Mailbox): Promise<string> {
    const { emailAddress } = parse(profileSchema, await this.run(mailbox, "GMAIL_GET_PROFILE", {}));
    return emailAddress.toLowerCase();
  }

  async search(mailbox: Mailbox, query: string, limit: number): Promise<Mail[]> {
    const found = await this.run(mailbox, "GMAIL_FETCH_EMAILS", { query, max_results: limit, include_payload: false });
    return parse(mailsSchema, found);
  }

  /** How many there are, up to `limit`, without reading any. */
  async count(mailbox: Mailbox, query: string, limit: number): Promise<number> {
    const found = await this.run(mailbox, "GMAIL_FETCH_EMAILS", { query, max_results: limit, ids_only: true });
    return parse(foundSchema, found).messages.length;
  }

  /** Oldest first. */
  async thread(mailbox: Mailbox, threadId: string): Promise<Mail[]> {
    return parse(mailsSchema, await this.run(mailbox, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: threadId }));
  }

  async send(mailbox: Mailbox, mail: NewMail): Promise<void> {
    await this.run(mailbox, "GMAIL_SEND_EMAIL", mailInput(mail), true);
  }

  async reply(mailbox: Mailbox, reply: { threadId: string; to: string[]; cc: string[]; body: string; timeZone?: string }) {
    await this.run(
      mailbox,
      "GMAIL_REPLY_TO_THREAD",
      {
        thread_id: reply.threadId,
        ...recipientInput(reply.to),
        cc: reply.cc,
        message_body: reply.body,
        is_html: false,
        ...(reply.timeZone && { timezone: reply.timeZone }),
      },
      true,
    );
  }

  async forward(mailbox: Mailbox, messageId: string, to: string[], note?: string): Promise<void> {
    await this.run(
      mailbox,
      "GMAIL_FORWARD_MESSAGE",
      { message_id: messageId, recipients: to, ...(note && { additional_text: note }) },
      true,
    );
  }

  async saveDraft(mailbox: Mailbox, { threadId, draftId, ...mail }: MailDraft): Promise<string> {
    const input = { ...mailInput(mail), ...(threadId && { thread_id: threadId }) };
    const saved = draftId
      ? await this.run(mailbox, "GMAIL_UPDATE_DRAFT", { ...input, draft_id: draftId }, true)
      : await this.run(mailbox, "GMAIL_CREATE_EMAIL_DRAFT", input, true);
    // Gmail can give a changed draft another id.
    return parse(draftSchema, saved).id;
  }

  /** Everyone whom the draft goes to. */
  async draftRecipients(mailbox: Mailbox, draftId: string): Promise<string[]> {
    const draft = await this.run(mailbox, "GMAIL_GET_DRAFT", { draft_id: draftId, format: "full" });
    return parse(wholeDraftSchema, draft)
      .message.payload.headers.filter(({ name }) => /^(to|cc|bcc)$/i.test(name))
      .flatMap(({ value }) => addressesInHeader(value));
  }

  async sendDraft(mailbox: Mailbox, draftId: string): Promise<void> {
    await this.run(mailbox, "GMAIL_SEND_DRAFT", { draft_id: draftId }, true);
  }

  /** Only for labels that the user made. Those of Gmail, such as TRASH, do something, and have a change of their own. */
  async labelId(mailbox: Mailbox, name: string): Promise<string> {
    const { labels } = parse(labelsSchema, await this.run(mailbox, "GMAIL_LIST_LABELS", {}));
    const made = labels.filter(({ type }) => type === "user");
    const label = made.find((known) => known.name.toLowerCase() === name.toLowerCase());
    if (label) return label.id;
    const own = made.map((known) => known.name);
    throw new ConnectorError("not_found", `There is no label "${name}". There are: ${own.slice(0, 50).join(", ") || "none"}.`);
  }

  /** `labelId` is for adding and removing a label of the user. */
  async change(mailbox: Mailbox, threadId: string, change: MailChange, labelId?: string): Promise<void> {
    if (change === "trash") return void (await this.run(mailbox, "GMAIL_MOVE_THREAD_TO_TRASH", { thread_id: threadId }, true));
    if (change === "restore") return void (await this.run(mailbox, "GMAIL_UNTRASH_THREAD", { thread_id: threadId }, true));
    const { add, remove } = LABELS[change] ?? (change === "add_label" ? { add: labelId } : { remove: labelId });
    const changed = await this.run(
      mailbox,
      "GMAIL_MODIFY_THREAD_LABELS",
      { thread_id: threadId, add_label_ids: add ? [add] : [], remove_label_ids: remove ? [remove] : [] },
      true,
    );
    if (!parse(labelledSchema, changed).success) throw new ConnectorError("invalid", "Gmail did not change it.");
  }

  private run<T extends GmailTool>(mailbox: Mailbox, tool: T, input: Input<T>, isWrite = false): Promise<unknown> {
    return this.composio.run({ ...mailbox, tool, version: GMAIL_VERSION, input: { ...input }, isWrite });
  }
}

function mailInput({ to, cc = [], bcc = [], subject, body }: NewMail) {
  return { ...recipientInput(to), cc, bcc, subject, body, is_html: false };
}

function recipientInput([first, ...others]: string[]) {
  return { recipient_email: first, extra_recipients: others };
}

/** What comes back is not ours. An answer that we do not know must not pass for an empty mailbox. */
function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues.map(({ path }) => path.join(".")).join(", ");
  throw new ConnectorError("unavailable", `Gmail gave an answer that Dolphin does not understand (${where}).`);
}
