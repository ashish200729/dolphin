import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { startPrismaDevServer } from "@prisma/dev";

/**
 * Points DATABASE_URL at an empty database with our tables, so call it before importing `db`.
 * Set TEST_DATABASE_URL to an empty Postgres database to use that one instead.
 */
export async function startTestDatabase(): Promise<{ stop: () => Promise<void> }> {
  // Importing `db` reads .env, which must not lead a test to the Pinecone or Redis of the developer.
  process.env.PINECONE_API_KEY = "";
  process.env.REDIS_URL = "";
  const url = process.env.TEST_DATABASE_URL;
  const server = url ? null : await startPrismaDevServer({ name: `dolphin-test-${process.pid}` });
  process.env.DATABASE_URL = url ?? withOneConnection(server?.database.prismaORMConnectionString);
  await promisify(execFile)(process.platform === "win32" ? "npx.cmd" : "npx", ["prisma", "db", "init"], {
    env: process.env,
    shell: process.platform === "win32",
  });
  return { stop: async () => server?.close() };
}

/** The database that we start mixes up queries that several connections send at the same time. */
function withOneConnection(url = ""): string {
  const address = new URL(url);
  address.searchParams.set("connection_limit", "1");
  return address.href;
}
