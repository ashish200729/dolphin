import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Res,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from "@nestjs/common";
import { z } from "zod";

import { CurrentUser, type AuthenticatedUser } from "../auth/decorators/current-user.decorator.ts";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard.ts";
import { ConnectionService } from "./platform/connection.service.ts";
import { ConnectorError } from "./platform/errors.ts";

const startSchema = z.object({
  returnUrl: z.string().trim().min(1).max(1_000).optional(),
});

const completeSchema = z.object({
  sessionUri: z.string().trim().min(1).max(2_000),
  connectorId: z.string().trim().min(1).max(64).optional(),
});

const updateSettingsSchema = z.object({
  routinesEnabled: z.boolean().optional(),
  checkIntervalHours: z.union([z.literal(3), z.literal(4)]).optional(),
  urgentNotifications: z.boolean().optional(),
  dailySummaryEnabled: z.boolean().optional(),
  dailySummaryTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
});

@Controller("connectors")
@UsePipes(StandardSchemaValidationPipe)
export class ConnectorsController {
  constructor(@Inject(ConnectionService) private readonly connections: ConnectionService) {}

  /**
   * Public verifier redirect endpoint for Composio Callback Identity Verification (Spec Section 5).
   * Receives single-use `session_uri` and redirects the browser back to the app (deep link) or web.
   * Never carries access tokens, refresh tokens, or connected account IDs.
   */
  @Get("verify")
  verifyRedirect(
    @Query("session_uri") sessionUri: string | undefined,
    @Query("return_to") returnTo: string | undefined,
    @Res() res: { redirect: (url: string) => void; status: (code: number) => { json: (body: unknown) => void } },
  ) {
    const uri = (sessionUri ?? "").trim();
    if (!uri) {
      res.status(400).json({ error: "Missing session_uri." });
      return;
    }

    const defaultReturn =
      (process.env.CONNECTOR_APP_RETURN_URL ?? "").trim() || "dolphin://connections";
    const safeReturn = isAllowedReturnUrl(returnTo) ? returnTo!.trim() : defaultReturn;
    const separator = safeReturn.includes("?") ? "&" : "?";
    res.redirect(`${safeReturn}${separator}session_uri=${encodeURIComponent(uri)}`);
  }

  @Get()
  @UseGuards(SupabaseAuthGuard)
  async list(@CurrentUser() { id: userId }: AuthenticatedUser) {
    const [connections, available] = await Promise.all([
      this.connections.listUserConnections(userId),
      this.connections.listAvailableConnectors(),
    ]);
    return { connections, available };
  }

  @Post("complete")
  @UseGuards(SupabaseAuthGuard)
  @HttpCode(200)
  async complete(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Body({ schema: completeSchema }) body: z.infer<typeof completeSchema>,
  ) {
    const connection = await this.connections.completeConnection(
      userId,
      body.sessionUri,
      body.connectorId,
    );
    return { connection };
  }

  @Post(":connectorId/start")
  @UseGuards(SupabaseAuthGuard)
  @HttpCode(200)
  async start(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("connectorId") connectorId: string,
    @Body({ schema: startSchema }) body: z.infer<typeof startSchema>,
  ) {
    const publicBase = (process.env.PUBLIC_BACKEND_URL ?? "").trim().replace(/\/+$/, "");
    const returnTo = body.returnUrl && isAllowedReturnUrl(body.returnUrl) ? body.returnUrl : undefined;
    const callbackUrl = publicBase
      ? `${publicBase}/connectors/verify${returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : ""}`
      : (returnTo ?? "dolphin://connections");

    const started = await this.connections.startConnection(userId, connectorId, callbackUrl);
    return started;
  }

  @Get(":id/settings")
  @UseGuards(SupabaseAuthGuard)
  async getSettings(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
  ) {
    return { settings: await this.connections.getSettings(userId, id) };
  }

  @Put(":id/settings")
  @UseGuards(SupabaseAuthGuard)
  async updateSettings(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
    @Body({ schema: updateSettingsSchema }) body: z.infer<typeof updateSettingsSchema>,
  ) {
    return { settings: await this.connections.updateSettings(userId, id, body) };
  }

  @Delete(":id")
  @UseGuards(SupabaseAuthGuard)
  @HttpCode(200)
  async disconnect(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
  ) {
    return this.connections.disconnect(userId, id);
  }
}

function isAllowedReturnUrl(url: string | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (trimmed.startsWith("dolphin://")) return true;
  try {
    const parsed = new URL(trimmed);
    const allowedWebOrigin = (process.env.WEB_APP_URL ?? "").trim();
    if (allowedWebOrigin && trimmed.startsWith(allowedWebOrigin)) return true;
    if (process.env.NODE_ENV === "production") {
      return false;
    }
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

export function mapConnectorErrorStatus(error: unknown): number {
  return error instanceof ConnectorError ? error.httpStatus : 500;
}
