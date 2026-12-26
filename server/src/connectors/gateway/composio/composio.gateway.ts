import { Composio } from "@composio/core";
import { Injectable, Logger } from "@nestjs/common";

import { ConnectorError, type GatewayErrorCode } from "../../platform/errors.ts";
import type {
  ConnectionRef,
  ExecResult,
  GatewayConnectionStatus,
  VendorOperation,
} from "../../platform/types.ts";
import type { IntegrationGateway } from "../integration-gateway.ts";

const WRITE_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 25_000;

/**
 * The ONLY execution adapter allowed to import `@composio/core`.
 * Enforces:
 *  - direct SDK tool execution with pinned toolkit version and explicit connectedAccountId
 *  - strict per-connector operation allowlist
 *  - no meta tools, no Proxy Execute, no MCP server, no sandbox
 *  - automatic file upload/download disabled
 *  - no automatic retries for write calls (timeouts become `status: 'unknown'`)
 */
@Injectable()
export class ComposioGateway implements IntegrationGateway {
  readonly vendor = "composio";
  private readonly logger = new Logger(ComposioGateway.name);
  private client: Composio | null = null;

  private requireClient(): Composio {
    if (this.client) return this.client;
    const apiKey = (process.env.COMPOSIO_API_KEY ?? "").trim();
    if (!apiKey) {
      throw new ConnectorError(
        "gateway_not_configured",
        "Composio API key is not configured on the server.",
      );
    }
    this.client = new Composio({
      apiKey,
      dangerouslyAllowAutoUploadDownloadFiles: false,
      allowTracking: false,
    });
    return this.client;
  }

  async startConnection(input: {
    userId: string;
    connectorId: string;
    authConfigId: string;
    returnUrl: string;
  }): Promise<{ authorizationUrl: string; vendorConnectionId: string }> {
    const client = this.requireClient();
    if (!input.authConfigId) {
      throw new ConnectorError(
        "gateway_not_configured",
        `Auth config ID is not configured for connector "${input.connectorId}".`,
      );
    }

    const request = await client.connectedAccounts.link(input.userId, input.authConfigId, {
      callbackUrl: input.returnUrl,
    });
    const redirectUrl = request.redirectUrl;
    const vendorConnectionId = (request as { id?: string }).id ?? "";
    if (!redirectUrl) {
      throw new ConnectorError("provider_error", "Could not create authorization link.");
    }
    return {
      authorizationUrl: redirectUrl,
      vendorConnectionId,
    };
  }

  async completeConnection(input: {
    userId: string;
    proof: string;
  }): Promise<{ vendorConnectionId: string; toolkitSlug?: string }> {
    const client = this.requireClient();
    try {
      const completed = await client.connectedAccounts.completeAuth({
        userId: input.userId,
        sessionUri: input.proof,
      });
      return {
        vendorConnectionId: completed.connectedAccountId,
        toolkitSlug: completed.toolkitSlug,
      };
    } catch (error) {
      this.logger.warn("completeAuth failed for user connection attempt.");
      throw new ConnectorError(
        "invalid_proof",
        "Could not verify and complete the connection.",
        { cause: error },
      );
    }
  }

  async getConnectionStatus(vendorConnectionId: string): Promise<GatewayConnectionStatus> {
    const client = this.requireClient();
    try {
      const account = (await client.connectedAccounts.get(vendorConnectionId)) as {
        status?: string;
        toolkit?: { slug?: string };
        state?: { val?: Record<string, unknown> };
        params?: Record<string, unknown>;
        data?: Record<string, unknown>;
      };

      const rawStatus = (account.status ?? "").toUpperCase();
      let status: GatewayConnectionStatus["status"] = "unknown";
      if (rawStatus === "ACTIVE") status = "active";
      else if (rawStatus === "INITIATED" || rawStatus === "PENDING") status = "pending";
      else if (rawStatus === "EXPIRED") status = "expired";
      else if (rawStatus === "REVOKED" || rawStatus === "INACTIVE") status = "revoked";
      else if (rawStatus === "FAILED") status = "failed";

      const scopes = extractScopes(account.state?.val, account.params);
      const externalAccount = extractEmail(account.state?.val, account.params, account.data);

      return {
        status,
        externalAccount,
        scopes,
        toolkitSlug: account.toolkit?.slug,
      };
    } catch (error) {
      this.logger.warn(`getConnectionStatus failed: ${safeErrorCode(error)}`);
      return { status: "unknown", scopes: [] };
    }
  }

  async disconnect(vendorConnectionId: string): Promise<{ revoked: boolean; deleted: boolean }> {
    const client = this.requireClient();
    let revoked = false;
    let deleted = false;

    // Revoke first (best effort), because deleting alone does not revoke OAuth grants.
    try {
      await client.connectedAccounts.revoke(vendorConnectionId);
      revoked = true;
    } catch {
      this.logger.warn("Best-effort revocation failed; user should revoke access in provider settings.");
    }

    try {
      await client.connectedAccounts.delete(vendorConnectionId);
      deleted = true;
    } catch {
      this.logger.warn("Failed to delete vendor connected account; retry required.");
    }

    return { revoked, deleted };
  }

  async execute<T = unknown>(
    ref: ConnectionRef,
    op: VendorOperation,
    opts: { kind: "read" | "write" },
  ): Promise<ExecResult<T>> {
    // Hard allowlist gate: refuse any operation not explicitly declared by the connector.
    if (!ref.allowedOperations.has(op.toolName)) {
      throw new ConnectorError(
        "operation_not_allowed",
        `Operation "${op.toolName}" is not allowed for connector "${ref.connectorId}".`,
      );
    }

    const client = this.requireClient();
    const timeoutMs = opts.kind === "write" ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS;

    try {
      const response = (await withTimeout(
        client.tools.execute(op.toolName, {
          userId: ref.userId,
          connectedAccountId: ref.vendorConnectionId,
          version: op.version,
          arguments: op.args,
        }),
        timeoutMs,
      )) as {
        successful?: boolean;
        data?: T;
        error?: string | null;
        log_id?: string;
        logId?: string;
      };

      const vendorLogId = response.logId ?? response.log_id;
      if (response.successful === false) {
        return {
          status: "failed",
          error: classifyErrorString(response.error ?? ""),
          message: "Provider operation did not succeed.",
          vendorLogId,
        };
      }

      return {
        status: "completed",
        data: (response.data ?? ({} as T)) as T,
        vendorLogId,
      };
    } catch (error) {
      if (opts.kind === "write" && isTimeoutError(error)) {
        // Spec section 6/8: A send/write that times out may still have been delivered. Never retry it.
        return {
          status: "unknown",
          message: "Operation timed out; delivery state is unknown.",
        };
      }
      return {
        status: "failed",
        error: safeErrorCode(error),
        message: "Provider request failed.",
      };
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error("TIMEOUT");
      err.name = "TimeoutError";
      reject(err);
    }, ms);
    timer.unref();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    /timeout|ETIMEDOUT|ECONNRESET/i.test(error.message)
  );
}

function classifyErrorString(msg: string): GatewayErrorCode {
  if (/unauthor|invalid.?grant|token.*expired|401|auth/i.test(msg)) return "auth_expired";
  if (/rate.?limit|quota|429|too many/i.test(msg)) return "rate_limited";
  if (/not.?found|404/i.test(msg)) return "not_found";
  if (/invalid|bad.?request|validation|400/i.test(msg)) return "invalid_input";
  return "provider_error";
}

function safeErrorCode(error: unknown): GatewayErrorCode {
  const status = (error as { status?: number; statusCode?: number } | null)?.status ??
    (error as { statusCode?: number } | null)?.statusCode;
  if (status === 401 || status === 403) return "auth_expired";
  if (status === 429) return "rate_limited";
  if (status === 404) return "not_found";
  if (status === 400 || status === 422) return "invalid_input";
  if (error instanceof Error) return classifyErrorString(error.message);
  return "provider_error";
}

function extractScopes(
  val?: Record<string, unknown>,
  params?: Record<string, unknown>,
): string[] {
  const candidate = val?.scope ?? val?.scopes ?? params?.scope ?? params?.scopes;
  if (Array.isArray(candidate)) {
    return candidate.filter((s): s is string => typeof s === "string");
  }
  if (typeof candidate === "string") {
    return candidate.split(/\s+/).filter(Boolean);
  }
  return [];
}

function extractEmail(
  val?: Record<string, unknown>,
  params?: Record<string, unknown>,
  data?: Record<string, unknown>,
): string | undefined {
  const candidates = [
    val?.email,
    val?.email_address,
    params?.email,
    params?.email_address,
    data?.email,
    data?.email_address,
    (val?.id_token_payload as Record<string, unknown> | undefined)?.email,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.includes("@")) return c.trim().toLowerCase();
  }
  const idToken = val?.id_token ?? params?.id_token ?? data?.id_token;
  if (typeof idToken === "string" && idToken.split(".").length === 3) {
    try {
      const payload = JSON.parse(
        Buffer.from(idToken.split(".")[1].replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8"),
      ) as { email?: unknown };
      if (typeof payload.email === "string" && payload.email.includes("@")) {
        return payload.email.trim().toLowerCase();
      }
    } catch {
      // Ignore malformed id_token.
    }
  }
  return undefined;
}
