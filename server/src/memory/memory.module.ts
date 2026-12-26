import { Module } from "@nestjs/common";

import { PrismaService } from "../prisma.service.ts";
import { EmbeddingsService } from "./embeddings.service.ts";
import { MemoryJobsService } from "./memory-jobs.service.ts";
import { DueRemindersController, MemoryController } from "./memory.controller.ts";
import { MemoryService } from "./memory.service.ts";
import { MemoryStore } from "./memory.store.ts";
import { PineconeService } from "./pinecone.service.ts";

@Module({
  controllers: [MemoryController, DueRemindersController],
  providers: [
    PrismaService,
    EmbeddingsService,
    PineconeService,
    MemoryStore,
    MemoryJobsService,
    MemoryService,
  ],
  exports: [MemoryService, MemoryStore, MemoryJobsService, PineconeService, EmbeddingsService],
})
export class MemoryModule {}
