import { randomUUID } from "node:crypto";

import { Inject, Injectable, Logger } from "@nestjs/common";

import type { AuthenticatedUser } from "../auth/decorators/current-user.decorator.ts";
import { PrismaService } from "../prisma.service.ts";
import type { Models } from "../prisma/contract.d.ts";
import { CONNECTOR_IDS, type ConnectorId, CONNECTORS } from "./catalog.ts";
import { ComposioService } from "./composio.service.ts";
import { ConnectorError } from "./connector-error.ts";
import { GmailClient } from "./gmail/gmail-client.ts";
import { isDevelopment, withQuery } from "./return-url.ts";

/** Composio gives the user 10 minutes, and we leave some for the way back. */
const ATTEMPT_LASTS_MS = 15 * 60_000;
const MOST_ATTEMPTS = 10;
/** The user waits for the list, and it can be shown without this. */
const CHECK_MS = 3_000;

export type ConnectionRow = Models.public_ConnectorConnection;

/** What the app shows of an app that can be connected. */
export interface Connector {
  id: ConnectorId;
  name: string;
  status: "unavailable" | "not_connected" | "active" | "reconnect";
  account: string | null;
  newMailAlerts: boolean;
}

/** How the user comes back: with our own attempt, or with the proof that Composio gives when it is set up to. */
export type Return = { attempt: string } | { sessionUri: string };

@Injectable()
export class ConnectionService {
  private readonly logger = new Logger(ConnectionService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ComposioService) private readonly composio: ComposioService,
    @Inject(GmailClient) private readonly gmail: GmailClient,
  ) {}

  async list(userId: string): Promise<Connector[]> {
    const rows = await this.prisma.db.orm.public.ConnectorConnection.where({ userId }).all();
    return Promise.all(
      CONNECTOR_IDS.map(async (id) => {
        const row = rows.find(({ connectorId }) => connectorId === id);
        return this.toConnector(id, row && (await this.refresh(row)));
      }),
    );
  }

  /** The address where the user agrees. */
  async start(userId: string, id: ConnectorId, returnUrl: string): Promise<string> {
    if ((await this.find(userId, id))?.status === "active") {
      throw new ConnectorError("not_allowed", `${CONNECTORS[id].name} is already connected.`);
    }
    const { ConnectionAttempt } = this.prisma.db.orm.public;
    const past = await ConnectionAttempt.where({ userId }).where((a) => a.expiresAt.lt(new Date())).all();
    this.discard(userId, past);
    const open = await ConnectionAttempt.where({ userId }).aggregate((all) => ({ count: all.count() }));
    if (open.count >= MOST_ATTEMPTS) {
      throw new ConnectorError("busy", "That was tried many times just now. Wait a few minutes.");
    }

    const attempt = randomUUID();
    const { url, accountId } = await this.composio.startLink(
      userId,
      CONNECTORS[id].toolkit,
      withQuery(returnUrl, { attempt }),
    );
    await ConnectionAttempt.create({
      id: attempt,
      userId,
      connectorId: id,
      vendorConnectionId: accountId,
      expiresAt: new Date(Date.now() + ATTEMPT_LASTS_MS),
    });
    return url;
  }

  /** Can be called again, because the user can reload the page that they come back to. */
  async complete(user: AuthenticatedUser, from: Return): Promise<Connector> {
    const attempt = await this.attemptOf(user.id, from);
    const id = attempt.connectorId as ConnectorId;
    const accountId = attempt.vendorConnectionId;
    const { name } = CONNECTORS[id];

    const before = await this.find(user.id, id);
    if (before?.vendorConnectionId === accountId) return this.toConnector(id, before);
    if (attempt.expiresAt < new Date()) {
      throw new ConnectorError("not_finished", "That took too long. Connect it again.");
    }
    if (!(await this.composio.waitUntilActive(accountId))) {
      throw new ConnectorError("not_finished", `${name} was not connected. Try again, and allow what Google asks.`);
    }

    const account = await this.gmail.accountOf({ userId: user.id, accountId });
    if (!("sessionUri" in from) && !isDevelopment() && !isSame(account, user.email)) {
      // Whoever opened the page agreed, and that can be someone who was sent the link. Only `sessionUri`
      // proves that it was this user. An address that is already theirs proves it as well.
      await this.composio.forget(accountId);
      this.logger.warn("Refused an account with another address than the user's, because it came without a proof from Composio");
      throw new ConnectorError(
        "not_allowed",
        `For your safety, connect the address you sign in to Dolphin with${user.email ? `, ${user.email}` : ""}.`,
      );
    }

    const row = await this.save(user.id, id, accountId, account);
    if (before) await this.composio.forget(before.vendorConnectionId).catch(() => {});
    const { ConnectionAttempt } = this.prisma.db.orm.public;
    this.discard(user.id, await ConnectionAttempt.where({ userId: user.id, connectorId: id }).all());
    return this.toConnector(id, row);
  }

  async setNewMailAlerts(userId: string, id: ConnectorId, newMailAlerts: boolean): Promise<Connector> {
    const isFound = await this.prisma.db.orm.public.ConnectorConnection.where({ userId, connectorId: id }).updateAndCount({
      newMailAlerts,
      // What came before they were turned on is not news.
      mailCheckedAt: newMailAlerts ? new Date() : null,
    });
    if (!isFound) throw new ConnectorError("not_connected", `${CONNECTORS[id].name} is not connected.`);
    return this.toConnector(id, await this.find(userId, id));
  }

  /** The row goes last. When Composio cannot be reached, the user sees that it is still connected. */
  async disconnect(userId: string, id: ConnectorId): Promise<{ isRevoked: boolean }> {
    const row = await this.find(userId, id);
    if (!row) return { isRevoked: true };
    const isRevoked = await this.composio.revoke(row.vendorConnectionId).catch(() => false);
    await this.composio.forget(row.vendorConnectionId);
    await this.prisma.db.orm.public.ConnectorConnection.where({ id: row.id }).deleteAndCount();
    return { isRevoked };
  }

  async find(userId: string, id: ConnectorId): Promise<ConnectionRow | undefined> {
    return (await this.prisma.db.orm.public.ConnectorConnection.first({ userId, connectorId: id })) ?? undefined;
  }

  /** Not when it was connected again in the meantime: then it is about the account before. */
  async markEnded({ id, vendorConnectionId }: ConnectionRow): Promise<void> {
    await this.prisma.db.orm.public.ConnectorConnection.where({ id, vendorConnectionId }).updateAndCount({
      status: "reconnect",
    });
  }

  /**
   * Tries that came to nothing. The user can have agreed to one and never come back, so its account goes too.
   * Only those that this server began: another one can use the same project at Composio. Nobody waits for it.
   */
  private discard(userId: string, attempts: Models.public_ConnectionAttempt[]): void {
    const isUsed = async (accountId: string) =>
      (await this.prisma.db.orm.public.ConnectorConnection.first({ userId, vendorConnectionId: accountId })) !== null;
    void (async () => {
      for (const { id, vendorConnectionId } of attempts) {
        if (await isUsed(vendorConnectionId)) continue;
        await this.composio.forget(vendorConnectionId);
        await this.prisma.db.orm.public.ConnectionAttempt.where({ id }).deleteAndCount();
      }
    })().catch(() => this.logger.warn("Could not remove all that is left of earlier tries"));
  }

  private async refresh(row: ConnectionRow): Promise<ConnectionRow> {
    if (row.status !== "active") return row;
    const state = await this.composio.stateOf(row.vendorConnectionId, CHECK_MS).catch(() => "active");
    if (state !== "ended") return row;
    await this.markEnded(row);
    return { ...row, status: "reconnect" };
  }

  private async attemptOf(userId: string, from: Return): Promise<Models.public_ConnectionAttempt> {
    const { ConnectionAttempt } = this.prisma.db.orm.public;
    const attempt =
      "sessionUri" in from
        ? await this.attemptProvenBy(userId, from.sessionUri)
        : await ConnectionAttempt.first({ userId, id: from.attempt });
    if (!attempt) throw new ConnectorError("not_found", "This was not started here. Connect it again.");
    return attempt;
  }

  private async attemptProvenBy(userId: string, sessionUri: string): Promise<Models.public_ConnectionAttempt | null> {
    const { ConnectionAttempt, ConnectorConnection } = this.prisma.db.orm.public;
    try {
      return await ConnectionAttempt.first({
        userId,
        vendorConnectionId: await this.composio.completeAuth(userId, sessionUri),
      });
    } catch (error) {
      // A proof is good for one time. When the page is loaded again, what it was for is there already.
      const rows = await ConnectorConnection.where({ userId, status: "active" }).all();
      for (const { vendorConnectionId } of rows) {
        const attempt = await ConnectionAttempt.first({ userId, vendorConnectionId });
        if (attempt && attempt.expiresAt > new Date()) return attempt;
      }
      throw error;
    }
  }

  private async save(userId: string, id: ConnectorId, accountId: string, account: string): Promise<ConnectionRow> {
    const { ConnectorConnection } = this.prisma.db.orm.public;
    const values = { vendorConnectionId: accountId, externalAccount: account, status: "active" };
    await ConnectorConnection.upsert({
      create: { id: randomUUID(), userId, connectorId: id, ...values },
      update: values,
      conflictOn: ["userId", "connectorId"],
    });
    const row = await this.find(userId, id);
    if (!row) throw new ConnectorError("not_finished", "It was disconnected in the meantime.");
    return row;
  }

  private toConnector(id: ConnectorId, row?: ConnectionRow): Connector {
    const { name } = CONNECTORS[id];
    if (!row) {
      const status = this.composio.isConfigured() ? "not_connected" : "unavailable";
      return { id, name, status, account: null, newMailAlerts: false };
    }
    const status = row.status === "active" ? "active" : "reconnect";
    return { id, name, status, account: row.externalAccount, newMailAlerts: row.newMailAlerts };
  }
}

function isSame(account: string, email: string | null): boolean {
  return email !== null && account.toLowerCase() === email.toLowerCase();
}
