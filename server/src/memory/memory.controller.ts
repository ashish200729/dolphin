import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from "@nestjs/common";
import { z } from "zod";

import { CurrentUser, type AuthenticatedUser } from "../auth/decorators/current-user.decorator.ts";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard.ts";
import { MemoryJobsService } from "./memory-jobs.service.ts";
import { MemoryService } from "./memory.service.ts";
import { MEMORY_TYPES, REMINDER_ACTIONS } from "./memory.types.ts";

const listQuerySchema = z.object({
  type: z.enum(MEMORY_TYPES).optional(),
});

const reminderActionSchema = z.object({
  action: z.enum(REMINDER_ACTIONS),
  dueAt: z.string().optional(),
  repeatRule: z.string().optional(),
});

const pushTokenSchema = z.object({
  token: z.string().trim().min(10).max(500),
  platform: z.enum(["android", "ios"]),
});

const deletePushTokenSchema = z.object({
  token: z.string().trim().min(1).max(500),
});

@Controller("memory")
@UseGuards(SupabaseAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
export class MemoryController {
  constructor(@Inject(MemoryService) private readonly memory: MemoryService) {}

  @Get()
  async list(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Query({ schema: listQuerySchema }) query: z.infer<typeof listQuerySchema>,
  ) {
    return { memories: await this.memory.listMemories(userId, query.type) };
  }

  @Get("reminders")
  async listReminders(@CurrentUser() { id: userId }: AuthenticatedUser) {
    return { reminders: await this.memory.listReminders(userId) };
  }

  @Post("reminders/:id/action")
  @HttpCode(200)
  async actOnReminder(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
    @Body({ schema: reminderActionSchema }) body: z.infer<typeof reminderActionSchema>,
  ) {
    const updated = await this.memory.updateReminderAction(userId, id, body.action, {
      dueAt: body.dueAt,
      repeatRule: body.repeatRule,
    });
    if (!updated) throw new NotFoundException("Reminder not found.");
    return { reminder: updated };
  }

  @Post("push-tokens")
  @HttpCode(200)
  async registerPushToken(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Body({ schema: pushTokenSchema }) body: z.infer<typeof pushTokenSchema>,
  ) {
    await this.memory.registerPushToken(userId, body.token, body.platform);
    return { saved: true };
  }

  @Delete("push-tokens")
  @HttpCode(200)
  async unregisterPushToken(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Body({ schema: deletePushTokenSchema }) body: z.infer<typeof deletePushTokenSchema>,
  ) {
    await this.memory.removePushToken(userId, body.token);
    return { deleted: true };
  }

  @Delete("account")
  @HttpCode(200)
  async deleteAccount(@CurrentUser() { id: userId }: AuthenticatedUser) {
    await this.memory.deleteAccountData(userId);
    return { deleted: true };
  }

  // Last, or it would take the requests for the paths above.
  @Delete(":id")
  @HttpCode(200)
  async remove(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
  ) {
    const result = await this.memory.deleteMemory(userId, id);
    if (result.deletedIds.length === 0) {
      throw new NotFoundException("Memory not found.");
    }
    return { deleted: true, ...result };
  }
}

/**
 * A host that sleeps when nobody is connected cannot tell when a reminder is due, so something outside has
 * to call this every minute. Anyone may: it does only what is due anyway, and says nothing about it.
 */
@Controller("reminders")
export class DueRemindersController {
  constructor(@Inject(MemoryJobsService) private readonly jobs: MemoryJobsService) {}

  @Post("due")
  @HttpCode(204)
  async post(): Promise<void> {
    await this.jobs.catchUpForAnyone();
  }
}
