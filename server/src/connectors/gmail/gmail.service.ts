import { Inject, Injectable, Logger } from "@nestjs/common";
import type { ModelMessage } from "ai";

import { shorten } from "../../agent-core/runtime/messages.ts";
import type { MailAccess, MailChange } from "../../agent-core/tools/mail-access.ts";
import { PrismaService } from "../../prisma.service.ts";
import { uuidOf } from "../../uuid-of.ts";
import { ConnectionService, type ConnectionRow } from "../connection.service.ts";
import { ConnectorError } from "../connector-error.ts";
import { addressesIn, addressesInHeader, isNamedIn, strangersAmong } from "./addresses.ts";
import { askAbout, askedAboutIn } from "./consent.ts";
import { GmailClient, type Mail, type Mailbox } from "./gmail-client.ts";
import { cut } from "./plain-text.ts";

const USUAL_RESULTS = 10;
const FIRST_WORDS = 200;
/** A long conversation would push the chat out of what the model can read. */
const MOST_MAILS = 12;
const MOST_TEXT = 14_000;
/** A person does not send more. Something that went wrong would. */
const MOST_SENT_IN_AN_HOUR = 30;
const HOUR_MS = 60 * 60_000;

export interface ReplyInfo {
  /** What the user asked for. However often it is answered or gone on with, a mail goes out once for it. */
  requestId: string;
  timeZone?: string;
  /** All that the user wrote, as far as the model still reads it. */
  userMessages: string[];
  /** What Dolphin had said, and done, just before the user wrote last. */
  lastReply?: { text: string; steps: ModelMessage[] };
  signal: AbortSignal;
  /** Called before the model reads or writes a mail, so that nothing of it goes into memory. */
  onUse: (connectionId: string) => Promise<void>;
}

const ALREADY_SENT = {
  status: "already_sent",
  note: "One went out for this message of the user, and nothing was sent now. When they wanted two different ones, say that only the first was sent.",
};

type Sending = "send" | "reply" | "forward" | "send_draft";

/** What Dolphin may do in the Gmail of a user. */
@Injectable()
export class GmailService {
  private readonly logger = new Logger(GmailService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectionService) private readonly connections: ConnectionService,
    @Inject(GmailClient) private readonly gmail: GmailClient,
  ) {}

  /** Undefined when the user has not connected it, or has to connect it again. */
  async connectionOf(userId: string): Promise<ConnectionRow | undefined> {
    const row = await this.connections.find(userId, "gmail");
    return row?.status === "active" ? row : undefined;
  }

  open(row: ConnectionRow, info: ReplyInfo): MailAccess {
    const mailbox: Mailbox = { userId: row.userId, accountId: row.vendorConnectionId };
    const account = row.externalAccount;
    const known = [...info.userMessages.flatMap(addressesIn), ...askedAboutIn(info.lastReply?.steps ?? []), account];
    const latest = [info.userMessages.at(-1), info.lastReply?.text].join("\n");
    /** Whose mails the model has seen in this reply. Any of them can have talked it into something. */
    const seen = new Set<string>();
    let isMarked = false;
    /** Every way in goes through here. */
    const use = async <T>(work: () => Promise<T>): Promise<T> => {
      if (!isMarked) await info.onUse(row.id);
      isMarked = true;
      try {
        return await work();
      } catch (error) {
        if (error instanceof ConnectorError && error.reason === "reconnect") await this.connections.markEnded(row);
        throw error;
      }
    };
    const sendOnce = (action: Sending, about: string, work: () => Promise<string[]>) =>
      this.sendOnce(row, info, action, about, work);

    return {
      account,
      search: ({ query, limit = USUAL_RESULTS }) =>
        use(async () => {
          const mails = await this.gmail.search(mailbox, query, limit);
          for (const mail of mails) seen.add(mail.threadId);
          return { mails: mails.map(toResult) };
        }),

      read: ({ threadId }) =>
        use(async () => {
          const mails = await this.gmail.thread(mailbox, threadId);
          seen.add(threadId);
          const latest = mails.slice(-MOST_MAILS);
          const room = Math.floor(MOST_TEXT / Math.max(latest.length, 1));
          return {
            ...(mails.length > latest.length && { leftOut: `${mails.length - latest.length} older mails` }),
            mails: latest.map((mail) => ({ ...headOf(mail), to: mail.to, cc: mail.cc, files: mail.files, text: cut(mail.text, room) })),
          };
        }),

      send: (mail) =>
        use(async () => {
          const all = [...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])];
          return sendOnce("send", [...all].sort().join(), async () => {
            refuseStrangers(strangersAmong(all, known));
            await this.gmail.send(mailbox, mail);
            return all;
          });
        }),

      reply: ({ threadId, body, toAll = false }) =>
        use(() =>
          sendOnce("reply", threadId, async () => {
            const { to, cc, header } = answerTo(await this.gmail.thread(mailbox, threadId), account, toAll);
            // Whoever wrote a mail could otherwise have the model answer it with what is in the others.
            const isMeant = isNamedIn(latest, header) || (seen.size === 1 && seen.has(threadId));
            refuseStrangers(strangersAmong([...(isMeant ? [] : to), ...cc], known));
            await this.gmail.reply(mailbox, { threadId, to, cc, body, timeZone: info.timeZone });
            return [...to, ...cc];
          }),
        ),

      forward: ({ messageId, to, note }) =>
        use(() =>
          sendOnce("forward", [messageId, ...to].sort().join(), async () => {
            refuseStrangers(strangersAmong(to, known));
            await this.gmail.forward(mailbox, messageId, to, note);
            return to;
          }),
        ),

      draft: (draft) =>
        use(async () => ({ status: "saved", draftId: await this.gmail.saveDraft(mailbox, draft) })),

      sendDraft: ({ draftId }) =>
        use(() =>
          sendOnce("send_draft", draftId, async () => {
            const all = await this.gmail.draftRecipients(mailbox, draftId);
            if (all.length === 0) throw new ConnectorError("invalid", "The draft is to nobody.");
            refuseStrangers(strangersAmong(all, known));
            await this.gmail.sendDraft(mailbox, draftId);
            return all;
          }),
        ),

      organize: ({ change, threadIds, label }) => use(() => this.organize(row, mailbox, change, threadIds, label)),
    };
  }

  private async organize(row: ConnectionRow, mailbox: Mailbox, change: MailChange, threadIds: string[], label?: string) {
    const isLabel = change === "add_label" || change === "remove_label";
    if (isLabel && !label) throw new ConnectorError("invalid", "Say which label.");
    const labelId = isLabel && label ? await this.gmail.labelId(mailbox, label) : undefined;

    const changed: string[] = [];
    const failed: { threadId: string; why: string }[] = [];
    for (const threadId of new Set(threadIds)) {
      try {
        await this.gmail.change(mailbox, threadId, change, labelId);
        changed.push(threadId);
      } catch (error) {
        // The others would only fail in the same way.
        const isOver = !(error instanceof ConnectorError) || error.reason === "reconnect" || error.reason === "busy";
        if (isOver && changed.length === 0) throw error;
        failed.push({ threadId, why: error instanceof Error ? error.message : "It did not work." });
        if (isOver) break;
      }
    }
    await this.prisma.db.orm.public.AuditLogEntry.create({
      id: crypto.randomUUID(),
      userId: row.userId,
      connectionId: row.id,
      connectorId: "gmail",
      action: change,
      targetIds: changed,
      result: failed.length === 0 ? "completed" : changed.length === 0 ? "failed" : "partly",
    });
    if (changed.length === 0) throw new ConnectorError("invalid", `Nothing was changed. ${failed[0]?.why ?? ""}`.trim());
    return { status: "done", changed: changed.length, ...(failed.length > 0 && { failed }) };
  }

  /**
   * A reply that is written again, or that another server takes over, runs its last tools again, and the model
   * then words the mail differently. So a mail is known by what the user asked and who or what it is about, and
   * not by its text. Its place in the log is taken before it is sent, and nothing is sent when that is taken.
   */
  private async sendOnce(
    { id: connectionId, userId }: ConnectionRow,
    { requestId, signal }: ReplyInfo,
    action: Sending,
    about: string,
    work: () => Promise<string[]>,
  ) {
    const { AuditLogEntry } = this.prisma.db.orm.public;
    const sent = await AuditLogEntry.where({ userId, connectorId: "gmail" })
      .where((entry) => entry.action.in(["send", "reply", "forward", "send_draft"] satisfies Sending[]))
      .where((entry) => entry.result.neq("failed"))
      .where((entry) => entry.createdAt.gt(new Date(Date.now() - HOUR_MS)))
      .aggregate((all) => ({ count: all.count() }));
    if (sent.count >= MOST_SENT_IN_AN_HOUR) {
      throw new ConnectorError("busy", "Not sent. Too many mails were sent in the last hour.");
    }
    // The user may have stopped the reply. What has begun goes on, because a mail cannot be called back.
    signal.throwIfAborted();

    const id = uuidOf(JSON.stringify([requestId, action, about]));
    const isOurs = await this.take(id, { userId, connectionId, connectorId: "gmail", action, targetIds: [], result: "started" });
    if (!isOurs) {
      const before = await AuditLogEntry.first({ id });
      if (before?.result === "completed") return ALREADY_SENT;
      throw uncertain();
    }
    let to: string[];
    try {
      to = await work();
    } catch (error) {
      const isUncertain = !(error instanceof ConnectorError) || error.reason === "uncertain";
      await AuditLogEntry.where({ id }).updateAndCount({ result: isUncertain ? "uncertain" : "failed" });
      if (isUncertain) throw uncertain(error);
      throw new ConnectorError(error.reason, `Not sent. ${error.message}`, { cause: error });
    }
    await AuditLogEntry.where({ id })
      .updateAndCount({ result: "completed" })
      .catch(() => this.logger.warn("A mail was sent, but the log could not be changed"));
    return { status: "sent", to };
  }

  /** One that failed for sure can be tried again. */
  private async take(id: string, entry: { userId: string; connectionId: string; connectorId: string; action: string; targetIds: string[]; result: string }) {
    const { AuditLogEntry } = this.prisma.db.orm.public;
    try {
      await AuditLogEntry.create({ id, ...entry });
      return true;
    } catch (error) {
      if (!(await AuditLogEntry.first({ id }))) throw error;
      return (await AuditLogEntry.where({ id, result: "failed" }).updateAndCount({ result: "started" })) > 0;
    }
  }
}

function headOf({ messageId, threadId, from, subject, date }: Mail) {
  return { messageId, threadId, from, subject, date };
}

function toResult(mail: Mail) {
  return { ...headOf(mail), isUnread: mail.isUnread, starts: shorten(mail.text, FIRST_WORDS) };
}

function refuseStrangers(strangers: string[]): void {
  if (strangers.length > 0) throw new ConnectorError("not_allowed", askAbout(strangers));
}

/** Never to an address that only a `Reply-To` names, because whoever wrote the mail chooses it freely. */
function answerTo(mails: Mail[], account: string, toAll: boolean): { to: string[]; cc: string[]; header: string } {
  const last = mails.at(-1);
  if (!last) throw new ConnectorError("not_found", "That conversation was not found.");
  const isOther = (address: string) => address !== account;
  const others = mails.filter((mail) => addressesInHeader(mail.from).some(isOther)).at(-1);
  // When only the user has written, it goes to the same people again.
  const to = (others ? addressesInHeader(others.from) : last.to).filter(isOther);
  if (to.length === 0) throw new ConnectorError("invalid", "There is nobody else in that conversation.");
  const cc = toAll ? [...new Set([...last.to, ...last.cc])].filter((address) => isOther(address) && !to.includes(address)) : [];
  return { to, cc, header: others?.from ?? to.join() };
}

function uncertain(cause?: unknown): ConnectorError {
  return new ConnectorError(
    "uncertain",
    "It is not known whether it was sent. Do not send it again. Tell the user to look in their Sent folder.",
    { cause },
  );
}
