import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import express, {
  type ErrorRequestHandler,
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import {
  CollabAuthError,
  authenticateUpload,
  collabAuthConfigFromEnv,
  type CollabAuthConfig,
} from "./collab/auth.js";
import { originAllowlist } from "./cors.js";

export const UPLOAD_PATH = "/api/upload";
export const UPLOADS_URL_PATH = "/uploads";

/**
 * MIME types accepted by default, mapped to the extension the file is stored
 * with. The stored name never comes from the client, so a file is always
 * served as one of these types. SVG and HTML are left out on purpose: served
 * from this origin they can run script.
 */
const DEFAULT_TYPES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/webm": ".weba",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "application/zip": ".zip",
};

/** `UPLOAD_ALLOWED_TYPES=image/png,image/jpeg` narrows the default list. */
function allowedTypes(env: NodeJS.ProcessEnv): Record<string, string> {
  const configured = env.UPLOAD_ALLOWED_TYPES?.split(",")
    .map((type) => type.trim().toLowerCase())
    .filter(Boolean);
  if (!configured?.length) return DEFAULT_TYPES;
  return Object.fromEntries(
    configured.flatMap((type) => (DEFAULT_TYPES[type] ? [[type, DEFAULT_TYPES[type]]] : [])),
  );
}

export interface UploadsConfig {
  enabled: boolean;
  dir: string;
  maxBytes: number;
  /** MIME type → stored extension. */
  allowedTypes: Record<string, string>;
  publicUrl?: string;
  rateLimit: number;
  rateLimitWindowMs: number;
  /** Total bytes UPLOAD_DIR may hold; null for no limit. */
  maxTotalBytes: number | null;
  /**
   * Accept uploads without a token when the request's Origin is in the CORS
   * allowlist. Development only: an Origin check is not authentication.
   */
  allowAnonymous: boolean;
  /** Verifies `Authorization: Bearer` tokens (same secret as collaboration). */
  auth: CollabAuthConfig;
  isAllowedOrigin(origin: string): boolean;
}

export function uploadsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): UploadsConfig {
  const totalMb = Number(env.UPLOADS_MAX_TOTAL_MB);
  return {
    enabled: env.ENABLE_UPLOADS === "true",
    dir: path.resolve(env.UPLOAD_DIR || "uploads"),
    maxBytes: Number(env.UPLOAD_MAX_BYTES) || 10 * 1024 * 1024,
    allowedTypes: allowedTypes(env),
    publicUrl: env.UPLOAD_PUBLIC_URL || undefined,
    rateLimit: Number(env.UPLOAD_RATE_LIMIT) || 30,
    rateLimitWindowMs: Number(env.UPLOAD_RATE_LIMIT_WINDOW_MS) || 60_000,
    maxTotalBytes: totalMb > 0 ? totalMb * 1024 * 1024 : 1024 * 1024 * 1024,
    allowAnonymous: env.UPLOADS_ALLOW_ANONYMOUS === "true",
    auth: collabAuthConfigFromEnv(env),
    isAllowedOrigin: originAllowlist(env),
  };
}

class UploadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** SVG, HTML, and XML in the first bytes, whatever Content-Type the client sent. */
const MARKUP_HEAD = /^\s*(?:<\?xml|<!doctype|<(?:svg|html|script|iframe)\b)/i;

export async function isMarkupUpload(filePath: string): Promise<boolean> {
  const head = (await readFile(filePath)).subarray(0, 512).toString("utf8");
  return MARKUP_HEAD.test(head);
}

function formatMb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;
}

function createUpload(config: UploadsConfig) {
  return multer({
    storage: multer.diskStorage({
      destination: config.dir,
      filename: (_req, file, done) => done(null, `${randomUUID()}${config.allowedTypes[file.mimetype]}`),
    }),
    limits: { fileSize: config.maxBytes, files: 1 },
    // Browsers send UTF-8 filenames; multer defaults to latin1.
    defParamCharset: "utf8",
    fileFilter: (_req, file, done) => {
      if (Object.hasOwn(config.allowedTypes, file.mimetype)) done(null, true);
      else done(new UploadError(415, `File type ${file.mimetype || "unknown"} is not allowed.`));
    },
  });
}

/** Bytes currently stored in `dir` (top level only; that is all uploads write). */
function directorySize(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) total += statSync(path.join(dir, entry.name)).size;
  }
  return total;
}

/**
 * Multipart POSTs are "simple" requests, so CORS does not stop another site
 * from sending one with the user's cookies. Every upload therefore needs
 * either a Bearer token (an `upload` or room `write` token), or, only when
 * UPLOADS_ALLOW_ANONYMOUS=true, an Origin header from the CORS allowlist.
 */
function authorizeUpload(config: UploadsConfig) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.get("authorization");
    if (header) {
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      if (!match) {
        res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Use an Authorization: Bearer token." });
        return;
      }
      try {
        await authenticateUpload(match[1], config.auth);
        next();
      } catch (error) {
        const reason = error instanceof CollabAuthError ? error.reason : "invalid-token";
        const status = reason === "forbidden" ? 403 : reason === "server-misconfigured" ? 500 : 401;
        res.status(status).json({ error: error instanceof Error ? error.message : "Not allowed.", reason });
      }
      return;
    }
    if (!config.allowAnonymous) {
      res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Uploads need a token.", reason: "missing-token" });
      return;
    }
    const origin = req.get("origin");
    if (!origin || !config.isAllowedOrigin(origin.replace(/\/$/, ""))) {
      res.status(403).json({ error: "This origin can't upload here.", reason: "origin" });
      return;
    }
    next();
  };
}

/** Public base URL for stored files; defaults to the host the request came in on. */
function publicBaseUrl(req: Request, config: UploadsConfig): string {
  return config.publicUrl?.replace(/\/$/, "") || `${req.protocol}://${req.get("host")}`;
}

const uploadErrorHandler =
  (config: UploadsConfig): ErrorRequestHandler =>
  (error, _req, res, next) => {
    if (error instanceof multer.MulterError) {
      const tooBig = error.code === "LIMIT_FILE_SIZE";
      res
        .status(tooBig ? 413 : 400)
        .json({ error: tooBig ? `File is larger than ${formatMb(config.maxBytes)}.` : error.message });
      return;
    }
    if (error instanceof UploadError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    next(error);
  };

/**
 * Example upload backend for the media blocks: `POST /api/upload` with a
 * multipart `file` field stores it under UPLOAD_DIR and responds with
 * `{ url, name, size, mimeType }`, the shape `uploadFile` resolves with.
 * Off unless ENABLE_UPLOADS=true. Requests need a Bearer token (see
 * `authorizeUpload`), and UPLOAD_DIR is capped at UPLOADS_MAX_TOTAL_MB.
 */
export function attachUploads(app: Express, config: UploadsConfig = uploadsConfigFromEnv()) {
  if (!config.enabled) return;
  mkdirSync(config.dir, { recursive: true });
  let usedBytes = directorySize(config.dir);
  const full = () =>
    new UploadError(507, "Upload storage is full. Ask an administrator to free some space.");

  app.use(
    UPLOADS_URL_PATH,
    express.static(config.dir, {
      index: false,
      dotfiles: "deny",
      setHeaders: (res, filePath) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        if (path.extname(filePath).toLowerCase() === ".pdf") {
          // Chrome refuses to render a PDF under a CSP sandbox. PDFs can't run
          // script in this origin's context, so serve them inline without it.
          res.setHeader("Content-Disposition", "inline");
          res.setHeader("Content-Security-Policy", "default-src 'none'; object-src 'self'; img-src 'self'");
          return;
        }
        // Opened directly, an upload gets no script and no same-origin access.
        res.setHeader("Content-Security-Policy", "default-src 'none'; media-src 'self'; img-src 'self'; sandbox");
      },
    }),
  );

  app.post(
    UPLOAD_PATH,
    rateLimit({
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimit,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "Too many uploads. Try again in a minute." },
    }),
    authorizeUpload(config),
    (_req: Request, _res: Response, next: NextFunction) => {
      next(config.maxTotalBytes !== null && usedBytes >= config.maxTotalBytes ? full() : undefined);
    },
    createUpload(config).single("file"),
    async (req: Request, res: Response, next: NextFunction) => {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "Send the file in a multipart field named \"file\"." });
        return;
      }
      if (await isMarkupUpload(file.path)) {
        await unlink(file.path).catch(() => {});
        res.status(415).json({ error: "This file looks like a web page, not the type it claims." });
        return;
      }
      if (config.maxTotalBytes !== null && usedBytes + file.size > config.maxTotalBytes) {
        await unlink(file.path).catch(() => {});
        next(full());
        return;
      }
      usedBytes += file.size;
      res.status(201).json({
        url: `${publicBaseUrl(req, config)}${UPLOADS_URL_PATH}/${file.filename}`,
        name: file.originalname,
        size: file.size,
        mimeType: file.mimetype,
      });
    },
    uploadErrorHandler(config),
  );
}

export function describeUploads(config: UploadsConfig = uploadsConfigFromEnv()): string {
  if (!config.enabled) return "Uploads off (set ENABLE_UPLOADS=true to enable POST /api/upload)";
  const access = config.allowAnonymous ? "token or allowlisted Origin (dev)" : "token required";
  const quota = config.maxTotalBytes === null ? "" : `, ${formatMb(config.maxTotalBytes)} total`;
  return `Uploads on POST ${UPLOAD_PATH} (${access}; max ${formatMb(config.maxBytes)} each${quota}, saved to ${config.dir})`;
}
