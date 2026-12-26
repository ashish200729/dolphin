import { Logger } from "@nestjs/common";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const LONGEST_MS = 10_000;

export interface PushMessage {
  title: string;
  body: string;
  data: Record<string, unknown>;
}

const logger = new Logger("Push");

/** Shows a message on the user's phones. It is only a hint, so when it does not get there, nothing else fails. */
export async function sendPush(tokens: string[], message: PushMessage): Promise<void> {
  if (tokens.length === 0) return;
  const accessToken = (process.env.EXPO_ACCESS_TOKEN ?? "").trim();
  try {
    const response = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(accessToken && { authorization: `Bearer ${accessToken}` }),
      },
      body: JSON.stringify(tokens.map((to) => ({ to, ...message, sound: "default" }))),
      signal: AbortSignal.timeout(LONGEST_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      logger.warn(`Expo push failed (${response.status}): ${text.slice(0, 200)}`);
    }
  } catch (error) {
    logger.warn(`Expo push error: ${error instanceof Error ? error.message : String(error)}`);
  }
}
