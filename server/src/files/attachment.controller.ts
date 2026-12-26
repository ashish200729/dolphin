import type { IncomingMessage, ServerResponse } from "node:http";

import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  PayloadTooLargeException,
  Put,
  Query,
  Req,
  Res,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from "@nestjs/common";
import { z } from "zod";

import { type AuthenticatedUser, CurrentUser } from "../auth/decorators/current-user.decorator.ts";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard.ts";
import { toStorable } from "../chat/chat-message.ts";
import { AttachmentService } from "./attachment.service.ts";
import { imageTypeOf } from "./file-kind.ts";

/** The app knows the same limit, and tells the user before it sends anything. */
const MOST_BYTES = 20 * 1024 * 1024;

const LONGEST_NAME = 200;

const sideSchema = z.coerce.number().int().min(1).max(20_000).optional();
const fileSchema = z.object({
  name: z.string().overwrite(toStorable).trim().min(1).transform((name) => toStorable(name.slice(0, LONGEST_NAME))),
  width: sideSchema,
  height: sideSchema,
});

const fileId = () => Param("id", { schema: z.uuid() });

/**
 * The files that go with messages. The app sends each one by itself as soon as it is picked, with an id that it
 * makes up, and then names those ids in the message. So sending one again does nothing twice.
 */
@Controller("chat/attachments")
@UseGuards(SupabaseAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
export class AttachmentController {
  constructor(@Inject(AttachmentService) private readonly attachments: AttachmentService) {}

  /** The body is the file and nothing else, as `application/octet-stream`. */
  @Put(":id")
  async add(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @fileId() id: string,
    @Query({ schema: fileSchema }) { name, width, height }: z.infer<typeof fileSchema>,
    @Req() request: IncomingMessage,
  ) {
    const bytes = await readBody(request);
    return { attachment: await this.attachments.add(userId, { id, name, width: width ?? null, height: height ?? null }, bytes) };
  }

  @Get(":id")
  async read(
    @CurrentUser() { id: userId }: AuthenticatedUser,
    @fileId() id: string,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const file = await this.attachments.find(userId, id);
    if (!file) throw new NotFoundException("There is no such file.");
    const bytes = Buffer.from(file.bytes);
    response.writeHead(200, {
      // A browser never gets to open anything but a picture on our address.
      "content-type": imageTypeOf(bytes) ?? "application/octet-stream",
      "content-length": bytes.length,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=31536000, immutable",
      vary: "Authorization",
    });
    response.end(bytes);
  }

  /** Does nothing to a file that was sent. */
  @Delete(":id")
  @HttpCode(204)
  async remove(@CurrentUser() { id: userId }: AuthenticatedUser, @fileId() id: string): Promise<void> {
    await this.attachments.remove(userId, id);
  }
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  if (Number(request.headers["content-length"] ?? 0) > MOST_BYTES) throw new PayloadTooLargeException();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MOST_BYTES) throw new PayloadTooLargeException();
    chunks.push(chunk);
  }
  if (length === 0) throw new BadRequestException("The file is empty.");
  return Buffer.concat(chunks, length);
}
