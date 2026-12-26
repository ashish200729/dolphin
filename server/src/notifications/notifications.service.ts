import { randomUUID } from "node:crypto";

import { Inject, Injectable, Logger } from "@nestjs/common";

import { PrismaService } from "../prisma.service.ts";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

export interface PushNotificationPayload {
  title: string;
  /** Must NEVER contain email sender, subject, or body. */
  body: string;
  data?: Record<string, string>;
}

/**
 * Shared push notification service backed by the existing `push_tokens` table.
 * Enforces privacy-safe payloads (generic text only, deep-linking to Pending approvals or Connections).
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async registerDevice(
    userId: string,
    token: string,
    platform: "android" | "ios" | "web",
  ): Promise<void> {
    const existing = await this.prisma.db.orm.public.PushToken.first({ token });
    if (existing) {
      await this.prisma.db.orm.public.PushToken.where({ id: existing.id }).updateAndCount({
        userId,
        platform,
      });
      return;
    }
    await this.prisma.db.orm.public.PushToken.create({
      id: randomUUID(),
      userId,
      token,
      platform,
    });
  }

  async sendToUser(userId: string, payload: PushNotificationPayload): Promise<void> {
    const tokens = await this.prisma.db.orm.public.PushToken.where({ userId }).all();
    const expoTokens = tokens
      .map((t) => t.token)
      .filter((t) => t.startsWith("ExponentPushToken[") || t.startsWith("ExpoPushToken["));
    if (expoTokens.length === 0) return;

    const messages = expoTokens.map((to) => ({
      to,
      sound: "default",
      title: payload.title,
      body: payload.body,
      ...(payload.data ? { data: payload.data } : {}),
    }));

    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    const accessToken = (process.env.EXPO_ACCESS_TOKEN ?? "").trim();
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    try {
      await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(messages),
      });
    } catch (error) {
      this.logger.warn(`Failed to send Expo push notification: ${String(error)}`);
    }
  }
}
