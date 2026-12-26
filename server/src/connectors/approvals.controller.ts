import {
  Controller,
  Get,
  HttpCode,
  Inject,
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
import { ActionService } from "./platform/action.service.ts";
import type { PendingActionStatus } from "./platform/types.ts";

const listQuerySchema = z.object({
  status: z
    .enum([
      "pending",
      "approved",
      "executing",
      "executed",
      "failed",
      "unknown",
      "rejected",
      "expired",
    ])
    .optional(),
});

@Controller("approvals")
@UseGuards(SupabaseAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
export class ApprovalsController {
  constructor(@Inject(ActionService) private readonly actions: ActionService) {}

  @Get()
  async list(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Query({ schema: listQuerySchema }) query: z.infer<typeof listQuerySchema>,
  ) {
    return {
      approvals: await this.actions.listActions(userId, {
        status: query.status as PendingActionStatus | undefined,
      }),
    };
  }

  @Get(":id")
  async get(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
  ) {
    return { approval: await this.actions.getAction(userId, id) };
  }

  @Post(":id/approve")
  @HttpCode(200)
  async approve(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
  ) {
    return { approval: await this.actions.approveAndExecute(userId, id) };
  }

  @Post(":id/reject")
  @HttpCode(200)
  async reject(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Param("id", { schema: z.uuid() }) id: string,
  ) {
    return { approval: await this.actions.rejectAction(userId, id) };
  }
}
