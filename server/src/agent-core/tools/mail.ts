import { tool } from "ai";
import { z } from "zod";

import { shorten } from "../runtime/messages.ts";
import { MAIL_CHANGES, mailAccessSchema } from "./mail-access.ts";

const LONGEST_SUBJECT = 60;
const MOST_THREADS = 25;

const addresses = z.array(z.email()).max(20);
const recipients = addresses.min(1).describe("Full email addresses. Never make one up.");
const body = z.string().trim().min(1).max(20_000).describe("The whole text, ready to be sent. Plain text.");
const threadId = z.string().trim().min(1).max(40).describe("The threadId of a mail that you found.");
const draftId = z.string().trim().min(1).max(60);

const newMail = {
  to: recipients,
  cc: addresses.optional(),
  bcc: addresses.optional(),
  subject: z.string().trim().min(1).max(250),
  body,
};

/** The user knows who they write to, and it is the one thing that they want to see at a glance. */
export function recipientsOf({ to }: { to?: unknown }): string | null {
  if (!Array.isArray(to) || typeof to[0] !== "string") return null;
  const first = shorten(to[0], LONGEST_SUBJECT);
  return to.length === 1 ? first : `${first} and ${to.length - 1} more`;
}

export function mailChangeOf({ change }: { change?: unknown }): string | null {
  return typeof change === "string" && (MAIL_CHANGES as readonly string[]).includes(change) ? change : null;
}

const searchMail = tool({
  description:
    "Find mails in the user's Gmail. Gives who wrote, the subject, the time and the first words of each, newest first. Read one with `read_mail` before you say what is in it or answer it.",
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .max(300)
      .describe(
        "A Gmail search, such as `from:priya is:unread newer_than:7d`, `subject:invoice after:2026/01/31` or `in:sent to:raj@example.com`. For the newest mails, `in:inbox`.",
      ),
    limit: z.number().int().min(1).max(25).optional().describe("10 when you leave it out."),
  }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.search(input),
});

const readMail = tool({
  description: "Read a whole conversation in the user's Gmail: every mail in it, oldest first.",
  inputSchema: z.object({ threadId }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.read(input),
});

const sendMail = tool({
  description:
    "Send a new mail from the user's Gmail, at once. Only when the user asked for it. To answer a mail, use `reply_mail` instead.",
  inputSchema: z.object(newMail),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.send(input),
});

const replyMail = tool({
  description:
    "Answer in a conversation from the user's Gmail, at once. Only when the user asked for it. It goes to whoever wrote last, or to everyone in it with `toAll`.",
  inputSchema: z.object({
    threadId,
    body,
    toAll: z.boolean().optional().describe("Only when the user wants to answer everyone."),
  }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.reply(input),
});

const forwardMail = tool({
  description: "Forward one mail with its files from the user's Gmail, at once. Only when the user asked for it.",
  inputSchema: z.object({
    messageId: z.string().trim().min(1).max(40).describe("The messageId of a mail that you read."),
    to: recipients,
    note: z.string().trim().max(5_000).optional().describe("What the user wants to say above it."),
  }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.forward(input),
});

const draftMail = tool({
  description:
    "Save a draft in the user's Gmail, without sending it. Only when the user wants a draft there. To change one, give its `draftId` and the whole new text.",
  inputSchema: z.object({
    ...newMail,
    threadId: threadId.optional().describe("When it answers a conversation."),
    draftId: draftId.optional(),
  }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.draft(input),
});

const sendDraft = tool({
  description: "Send a draft that you saved with `draft_mail`, at once. Only when the user asked for it.",
  inputSchema: z.object({ draftId }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.sendDraft(input),
});

const organizeMail = tool({
  description:
    "Change conversations in the user's Gmail: archive, read or unread, star, label, spam, trash. Only when the user asked for it. Gmail keeps what is in the trash for 30 days, and `restore` brings it back.",
  inputSchema: z.object({
    change: z.enum(MAIL_CHANGES),
    threadIds: z.array(threadId).min(1).max(MOST_THREADS),
    label: z.string().trim().min(1).max(100).optional().describe("The name of the label, for add_label and remove_label."),
  }),
  contextSchema: mailAccessSchema,
  execute: (input, { context }) => context.organize(input),
});

/** Only offered while the user has their Gmail connected. */
export const mailTools = {
  search_mail: searchMail,
  read_mail: readMail,
  send_mail: sendMail,
  reply_mail: replyMail,
  forward_mail: forwardMail,
  draft_mail: draftMail,
  send_draft: sendDraft,
  organize_mail: organizeMail,
};
