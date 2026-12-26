import type { ServerResponse } from "node:http";

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from "@nestjs/common";
import { z } from "zod";

import { CurrentUser, type AuthenticatedUser } from "../auth/decorators/current-user.decorator.ts";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard.ts";
import { toStorable } from "./chat-message.ts";
import { ChatService } from "./chat.service.ts";

const KEEP_ALIVE_MS = 15_000;
/** The app counts the same way, and tells the user before it sends. */
const MAX_MESSAGE_LENGTH = 20_000;
const MAX_ATTACHMENTS = 10;

const pageSchema = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const messageSchema = z
  .object({
    id: z.uuid(),
    replyId: z.uuid(),
    text: z.string().overwrite(toStorable).trim().max(MAX_MESSAGE_LENGTH),
    attachmentIds: z
      .array(z.uuid())
      .max(MAX_ATTACHMENTS)
      .refine((ids) => new Set(ids).size === ids.length)
      .default([]),
  })
  .refine(({ text, attachmentIds }) => text !== "" || attachmentIds.length > 0);
const replacementSchema = z.object({ id: z.uuid() });

const replyId = () => Param("id", { schema: z.uuid() });

/**
 * The user's one chat. The app picks the ids of new messages, so it can send any of these requests
 * again after a lost connection without doing anything twice.
 */
@Controller("chat")
@UseGuards(SupabaseAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
export class ChatController {
  constructor(@Inject(ChatService) private readonly chat: ChatService) {}

  @Get("messages")
  list(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Query({ schema: pageSchema }) query: z.infer<typeof pageSchema>,
  ) {
    return this.chat.page(userId, query);
  }

  @Post("messages")
  @HttpCode(200)
  async send(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @Body({ schema: messageSchema }) message: z.infer<typeof messageSchema>,
  ) {
    return { messages: await this.chat.send(userId, message) };
  }

  @Get("replies/:id")
  async read(@CurrentUser() { id: userId }: AuthenticatedUser, @replyId() id: string) {
    const reply = await this.chat.find(userId, id);
    if (!reply) throw new NotFoundException("There is no such reply.");
    return { reply };
  }

  @Post("replies/:id/pause")
  @HttpCode(200)
  async pause(@CurrentUser() { id: userId }: AuthenticatedUser, @replyId() id: string) {
    return { reply: await this.chat.pause(userId, id) };
  }

  @Post("replies/:id/resume")
  @HttpCode(200)
  async resume(@CurrentUser() { id: userId }: AuthenticatedUser, @replyId() id: string) {
    return { reply: await this.chat.resume(userId, id) };
  }

  @Post("replies/:id/replace")
  @HttpCode(200)
  async replace(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @replyId() id: string,
    @Body({ schema: replacementSchema }) body: z.infer<typeof replacementSchema>,
  ) {
    return { reply: await this.chat.replace(userId, id, body.id) };
  }

  @Get("work")
  work(@CurrentUser() { id: userId }: AuthenticatedUser) {
    return this.chat.work(userId);
  }

  @Post("work/stop")
  @HttpCode(200)
  stopWork(@CurrentUser() { id: userId }: AuthenticatedUser) {
    return this.chat.stopWork(userId);
  }

  /** One JSON event a line. Blank lines keep the connection open while the model thinks. */
  @Get("replies/:id/events")
  async follow(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @replyId() id: string,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const connection = new AbortController();
    response.on("close", () => connection.abort());
    response.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    });
    response.flushHeaders();
    const keepAlive = setInterval(() => response.write("\n"), KEEP_ALIVE_MS);

    try {
      for await (const event of this.chat.follow(userId, id, connection.signal)) {
        response.write(`${JSON.stringify(event)}\n`);
      }
    } catch (error) {
      if (!connection.signal.aborted) throw error;
    } finally {
      clearInterval(keepAlive);
      response.end();
    }
  }
}
