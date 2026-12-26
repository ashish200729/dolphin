import { Composio } from "@composio/core";
import { Injectable, Logger } from "@nestjs/common";

export interface VerifiedWebhookEvent {
  type: string;
  vendorConnectionId?: string;
  userId?: string;
  payload: Record<string, unknown>;
}

/**
 * The ONLY file besides ComposioGateway permitted to import `@composio/core`.
 * Verifies signed webhook payloads (e.g. `composio.connected_account.expired`).
 */
@Injectable()
export class ComposioWebhookVerifier {
  private readonly logger = new Logger(ComposioWebhookVerifier.name);

  async verify(input: {
    id: string;
    timestamp: string;
    signature: string;
    rawBody: string;
  }): Promise<VerifiedWebhookEvent | null> {
    const secret = (process.env.COMPOSIO_WEBHOOK_SECRET ?? "").trim();
    const apiKey = (process.env.COMPOSIO_API_KEY ?? "").trim();
    if (!secret || !apiKey) {
      this.logger.warn("Webhook received but COMPOSIO_WEBHOOK_SECRET or COMPOSIO_API_KEY is missing.");
      return null;
    }

    try {
      const composio = new Composio({ apiKey, allowTracking: false });
      const verified = await composio.triggers.verifyWebhook({
        id: input.id,
        timestamp: input.timestamp,
        signature: input.signature,
        payload: input.rawBody,
        secret,
      });

      const raw = (verified.rawPayload ?? {}) as Record<string, unknown>;
      const eventType =
        typeof raw.type === "string"
          ? raw.type
          : typeof verified.payload?.triggerSlug === "string"
            ? verified.payload.triggerSlug
            : "unknown";
      const data = (raw.data ?? raw.payload ?? {}) as Record<string, unknown>;
      const vendorConnectionId =
        typeof data.id === "string"
          ? data.id
          : typeof data.connected_account_id === "string"
            ? data.connected_account_id
            : typeof data.connectedAccountId === "string"
              ? data.connectedAccountId
              : undefined;
      const userId =
        typeof data.user_id === "string"
          ? data.user_id
          : typeof data.userId === "string"
            ? data.userId
            : undefined;

      return {
        type: eventType,
        vendorConnectionId,
        userId,
        payload: raw,
      };
    } catch {
      this.logger.warn("Webhook signature verification failed.");
      return null;
    }
  }
}
