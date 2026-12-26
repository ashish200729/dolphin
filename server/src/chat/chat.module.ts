import { Module } from "@nestjs/common";

import { CallGateway } from "../calls/call.gateway.ts";
import { CallService } from "../calls/call.service.ts";
import { CallStore } from "../calls/call.store.ts";
import { AttachmentController } from "../files/attachment.controller.ts";
import { AttachmentService } from "../files/attachment.service.ts";
import { AttachmentStore } from "../files/attachment.store.ts";
import { JobService } from "../jobs/job.service.ts";
import { JobStore } from "../jobs/job.store.ts";
import { ConnectorsModule } from "../connectors/connectors.module.ts";
import { MemoryModule } from "../memory/memory.module.ts";
import { PrismaService } from "../prisma.service.ts";
import { ChatController } from "./chat.controller.ts";
import { ChatService } from "./chat.service.ts";
import { ChatStore } from "./chat.store.ts";
import { CompactionService } from "./compaction.service.ts";

@Module({
  imports: [MemoryModule, ConnectorsModule],
  controllers: [AttachmentController, ChatController],
  providers: [
    AttachmentService,
    AttachmentStore,
    CallGateway,
    CallService,
    CallStore,
    ChatService,
    ChatStore,
    CompactionService,
    JobService,
    JobStore,
    PrismaService,
  ],
})
export class ChatModule {}
