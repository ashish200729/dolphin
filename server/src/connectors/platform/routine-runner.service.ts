import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import { NotificationsService } from "../../notifications/notifications.service.ts";
import { PrismaService } from "../../prisma.service.ts";
import { ConnectionService } from "./connection.service.ts";
import { ConnectorRegistry } from "./connector-registry.service.ts";

const ROUTINE_QUEUE = "dolphin-connector-routines";
const ROUTINE_TICK_MS = 15 * 60_000; // Check every 15 minutes for due opt-in routines

/**
 * Shared read-only routine runner for all connectors.
 * Uses BullMQ repeatable jobs when `REDIS_URL` is configured, falling back to an interval timer in dev.
 * Never grants routines draft, modify, or send capabilities.
 */
@Injectable()
export class RoutineRunner implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(RoutineRunner.name);
  private redis: IORedis | null = null;
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private fallbackTimer: NodeJS.Timeout | undefined;
  private isStopping = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ConnectorRegistry) private readonly registry: ConnectorRegistry,
    @Inject(ConnectionService) private readonly connections: ConnectionService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    const redisUrl = (process.env.REDIS_URL ?? "").trim();
    if (redisUrl) {
      try {
        this.redis = new IORedis(redisUrl, { maxRetriesPerRequest: null });
        this.queue = new Queue(ROUTINE_QUEUE, { connection: this.redis });
        this.worker = new Worker(
          ROUTINE_QUEUE,
          async () => {
            await this.runDueRoutines();
          },
          { connection: this.redis },
        );
        void this.queue.upsertJobScheduler(
          "connector-routines-tick",
          { every: ROUTINE_TICK_MS },
          { name: "tick", data: {} },
        );
        return;
      } catch (err) {
        this.logger.warn(`BullMQ routine setup failed, using interval fallback: ${String(err)}`);
      }
    }

    this.logger.warn("REDIS_URL not set; connector routines will run on an in-process timer.");
    this.fallbackTimer = setInterval(() => {
      void this.runDueRoutines();
    }, ROUTINE_TICK_MS);
    this.fallbackTimer.unref();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.isStopping = true;
    clearInterval(this.fallbackTimer);
    await this.worker?.close().catch(() => {});
    await this.queue?.close().catch(() => {});
    await this.redis?.quit().catch(() => {});
  }

  async runDueRoutines(): Promise<void> {
    if (this.isStopping) return;

    const enabledSettings = await this.prisma.db.orm.public.ConnectorSetting.where({
      routinesEnabled: true,
    }).all();
    if (enabledSettings.length === 0) return;

    for (const setting of enabledSettings) {
      if (this.isStopping) break;
      const def = this.registry.get(setting.connectorId);
      if (!def || def.routines.length === 0) continue;

      let connection;
      try {
        connection = await this.connections.resolveConnectionRef(setting.userId, {
          connectionId: setting.connectionId,
        });
      } catch {
        continue;
      }

      for (const routine of def.routines) {
        try {
          await routine.run({
            userId: setting.userId,
            connection,
            settings: {
              routinesEnabled: setting.routinesEnabled,
              checkIntervalHours: setting.checkIntervalHours,
              urgentNotifications: setting.urgentNotifications,
              dailySummaryEnabled: setting.dailySummaryEnabled,
              dailySummaryTime: setting.dailySummaryTime,
              timezone: setting.timezone,
              lastCheckedAt: setting.lastCheckedAt,
              lastSummaryDate: setting.lastSummaryDate,
              notifiedItemIds: [...setting.notifiedItemIds],
            },
            notifyUser: async (title, body, data) => {
              await this.notifications.sendToUser(setting.userId, { title, body, data });
            },
            updateCursor: async (patch) => {
              await this.prisma.db.orm.public.ConnectorSetting.where({
                id: setting.id,
              }).updateAndCount({
                ...(patch.lastCheckedAt !== undefined
                  ? { lastCheckedAt: patch.lastCheckedAt }
                  : {}),
                ...(patch.lastSummaryDate !== undefined
                  ? { lastSummaryDate: patch.lastSummaryDate }
                  : {}),
                ...(patch.notifiedItemIds !== undefined
                  ? { notifiedItemIds: patch.notifiedItemIds.slice(-200) }
                  : {}),
              });
            },
          });
        } catch (error) {
          this.logger.warn(
            `Routine ${setting.connectorId}/${routine.id} failed for user: ${String(error)}`,
          );
        }
      }
    }
  }
}
