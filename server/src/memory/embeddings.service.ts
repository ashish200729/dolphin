import { Injectable, Logger } from "@nestjs/common";
import { MEMORY_LIMITS } from "./memory.types.ts";

interface EmbeddingResponse {
  data?: Array<{ embedding?: number[]; index?: number }>;
}

/**
 * Generates 768-dimension unit-length embeddings using Sarvam's `embeddinggemma-2`
 * OpenAI-compatible endpoint, applying the required task prefixes.
 */
@Injectable()
export class EmbeddingsService {
  private readonly logger = new Logger(EmbeddingsService.name);
  private warnedMissing = false;

  get isConfigured(): boolean {
    return Boolean(this.apiKey && this.baseUrl);
  }

  private get baseUrl(): string {
    return (process.env.EMBEDDING_BASE_URL || process.env.LLM_BASE_URL || "")
      .trim()
      .replace(/\/+$/, "");
  }

  private get apiKey(): string {
    return (process.env.EMBEDDING_API_KEY || process.env.LLM_API_KEY || "").trim();
  }

  private get model(): string {
    return (process.env.EMBEDDING_MODEL || "embeddinggemma-2").trim();
  }

  /** Embed a batch of memory documents. */
  async embedDocuments(texts: string[]): Promise<number[][] | null> {
    if (texts.length === 0) return [];
    return this.embed(texts.map((text) => `title: none | text: ${text}`));
  }

  /** Embed a search query before querying Pinecone. */
  async embedQuery(query: string): Promise<number[] | null> {
    const vectors = await this.embed([`task: search result | query: ${query}`]);
    return vectors?.[0] ?? null;
  }

  private async embed(inputs: string[]): Promise<number[][] | null> {
    if (!this.isConfigured) {
      if (!this.warnedMissing) {
        this.warnedMissing = true;
        this.logger.warn(
          "Embeddings are not configured (set EMBEDDING_BASE_URL / EMBEDDING_API_KEY or LLM_*). Vector search is skipped.",
        );
      }
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: inputs,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        this.logger.warn(`Embedding request failed (${response.status}): ${body.slice(0, 200)}`);
        return null;
      }

      const json = (await response.json()) as EmbeddingResponse;
      const items = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (items.length !== inputs.length) {
        this.logger.warn(`Embedding count mismatch: expected ${inputs.length}, got ${items.length}`);
        return null;
      }

      const vectors: number[][] = [];
      for (const item of items) {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) return null;
        if (item.embedding.length !== MEMORY_LIMITS.embeddingDimension) {
          this.logger.warn(
            `Unexpected embedding dimension ${item.embedding.length} (expected ${MEMORY_LIMITS.embeddingDimension}).`,
          );
        }
        vectors.push(item.embedding);
      }
      return vectors;
    } catch (error) {
      this.logger.warn(`Embedding request error: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
