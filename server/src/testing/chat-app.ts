import type { ServerResponse } from "node:http";

import { NestFactory } from "@nestjs/core";

import { startTestDatabase } from "./database.ts";
import { listen, replyWithJson } from "./model-server.ts";
import { startSignIn } from "./sign-in.ts";

/**
 * Everything around the chat server: a database, a sign-in, and a model that answers as the test says.
 * After each reply the memory jobs ask the model too. They are told that there is nothing to remember, unless
 * the test has something to say to them in `learn`.
 *
 * Call `startServer` for each server that the test needs.
 */
export async function startChatApp(
  answer: (body: string, response: ServerResponse) => void,
  learn: (body: string) => object = () => ({ semantic: [], procedural: [], episodes: [] }),
) {
  const database = await startTestDatabase();
  const signIn = await startSignIn();
  const model = await listen(async (incoming, response) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    if (JSON.parse(body).reasoning_effort === null) replyWithJson(response, learn(body));
    else answer(body, response);
  });
  process.env.LLM_BASE_URL = model.url;
  process.env.LLM_API_KEY = "test-key";
  process.env.LLM_MODEL = "test-model";

  // They read the settings above when they are loaded.
  const { db } = await import("../prisma/db.ts");
  const { ChatModule } = await import("../chat/chat.module.ts");
  return {
    db,
    signToken: signIn.signToken,
    startServer: async () => {
      const app = await NestFactory.create(ChatModule, { logger: false, forceCloseConnections: true });
      await app.listen(0, "127.0.0.1");
      return { app, url: await app.getUrl() };
    },
    /** Close the servers first. */
    stop: async () => {
      signIn.stop();
      model.stop();
      await db.close();
      await database.stop();
    },
  };
}
