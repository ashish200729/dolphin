import { z } from "zod";

const envSchema = z.object({
  SARVAM_API_KEY: z.string().trim().min(1).optional().catch(undefined),
  LLM_BASE_URL: z.string().catch(""),
  LLM_API_KEY: z.string().catch(""),
});

/** For what only Sarvam does. The key of the language model will do when that is Sarvam's too. Null without one. */
export function sarvamKey(): string | null {
  const { SARVAM_API_KEY, LLM_BASE_URL, LLM_API_KEY } = envSchema.parse(process.env);
  return SARVAM_API_KEY ?? ((LLM_BASE_URL.startsWith("https://api.sarvam.ai/") && LLM_API_KEY) || null);
}
