import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  Module,
} from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";

import { NotificationsController } from "../notifications/notifications.controller.ts";
import { NotificationsService } from "../notifications/notifications.service.ts";
import { PrismaService } from "../prisma.service.ts";
import { ApprovalsController } from "./approvals.controller.ts";
import { ConnectorsController } from "./connectors.controller.ts";
import { ComposioGmailProvider } from "./email/adapters/composio-gmail/composio-gmail.provider.ts";
import { EMAIL_PROVIDER } from "./email/email-provider.ts";
import { EmailService } from "./email/email.service.ts";
import { GmailConnector } from "./email/gmail.connector.ts";
import { ComposioWebhookVerifier } from "./gateway/composio/composio-webhook.verifier.ts";
import { ComposioGateway } from "./gateway/composio/composio.gateway.ts";
import { INTEGRATION_GATEWAY } from "./gateway/integration-gateway.ts";
import { ActionService } from "./platform/action.service.ts";
import { AuditLog } from "./platform/audit-log.service.ts";
import { ConnectionService } from "./platform/connection.service.ts";
import { ConnectorRegistry } from "./platform/connector-registry.service.ts";
import { ContentTagger } from "./platform/content-tagger.ts";
import { EncryptedCache } from "./platform/encrypted-cache.ts";
import { ConnectorError } from "./platform/errors.ts";
import { RoutineRunner } from "./platform/routine-runner.service.ts";
import { ToolRegistry } from "./platform/tool-registry.service.ts";
import { ComposioWebhookController } from "./webhooks.controller.ts";

@Catch(ConnectorError)
export class ConnectorErrorFilter implements ExceptionFilter {
  catch(exception: ConnectorError, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<{
      status: (code: number) => { json: (body: unknown) => void };
    }>();
    response.status(exception.httpStatus).json({
      error: exception.code,
      message: exception.safeMessage,
    });
  }
}

@Module({
  controllers: [
    ConnectorsController,
    ApprovalsController,
    ComposioWebhookController,
    NotificationsController,
  ],
  providers: [
    PrismaService,
    NotificationsService,
    AuditLog,
    EncryptedCache,
    ContentTagger,
    ConnectorRegistry,
    ToolRegistry,
    {
      provide: INTEGRATION_GATEWAY,
      useClass: ComposioGateway,
    },
    ComposioWebhookVerifier,
    ConnectionService,
    ActionService,
    RoutineRunner,
    {
      provide: EMAIL_PROVIDER,
      useClass: ComposioGmailProvider,
    },
    EmailService,
    GmailConnector,
    {
      provide: APP_FILTER,
      useClass: ConnectorErrorFilter,
    },
  ],
  exports: [
    ConnectorRegistry,
    ToolRegistry,
    ConnectionService,
    ActionService,
    ContentTagger,
    NotificationsService,
  ],
})
export class ConnectorsModule {}
