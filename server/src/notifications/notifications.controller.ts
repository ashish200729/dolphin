import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from "@nestjs/common";
import { z } from "zod";

import { CurrentUser, type AuthenticatedUser } from "../auth/decorators/current-user.decorator.ts";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard.ts";
import { NotificationsService } from "./notifications.service.ts";

const registerDeviceSchema = z.object({
  token: z.string().trim().min(10).max(500),
  platform: z.enum(["android", "ios", "web"]),
});

@Controller("devices")
@UseGuards(SupabaseAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
export class NotificationsController {
  constructor(
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  @Post()
  @HttpCode(200)
  async registerDevice(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Body({ schema: registerDeviceSchema }) body: z.infer<typeof registerDeviceSchema>,
  ) {
    await this.notifications.registerDevice(userId, body.token, body.platform);
    return { saved: true };
  }
}
