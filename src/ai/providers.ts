import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";

export interface CompletionRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  signal: AbortSignal;
}

export interface AIProvider {
  name: "gemini" | "anthropic" | "openai";
  model: string;
  /** Why the provider can't run (e.g. a missing key), or null when it's ready. */
  missingConfig(): string | null;
  stream(request: CompletionRequest): AsyncIterable<string>;
}

/**
 * Why a completion ended without finishing: the model declined (`refusal`),
 * hit the output cap (`max_tokens`), or the request failed (`error`).
 */
export type StreamFailureReason = "refusal" | "max_tokens" | "error";

/** A provider-side failure whose message is safe to show to the user. */
export class ProviderError extends Error {
  reason: StreamFailureReason;
  constructor(message: string, reason: StreamFailureReason = "error") {
    super(message);
    this.reason = reason;
  }
}

const REFUSED = "The model declined this request.";
const CUT_OFF = "The response hit the output limit and was cut off.";
const STOPPED = "The response stopped before it finished.";

const GEMINI_REFUSALS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY"]);

/**
 * How a Gemini stream's `finishReason` ends the answer. Only STOP (or none)
 * is a finished answer; MAX_TOKENS is cut off, safety reasons are refusals,
 * and anything else (RECITATION, OTHER, reasons added later) stopped early,
 * so it is reported as truncated rather than shown as complete.
 */
export function geminiFinishError(finish: string | undefined): ProviderError | null {
  if (!finish || finish === "STOP" || finish === "FINISH_REASON_UNSPECIFIED") return null;
  if (finish === "MAX_TOKENS") return new ProviderError(CUT_OFF, "max_tokens");
  if (GEMINI_REFUSALS.has(finish)) return new ProviderError(REFUSED, "refusal");
  return new ProviderError(STOPPED, "error");
}

function geminiProvider(): AIProvider {
  const model = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  let client: GoogleGenAI | null = null;
  return {
    name: "gemini",
    model,
    missingConfig: () => (process.env.GEMINI_API_KEY ? null : "GEMINI_API_KEY is not set"),
    async *stream({ system, user, maxOutputTokens, signal }) {
      client ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const stream = await client.models.generateContentStream({
        model,
        contents: user,
        config: { systemInstruction: system, maxOutputTokens, abortSignal: signal },
      });
      let finish: string | undefined;
      for await (const chunk of stream) {
        if (chunk.text) yield chunk.text;
        finish = chunk.candidates?.[0]?.finishReason ?? finish;
      }
      const error = geminiFinishError(finish);
      if (error) throw error;
    },
  };
}

function anthropicProvider(): AIProvider {
  const model = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
  const effort = (process.env.ANTHROPIC_EFFORT || "medium") as "low" | "medium" | "high";
  // Server-side refusal fallback; turn off when ANTHROPIC_BASE_URL points at a proxy that rejects it.
  const fallbacks = process.env.ANTHROPIC_FALLBACKS !== "off";
  let client: Anthropic | null = null;
  return {
    name: "anthropic",
    model,
    missingConfig: () =>
      process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN
        ? null
        : "ANTHROPIC_API_KEY is not set",
    async *stream({ system, user, maxOutputTokens, signal }) {
      client ??= new Anthropic();
      const stream = client.beta.messages.stream(
        {
          model,
          max_tokens: maxOutputTokens,
          system,
          messages: [{ role: "user", content: user }],
          output_config: { effort },
          ...(fallbacks
            ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
            : {}),
        },
        { signal },
      );
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield event.delta.text;
        }
      }
      const message = await stream.finalMessage();
      // Check stop_reason: both of these end the stream normally but are not a finished answer.
      if (message.stop_reason === "refusal") throw new ProviderError(REFUSED, "refusal");
      if (message.stop_reason === "max_tokens") throw new ProviderError(CUT_OFF, "max_tokens");
    },
  };
}

function openaiProvider(): AIProvider {
  const model = process.env.OPENAI_MODEL || "gpt-5-mini";
  let client: OpenAI | null = null;
  return {
    name: "openai",
    model,
    missingConfig: () => (process.env.OPENAI_API_KEY ? null : "OPENAI_API_KEY is not set"),
    async *stream({ system, user, maxOutputTokens, signal }) {
      client ??= new OpenAI();
      const stream = await client.chat.completions.create(
        {
          model,
          stream: true,
          max_completion_tokens: maxOutputTokens,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        },
        { signal },
      );
      let finish: string | null | undefined;
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content;
        if (text) yield text;
        finish = chunk.choices[0]?.finish_reason ?? finish;
      }
      if (finish === "length") throw new ProviderError(CUT_OFF, "max_tokens");
      if (finish === "content_filter") throw new ProviderError(REFUSED, "refusal");
    },
  };
}

const PROVIDERS = {
  gemini: geminiProvider,
  anthropic: anthropicProvider,
  openai: openaiProvider,
} as const;

/** The provider named by AI_PROVIDER (gemini, anthropic or openai). Defaults to gemini. */
export function createProvider(name = process.env.AI_PROVIDER || "gemini"): AIProvider {
  const factory = PROVIDERS[name.toLowerCase() as keyof typeof PROVIDERS];
  if (!factory) {
    throw new Error(`Unknown AI_PROVIDER "${name}". Use gemini, anthropic or openai.`);
  }
  return factory();
}
