import {
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";

import { ComposioWebhookVerifier } from "./gateway/composio/composio-webhook.verifier.ts";
import { ConnectionService } from "./platform/connection.service.ts";

interface RawBodyRequest {
  rawBody?: Buffer;
  body?: unknown;
}

@Controller("webhooks")
export class ComposioWebhookController {
  private readonly logger = new Logger(ComposioWebhookController.name);

  constructor(
    @Inject(ComposioWebhookVerifier) private readonly verifier: ComposioWebhookVerifier,
    @Inject(ConnectionService) private readonly connections: ConnectionService,
  ) {}

  @Post("composio")
  @HttpCode(200)
  async handleComposioWebhook(
    @Headers("webhook-id") webhookId: string | undefined,
    @Headers("webhook-timestamp") webhookTimestamp: string | undefined,
    @Headers("webhook-signature") webhookSignature: string | undefined,
    @Req() req: RawBodyRequest,
  ) {
    const rawBody = req.rawBody
      ? req.rawBody.toString("utf8")
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body ?? {});

    if (!webhookId || !webhookTimestamp || !webhookSignature) {
      throw new UnauthorizedException("Missing webhook signature headers.");
    }

    const event = await this.verifier.verify({
      id: webhookId,
      timestamp: webhookTimestamp,
      signature: webhookSignature,
      rawBody,
    });

    if (!event) {
      throw new UnauthorizedException("Invalid webhook signature.");
    }

    if (
      event.type === "composio.connected_account.expired" &&
      event.vendorConnectionId
    ) {
      this.logger.log("Processing signed connection expiry event.");
      await this.connections.markReconnectRequiredByVendorId(event.vendorConnectionId);
    }

    return { received: true };
  }
}
