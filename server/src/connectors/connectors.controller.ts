import type { ServerResponse } from "node:http";

import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from "@nestjs/common";
import { z } from "zod";

import { type AuthenticatedUser, CurrentUser } from "../auth/decorators/current-user.decorator.ts";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard.ts";
import { type ConnectorId, CONNECTOR_IDS } from "./catalog.ts";
import { ConnectionService } from "./connection.service.ts";
import { isOurApp, returnPage, webAppUrl, withQuery } from "./return-url.ts";

const startSchema = z.object({
  returnUrl: z.string().max(500).refine(isOurApp, "That is not an address of the app. Set WEB_APP_URL on the server."),
});
const completeSchema = z.union([
  z.object({ attempt: z.uuid() }),
  z.object({ sessionUri: z.string().trim().min(1).max(2_000) }),
]);
const changeSchema = z.object({ newMailAlerts: z.boolean() });

const connectorId = () => Param("id", { schema: z.enum(CONNECTOR_IDS) });

/** The other apps of the user, such as Gmail. The app itself never hears of Composio. */
@Controller("connectors")
@UsePipes(StandardSchemaValidationPipe)
export class ConnectorsController {
  constructor(@Inject(ConnectionService) private readonly connections: ConnectionService) {}

  @Get()
  @UseGuards(SupabaseAuthGuard)
  async list(@CurrentUser() { id: userId }: AuthenticatedUser) {
    return { connectors: await this.connections.list(userId) };
  }

  /**
   * Where Composio sends the browser when callback verification is on. That is one address for everyone, so it
   * leads on to the web app, or on a phone to a page that opens the app. The proof is worth nothing without the
   * sign-in of the user who began.
   */
  @Get("verify")
  verify(
    @Query("session_uri") sessionUri: unknown,
    @Headers("user-agent") userAgent: string | undefined,
    @Res() response: ServerResponse,
  ): void {
    const query: Record<string, string> = typeof sessionUri === "string" ? { session_uri: sessionUri } : { status: "failed" };
    const website = webAppUrl() && withQuery(`${webAppUrl()}/connections`, query);
    response.setHeader("cache-control", "no-store");
    if (website && !/android|iphone|ipad/i.test(userAgent ?? "")) {
      response.writeHead(302, { location: website }).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" });
    response.end(returnPage(withQuery("dolphin://connections", query), website));
  }

  @Post("complete")
  @HttpCode(200)
  @UseGuards(SupabaseAuthGuard)
  async complete(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: completeSchema }) body: z.infer<typeof completeSchema>,
  ) {
    return { connector: await this.connections.complete(user, body) };
  }

  @Post(":id/start")
  @HttpCode(200)
  @UseGuards(SupabaseAuthGuard)
  async start(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @connectorId() id: ConnectorId,
    @Body({ schema: startSchema }) { returnUrl }: z.infer<typeof startSchema>,
  ) {
    return { url: await this.connections.start(userId, id, returnUrl) };
  }

  @Patch(":id")
  @UseGuards(SupabaseAuthGuard)
  async change(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @connectorId() id: ConnectorId,
    @Body({ schema: changeSchema }) { newMailAlerts }: z.infer<typeof changeSchema>,
  ) {
    return { connector: await this.connections.setNewMailAlerts(userId, id, newMailAlerts) };
  }

  @Delete(":id")
  @UseGuards(SupabaseAuthGuard)
  disconnect(@CurrentUser() { id: userId }: AuthenticatedUser, @connectorId() id: ConnectorId) {
    return this.connections.disconnect(userId, id);
  }
}
