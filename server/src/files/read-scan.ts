import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import { AgentError, sarvamKey } from "../agent-core/index.ts";

const ADDRESS = "https://api.sarvam.ai/doc-ai/v1/job";
/** Sarvam takes no more in one go. */
export const MOST_SCANNED_PAGES = 20;
const PATIENCE_MS = 120_000;
const ASK_EVERY_MS = 1_500;

const startedSchema = z.object({ job_id: z.string() });
const statusSchema = z.object({ status: z.string() });
const resultSchema = z.object({
  documents: z.array(
    z.object({
      pages: z
        .array(z.object({ page_num: z.number(), blocks: z.array(z.object({ text: z.string().nullish() })).nullish() }))
        .nullish(),
    }),
  ),
});

/**
 * Reads the pictures of pages that a scanner makes, in any Indian language. One text for each page. Null when
 * Sarvam cannot read them, or when there is no key for it.
 */
export async function readScan(pdf: Buffer, signal: AbortSignal): Promise<string[] | null> {
  const key = sarvamKey();
  if (!key) return null;
  const until = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)]);
  const ask = async <T>(path: string, schema: z.ZodType<T>, body?: FormData): Promise<T | null> => {
    const response = await fetch(`${ADDRESS}/${path}`, {
      headers: { "api-subscription-key": key },
      signal: until,
      ...(body && { method: "POST", body }),
    });
    if (response.ok) return schema.parse(await response.json());
    await response.body?.cancel();
    if (response.status === 429 || response.status >= 500) {
      throw new AgentError("unavailable", `Sarvam could not read a scan: status ${response.status}`);
    }
    return null;
  };

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), "scan.pdf");
  form.append("output_format", "md");
  const job = await ask("parse", startedSchema, form);
  if (!job) return null;

  while (true) {
    await delay(ASK_EVERY_MS, undefined, { signal: until });
    const status = (await ask(`${job.job_id}/status`, statusSchema))?.status;
    if (status === "completed" || status === "partially_completed") break;
    if (status !== "pending" && status !== "running") return null;
  }
  const result = await ask(`${job.job_id}/results`, resultSchema);
  const pages = result?.documents.flatMap((document) => document.pages ?? []) ?? [];
  return pages
    .sort((a, b) => a.page_num - b.page_num)
    .map(({ blocks }) => (blocks ?? []).map(({ text }) => text ?? "").join("\n\n").trim());
}
