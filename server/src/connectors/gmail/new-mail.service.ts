import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import { or } from "@prisma/orm-postgres/orm-client";

import { sendPush } from "../../notifications/push.ts";
import { PrismaService } from "../../prisma.service.ts";
import { type ConnectionRow, ConnectionService } from "../connection.service.ts";
import { ConnectorError } from "../connector-error.ts";
import { GmailClient } from "./gmail-client.ts";

const LOOK_EVERY_MS = 60_000;
/** Each look is a request at Composio, which counts them. */
const EACH_USER_EVERY_MS = 30 * 60_000;
const MOST_AT_ONCE = 20;
const MOST_COUNTED = 10;
/** How long a user is left alone after it did not work. */
const PAUSE_MS = 5 * 60_000;

/** Tells users who want it that important mail has come. It only reads, and says nothing of what is in it. */
@Injectable()
export class NewMailService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(NewMailService.name);
  private timer: NodeJS.Timeout | undefined;
  private isLooking = false;
  private readonly pausedUntil = new Map<string, number>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectionService) private readonly connections: ConnectionService,
    @Inject(GmailClient) private readonly gmail: GmailClient,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.look(), LOOK_EVERY_MS);
    this.timer.unref();
  }

  beforeApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async look(now = new Date()): Promise<void> {
    if (this.isLooking) return;
    this.isLooking = true;
    try {
      const before = new Date(now.getTime() - EACH_USER_EVERY_MS);
      const due = await this.prisma.db.orm.public.ConnectorConnection.where({ status: "active", newMailAlerts: true })
        .where((row) => or(row.mailCheckedAt.isNull(), row.mailCheckedAt.lt(before)))
        .limit(MOST_AT_ONCE)
        .all();
      for (const row of due) if ((this.pausedUntil.get(row.id) ?? 0) <= now.getTime()) await this.lookFor(row, now);
    } catch (error) {
      this.logger.warn(`Could not look for new mail: ${error instanceof Error ? error.message : "unknown"}`);
    } finally {
      this.isLooking = false;
    }
  }

  private async lookFor(row: ConnectionRow, now: Date): Promise<void> {
    this.pausedUntil.delete(row.id);
    const since = row.mailCheckedAt ?? now;
    // Whichever server is first has the user to itself, so nobody hears of a mail twice.
    const isOurs = await this.prisma.db.orm.public.ConnectorConnection.where({ id: row.id, mailCheckedAt: row.mailCheckedAt })
      .updateAndCount({ mailCheckedAt: now });
    if (!isOurs) return;
    const tokens = await this.prisma.db.orm.public.PushToken.where({ userId: row.userId }).all();
    // There is no phone to tell, and each look counts at Composio.
    if (tokens.length === 0) return;
    try {
      const count = await this.gmail.count(
        { userId: row.userId, accountId: row.vendorConnectionId },
        `in:inbox is:unread is:important after:${Math.floor(since.getTime() / 1000)}`,
        MOST_COUNTED,
      );
      if (count === 0) return;
      const what = count === 1 ? "One important mail" : `${count === MOST_COUNTED ? "Many" : count} important mails`;
      await sendPush(tokens.map(({ token }) => token), {
        title: "New in Gmail",
        body: `${what} came in. Ask Dolphin what ${count === 1 ? "it says" : "they say"}.`,
        data: { screen: "/chat" },
      });
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === "reconnect") return this.connections.markEnded(row);
      // What came in since then is still news the next time.
      this.pausedUntil.set(row.id, now.getTime() + PAUSE_MS);
      await this.prisma.db.orm.public.ConnectorConnection.where({ id: row.id, mailCheckedAt: now })
        .updateAndCount({ mailCheckedAt: since });
    }
  }
}
