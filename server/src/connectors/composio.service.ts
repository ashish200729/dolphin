import { setTimeout as delay } from "node:timers/promises";

import { Composio } from "@composio/core";
import { Injectable, Logger } from "@nestjs/common";

import { ConnectorError } from "./connector-error.ts";

const REQUEST_MS = 15_000;
/** Shorter than the runtime waits for a tool, so that we are the ones who say what happened. */
const TOOL_MS = 45_000;
/** Composio says a moment after the user is back that the account can be used. */
const ACTIVE_TRIES = 8;
const ACTIVE_WAIT_MS = 750;
const LONGEST_REASON = 300;

type AccountState = "active" | "pending" | "ended";

export interface ToolCall {
  userId: string;
  accountId: string;
  tool: string;
  version: string;
  input: Record<string, unknown>;
  /** Such a call is never made twice, and when nobody knows how it ended, we say so. */
  isWrite?: boolean;
}

/**
 * The only file that knows Composio, which signs users in to their other apps and keeps the keys to them.
 * We only keep the id that it gives an account.
 */
@Injectable()
export class ComposioService {
  private readonly logger = new Logger(ComposioService.name);
  private composio: Composio | undefined;
  private readonly authConfigs = new Map<string, Promise<string>>();

  isConfigured(): boolean {
    return keyOf() !== "";
  }

  /** The page where the user agrees. It leads back to `callbackUrl`, with `status` added. */
  async startLink(userId: string, toolkit: string, callbackUrl: string): Promise<{ url: string; accountId: string }> {
    return this.ask("startLink", async (composio) => {
      const authConfig = await this.authConfigOf(composio, toolkit);
      // One that was agreed to but never finished must not stand in the way of a new one.
      const link = await composio.connectedAccounts.link(userId, authConfig, { callbackUrl, allowMultiple: true }, within(REQUEST_MS));
      if (!link.redirectUrl) throw new Error("Composio gave no address to sign in at");
      return { url: link.redirectUrl, accountId: link.id };
    });
  }

  /** The account that `sessionUri` is about. Composio refuses when another user began it. */
  async completeAuth(userId: string, sessionUri: string): Promise<string> {
    return this.ask("completeAuth", async (composio) => {
      const { connectedAccountId } = await composio.connectedAccounts.completeAuth({ userId, sessionUri }, within(REQUEST_MS));
      return connectedAccountId;
    });
  }

  async stateOf(accountId: string, timeoutMs = REQUEST_MS): Promise<AccountState> {
    return this.ask("stateOf", async (composio) => {
      try {
        const { status, isDisabled } = await composio.connectedAccounts.get(accountId, within(timeoutMs));
        if (status === "ACTIVE") return isDisabled ? "ended" : "active";
        return status === "INITIALIZING" || status === "INITIATED" ? "pending" : "ended";
      } catch (error) {
        if (statusOf(error) === 404) return "ended";
        throw error;
      }
    });
  }

  async waitUntilActive(accountId: string): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      const state = await this.stateOf(accountId);
      if (state !== "pending" || tries === ACTIVE_TRIES) return state === "active";
      await delay(ACTIVE_WAIT_MS);
    }
  }

  /**
   * Has Composio forget the account. Google still lists Composio among the apps of the user: taking it off there
   * would also end every other connection of the same person, such as the new one that this makes way for.
   */
  async forget(accountId: string): Promise<void> {
    await this.ask("forget", async (composio) => {
      try {
        await composio.connectedAccounts.delete(accountId, within(REQUEST_MS));
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
      }
    });
  }

  /** Takes it off the list at Google too, for when the user wants to be rid of it. Says whether that worked. */
  async revoke(accountId: string): Promise<boolean> {
    return this.ask("revoke", async (composio) => {
      try {
        await composio.connectedAccounts.revoke(accountId, within(REQUEST_MS));
        return true;
      } catch (error) {
        // It let nobody in any more, or was gone already.
        return statusOf(error) === 409 || statusOf(error) === 404;
      }
    });
  }

  async run(call: ToolCall): Promise<unknown> {
    const composio = this.connect();
    const startedAt = Date.now();
    try {
      const { successful, data, error } = await composio.tools.execute(
        call.tool,
        { userId: call.userId, connectedAccountId: call.accountId, version: call.version, arguments: call.input },
        within(TOOL_MS),
      );
      if (!successful) throw new RefusedError(error ?? "It did not work.");
      this.logger.log(`${call.tool} took ${Date.now() - startedAt} ms`);
      return data;
    } catch (error) {
      this.logger.warn(`${call.tool} failed after ${Date.now() - startedAt} ms: ${describe(error)}`);
      throw await this.explain(error, call);
    }
  }

  private async explain(error: unknown, { accountId, isWrite }: ToolCall): Promise<ConnectorError> {
    const status = statusOf(error);
    const isRefused = error instanceof RefusedError && !/time[d ]?.?out/i.test(error.message);
    if (status === 429 || (isRefused && /rate.?limit|quota|too many requests/i.test(error.message))) {
      return new ConnectorError("busy", "Too much was asked of it just now. Try again in a minute.", { cause: error });
    }
    // The words for an ended sign-in differ from app to app, so we ask instead of reading them.
    if ((await this.stateOf(accountId).catch(() => "active")) === "ended") {
      return new ConnectorError("reconnect", "The account has to be connected again, under Connections.", { cause: error });
    }
    if (isRefused) return new ConnectorError("invalid", error.message.slice(0, LONGEST_REASON), { cause: error });
    const wasRejected = status !== undefined && status < 500;
    return isWrite && !wasRejected
      ? new ConnectorError("uncertain", "It is not known whether this was done.", { cause: error })
      : new ConnectorError("unavailable", "It cannot be reached right now.", { cause: error });
  }

  /** The way in that Composio looks after itself, unless the environment names another one. */
  private authConfigOf(composio: Composio, toolkit: string): Promise<string> {
    const chosen = (process.env[`COMPOSIO_${toolkit.toUpperCase()}_AUTH_CONFIG_ID`] ?? "").trim();
    if (chosen) return Promise.resolve(chosen);
    const known = this.authConfigs.get(toolkit);
    if (known) return known;
    const found = findAuthConfig(composio, toolkit);
    this.authConfigs.set(toolkit, found);
    found.catch(() => this.authConfigs.delete(toolkit));
    return found;
  }

  private async ask<T>(what: string, request: (composio: Composio) => Promise<T>): Promise<T> {
    const composio = this.connect();
    try {
      return await request(composio);
    } catch (error) {
      const status = statusOf(error);
      this.logger.error(`${what} failed: ${describe(error)}`);
      throw status === 401 || status === 403
        ? new ConnectorError("not_configured", "Connections are not set up on this server.", { cause: error })
        : new ConnectorError("unavailable", "Connections cannot be reached right now. Try again in a minute.", { cause: error });
    }
  }

  private connect(): Composio {
    if (!this.isConfigured()) throw new ConnectorError("not_configured", "Connections are not set up on this server.");
    return (this.composio ??= new Composio({ apiKey: keyOf(), allowTracking: false }));
  }
}

/** Composio reached the app, and the app said no. */
class RefusedError extends Error {}

async function findAuthConfig(composio: Composio, toolkit: string): Promise<string> {
  const { items } = await composio.authConfigs.list({ toolkit, isComposioManaged: true }, within(REQUEST_MS));
  const usable = items.find(({ status }) => status === "ENABLED");
  if (usable) return usable.id;
  const made = await composio.authConfigs.create(
    toolkit,
    { type: "use_composio_managed_auth", name: `Dolphin ${toolkit}` },
    within(REQUEST_MS),
  );
  return made.id;
}

function keyOf(): string {
  return (process.env.COMPOSIO_API_KEY ?? "").trim();
}

function within(ms: number): { signal: AbortSignal } {
  return { signal: AbortSignal.timeout(ms) };
}

/** The SDK wraps what the server answered, sometimes more than once. */
function statusOf(error: unknown): number | undefined {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    const { status } = at as { status?: unknown };
    if (typeof status === "number") return status;
  }
  return undefined;
}

/** Without what the app answered, which can hold words of the user. */
function describe(error: unknown): string {
  if (error instanceof RefusedError) return "the app refused it";
  const status = statusOf(error);
  const name = error instanceof Error ? error.name : "unknown";
  return status === undefined ? name : `${name}, status ${status}`;
}
