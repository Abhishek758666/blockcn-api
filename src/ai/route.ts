import express, { type ErrorRequestHandler, type Express, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import {
  LONG_FORM_ACTIONS,
  buildSystemPrompt,
  buildUserContent,
  parseAskAIRequest,
  type AskAILimits,
} from "./prompts.js";
import { ProviderError, createProvider, type AIProvider } from "./providers.js";

export const AI_PATH = "/api/ai";

/**
 * Plain-text responses carry this header to say a failure after streaming
 * started is reported in a trailer (STREAM_ERROR_TRAILER) instead of the
 * stream just ending, so clients can tell a cut-off answer from a finished one.
 */
export const STREAM_PROTOCOL_HEADER = "X-Blockcn-Stream";
export const STREAM_PROTOCOL_VERSION = "v1";
/** Starts the plain-text error trailer: `\n\u0000BLOCKCN_ERROR:{"error":…,"reason":…}`. NUL never appears in model text. */
export const STREAM_ERROR_TRAILER = "\n\u0000BLOCKCN_ERROR:";

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const MAX_OUTPUT_TOKENS = envNumber("AI_MAX_OUTPUT_TOKENS", 4096);
const LONG_FORM_MAX_OUTPUT_TOKENS = envNumber("AI_LONG_FORM_MAX_OUTPUT_TOKENS", 16384);

const LIMITS: AskAILimits = {
  maxTextChars: envNumber("AI_MAX_TEXT_CHARS", 12_000),
  maxInstructionChars: envNumber("AI_MAX_INSTRUCTION_CHARS", 2_000),
  maxContextChars: envNumber("AI_MAX_CONTEXT_CHARS", 8_000),
};

export function maxOutputTokensFor(action: string): number {
  return LONG_FORM_ACTIONS.has(action) ? LONG_FORM_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
}

const limiter = rateLimit({
  windowMs: envNumber("AI_RATE_LIMIT_WINDOW_MS", 60_000),
  limit: envNumber("AI_RATE_LIMIT", 20),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many Ask AI requests. Try again in a minute." },
});

const jsonBody = express.json({ limit: process.env.AI_MAX_BODY || "64kb" });

/** Turns body-parser errors (too large, bad JSON) into the `{ error }` shape. */
const handleBodyError: ErrorRequestHandler = (error, _req, res, next) => {
  const status = (error as { status?: number }).status;
  if (status === 413) {
    res.status(413).json({ error: "Request is too large." });
    return;
  }
  if (status === 400) {
    res.status(400).json({ error: "Request body is not valid JSON." });
    return;
  }
  next(error);
};

function wantsEventStream(req: Request): boolean {
  return (req.get("accept") ?? "").includes("text/event-stream");
}

const askAI = (provider: AIProvider) => async function handleAskAI(req: Request, res: Response) {
  const missing = provider.missingConfig();
  if (missing) {
    res.status(500).json({ error: `${missing} on the server. Add it to server/.env (see .env.example).` });
    return;
  }

  const parsed = parseAskAIRequest(req.body, LIMITS);
  if (!parsed.ok) {
    res.status(parsed.status).json({ error: parsed.error });
    return;
  }
  const request = parsed.value;

  // Stop paying for tokens nobody will read.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  const sse = wantsEventStream(req);
  try {
    const stream = provider.stream({
      system: buildSystemPrompt(request.action, request.param),
      user: buildUserContent(request),
      maxOutputTokens: maxOutputTokensFor(request.action),
      signal: controller.signal,
    });

    const startStream = () => {
      if (res.headersSent) return;
      res.setHeader("Content-Type", sse ? "text/event-stream" : "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      if (sse) res.setHeader("X-Accel-Buffering", "no");
      else res.setHeader(STREAM_PROTOCOL_HEADER, STREAM_PROTOCOL_VERSION);
    };
    for await (const text of stream) {
      startStream();
      res.write(sse ? `data: ${JSON.stringify({ text })}\n\n` : text);
    }
    startStream();
    if (sse) res.write("data: [DONE]\n\n");
    res.end();
  } catch (error) {
    if (controller.signal.aborted) return;
    // Provider errors can carry request ids or account details; log them, send a generic message.
    const message = error instanceof ProviderError ? error.message : "The AI provider request failed.";
    const reason = error instanceof ProviderError ? error.reason : "error";
    if (!(error instanceof ProviderError)) console.error(`Ask AI (${provider.name}) failed:`, error);
    if (!res.headersSent) {
      res.status(502).json({ error: message, reason });
    } else {
      // Never end a started stream as if it had finished.
      const payload = JSON.stringify({ error: message, reason });
      res.write(sse ? `event: error\ndata: ${payload}\n\n` : `${STREAM_ERROR_TRAILER}${payload}`);
      res.end();
    }
  }
};

/**
 * `POST /api/ai` with `{ action, text?, instruction?, param?, context? }`.
 * Streams plain text, or server-sent events (`data: {"text": …}`) when the
 * request sends `Accept: text/event-stream`. A failure after the first chunk
 * ends plain text with STREAM_ERROR_TRAILER and SSE with `event: error`; both
 * carry `{ error, reason }` where reason is refusal, max_tokens or error.
 */
export function attachAI(app: Express, provider: AIProvider = createProvider()) {
  app.post(AI_PATH, limiter, jsonBody, handleBodyError, askAI(provider));
  return provider;
}

export function describeAI(provider: AIProvider): string {
  return `Ask AI on POST ${AI_PATH} (${provider.name}, ${provider.model})`;
}
