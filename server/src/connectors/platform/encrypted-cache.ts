import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import IORedis from "ioredis";

import { ConnectorError } from "./errors.ts";

const DEFAULT_CACHE_TTL_SECONDS = 10 * 60; // 10 minutes per spec section 13
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;

/**
 * Encrypts sensitive connector payloads (pending action snapshots and cached reads)
 * with AES-256-GCM using a key derived from `CONNECTOR_ENCRYPTION_KEY`.
 * In production, provide a 32-byte base64 key managed by Google Cloud KMS / secret manager.
 *
 * Cache uses Redis when `REDIS_URL` is configured, falling back to an in-memory TTL map in local dev.
 */
@Injectable()
export class EncryptedCache implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(EncryptedCache.name);
  private redis: IORedis | null = null;
  private readonly memoryCache = new Map<string, { value: string; expiresAt: number }>();
  private key: Buffer | null = null;

  onApplicationBootstrap(): void {
    this.key = this.loadKey();
    const redisUrl = (process.env.REDIS_URL ?? "").trim();
    if (redisUrl) {
      try {
        this.redis = new IORedis(redisUrl, {
          maxRetriesPerRequest: 2,
          lazyConnect: true,
        });
        this.redis.connect().catch((err: unknown) => {
          this.logger.warn(`Redis cache connection failed, using in-memory fallback: ${String(err)}`);
          this.redis = null;
        });
      } catch (err) {
        this.logger.warn(`Could not initialize Redis cache, using in-memory fallback: ${String(err)}`);
        this.redis = null;
      }
    } else {
      this.logger.warn("REDIS_URL not set; connector cache will use encrypted in-memory storage.");
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => {});
      this.redis = null;
    }
    this.memoryCache.clear();
  }

  private loadKey(): Buffer {
    const raw = (process.env.CONNECTOR_ENCRYPTION_KEY ?? "").trim();
    if (raw) {
      const decoded = Buffer.from(raw, "base64");
      if (decoded.length === KEY_BYTES) return decoded;
      // Allow arbitrary passphrase in dev while still producing a 256-bit key.
      return createHash("sha256").update(raw).digest();
    }
    if (process.env.NODE_ENV === "production") {
      this.logger.error(
        "CONNECTOR_ENCRYPTION_KEY is missing in production. Connector snapshot encryption will refuse operations until configured.",
      );
      return Buffer.alloc(0);
    }
    this.logger.warn(
      "CONNECTOR_ENCRYPTION_KEY is not set. Using ephemeral in-process dev key (snapshots will not survive restarts).",
    );
    return randomBytes(KEY_BYTES);
  }

  private requireKey(): Buffer {
    if (!this.key) {
      this.key = this.loadKey();
    }
    if (this.key.length !== KEY_BYTES) {
      throw new ConnectorError(
        "encryption_not_configured",
        "Connector encryption key is not configured on the server.",
      );
    }
    return this.key;
  }

  encryptJson(value: unknown): string {
    const key = this.requireKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const plaintext = Buffer.from(JSON.stringify(value), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString("base64")}.${authTag.toString("base64")}.${encrypted.toString("base64")}`;
  }

  decryptJson<T>(ciphertext: string): T {
    const key = this.requireKey();
    const parts = ciphertext.split(".");
    if (parts.length !== 3) {
      throw new ConnectorError("invalid_input", "Malformed encrypted payload.");
    }
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString("utf8")) as T;
  }

  async set(key: string, value: unknown, ttlSeconds = DEFAULT_CACHE_TTL_SECONDS): Promise<void> {
    const encrypted = this.encryptJson(value);
    if (this.redis) {
      try {
        await this.redis.set(key, encrypted, "EX", ttlSeconds);
        return;
      } catch {
        // Fall through to memory cache.
      }
    }
    this.memoryCache.set(key, {
      value: encrypted,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async get<T>(key: string): Promise<T | null> {
    let raw: string | null = null;
    if (this.redis) {
      try {
        raw = await this.redis.get(key);
      } catch {
        raw = null;
      }
    }
    if (raw === null) {
      const entry = this.memoryCache.get(key);
      if (entry && entry.expiresAt > Date.now()) {
        raw = entry.value;
      } else if (entry) {
        this.memoryCache.delete(key);
      }
    }
    if (raw === null) return null;
    try {
      return this.decryptJson<T>(raw);
    } catch {
      return null;
    }
  }

  async deleteByPrefix(prefix: string): Promise<void> {
    if (this.redis) {
      try {
        let cursor = "0";
        do {
          const [nextCursor, keys] = await this.redis.scan(
            cursor,
            "MATCH",
            `${prefix}*`,
            "COUNT",
            100,
          );
          cursor = nextCursor;
          if (keys.length > 0) {
            await this.redis.del(...keys);
          }
        } while (cursor !== "0");
      } catch {
        // Best effort on Redis.
      }
    }
    for (const key of this.memoryCache.keys()) {
      if (key.startsWith(prefix)) {
        this.memoryCache.delete(key);
      }
    }
  }
}
