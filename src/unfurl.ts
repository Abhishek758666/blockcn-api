import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Express, NextFunction, Request, Response as ExpressResponse } from "express";
import { rateLimit } from "express-rate-limit";
import {
  authenticateUnfurl,
  collabAuthConfigFromEnv,
  CollabAuthError,
  type CollabAuthConfig,
} from "./collab/auth.js";

/** Why a URL was not read. The body never includes an address. */
export type UnfurlReason = "protocol" | "private" | "lookup" | "redirect" | "type" | "size" | "timeout" | "status";

export interface PageMetadata {
  url: string;
  title: string;
  description: string;
  image: string;
  favicon: string;
  siteName: string;
}

export type UnfurlResult = ({ ok: true } & PageMetadata) | { ok: false; reason: UnfurlReason };

export type LookupAddresses = (hostname: string) => Promise<string[]>;

export interface UnfurlDeps {
  lookup?: LookupAddresses;
  fetch?: typeof fetch;
  /** Body cap. Defaults to 512 KiB. */
  maxBytes?: number;
  /** Whole-request cap, including redirects. Defaults to 5 seconds. */
  timeoutMs?: number;
  maxRedirects?: number;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;

const BLOCKED_NAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);

/** True for loopback, private, link-local, multicast, and the metadata range. */
export function isPrivateAddress(address: string): boolean {
  const raw = address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (raw.startsWith("::ffff:")) return isPrivateAddress(raw.slice(7));
  const kind = isIP(raw);
  if (kind === 4) return ipv4Private(raw);
  if (kind === 6) return ipv6Private(raw);
  return false;
}

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map((part) => Number(part));
  if (a === undefined || b === undefined || Number.isNaN(a) || Number.isNaN(b)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function ipv6Private(ip: string): boolean {
  if (ip === "::1" || ip === "::") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return ipv4Private(mapped[1]);
  const head = Number.parseInt(ip.split(":")[0] || "0", 16);
  if (Number.isNaN(head)) return true;
  if (head >= 0xfc00 && head <= 0xfdff) return true;
  if (head >= 0xfe80 && head <= 0xfebf) return true;
  return false;
}

/** `http:` and `https:` only, with no userinfo. */
export function publicHttpUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return url;
}

async function hostIsPrivate(hostname: string, lookup: LookupAddresses): Promise<"ok" | UnfurlReason> {
  const name = hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (BLOCKED_NAMES.has(name) || name.endsWith(".localhost")) return "private";
  const addresses = isIP(name) ? [name] : await lookup(name).catch(() => null);
  if (!addresses || addresses.length === 0) return "lookup";
  if (addresses.some((address) => isPrivateAddress(address))) return "private";
  return "ok";
}

function attr(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
}

function decode(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function metaContent(html: string, key: string): string {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const prop = (attr(tag, "property") || attr(tag, "name")).toLowerCase();
    if (prop === key) return decode(attr(tag, "content"));
  }
  return "";
}

function absolute(value: string, base: string): string {
  if (!value) return "";
  try {
    const url = new URL(value, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

/** Open Graph, then Twitter, then the document title. Relative images are resolved. */
export function parsePageMetadata(html: string, pageUrl: string): PageMetadata {
  const titleTag = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
  const title = metaContent(html, "og:title") || metaContent(html, "twitter:title") || decode(titleTag?.[1]?.trim() ?? "");
  const description = metaContent(html, "og:description") || metaContent(html, "twitter:description");
  const image = absolute(metaContent(html, "og:image") || metaContent(html, "twitter:image"), pageUrl);
  const siteName = metaContent(html, "og:site_name");
  let favicon = "";
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = attr(tag, "rel").toLowerCase();
    if (rel.split(/\s+/).includes("icon")) {
      favicon = absolute(attr(tag, "href"), pageUrl);
      if (favicon) break;
    }
  }
  if (!favicon) favicon = absolute("/favicon.ico", pageUrl);
  return { url: pageUrl, title, description, image, favicon, siteName };
}

async function readLimited(response: globalThis.Response, limit: number): Promise<string | "size"> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return text.length > limit ? "size" : text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return "size";
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

/**
 * Reads a public page. Every hop is checked again, so a redirect onto a
 * private address is refused before that hop is fetched.
 */
export async function readUnfurl(input: string, deps: UnfurlDeps = {}): Promise<UnfurlResult> {
  const lookup = deps.lookup ?? defaultLookup;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = deps.maxRedirects ?? 5;
  const deadline = Date.now() + timeoutMs;
  let current = input;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const url = publicHttpUrl(current);
    if (!url) return { ok: false, reason: "protocol" };
    const host = await hostIsPrivate(url.hostname, lookup);
    if (host !== "ok") return { ok: false, reason: host };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, reason: "timeout" };

    let response: globalThis.Response;
    try {
      response = await withTimeout(
        fetchImpl(url.toString(), {
          redirect: "manual",
          signal: AbortSignal.timeout(remaining),
          headers: { accept: "text/html,application/xhtml+xml" },
        }),
        remaining,
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      return { ok: false, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "status" };
    }

    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get("location");
      if (!location) return { ok: false, reason: "redirect" };
      try {
        current = new URL(location, url).toString();
      } catch {
        return { ok: false, reason: "redirect" };
      }
      continue;
    }
    if (hop === maxRedirects && response.status >= 300 && response.status < 400) {
      return { ok: false, reason: "redirect" };
    }
    if (!response.ok) return { ok: false, reason: "status" };
    const type = response.headers.get("content-type") ?? "";
    if (!/text\/html|application\/xhtml\+xml/i.test(type)) return { ok: false, reason: "type" };
    const body = await readLimited(response, maxBytes);
    if (body === "size") return { ok: false, reason: "size" };
    return { ok: true, ...parsePageMetadata(body, url.toString()) };
  }
  return { ok: false, reason: "redirect" };
}

function withTimeout(work: Promise<globalThis.Response>, ms: number): Promise<globalThis.Response> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error("timeout");
      error.name = "TimeoutError";
      reject(error);
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function defaultLookup(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

interface CacheEntry {
  at: number;
  data: PageMetadata;
}

const cache = new Map<string, CacheEntry>();

function cached(url: string): PageMetadata | null {
  const entry = cache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(url);
    return null;
  }
  return entry.data;
}

function store(url: string, data: PageMetadata) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(url, { at: Date.now(), data });
}

export interface UnfurlRouteOptions {
  auth?: CollabAuthConfig;
  allowAnonymous?: boolean;
  lookup?: LookupAddresses;
  fetch?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
}

function authorize(config: CollabAuthConfig) {
  return async (req: Request, res: ExpressResponse, next: NextFunction) => {
    const header = req.get("authorization");
    if (!header) {
      if (config.allowAnonymous) {
        next();
        return;
      }
      res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Unfurl needs a token.", reason: "missing-token" });
      return;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match?.[1]) {
      res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Use an Authorization: Bearer token." });
      return;
    }
    try {
      await authenticateUnfurl(match[1], config);
      next();
    } catch (error) {
      const reason = error instanceof CollabAuthError ? error.reason : "invalid-token";
      const status = reason === "forbidden" ? 403 : reason === "server-misconfigured" ? 500 : 401;
      res.status(status).json({ error: error instanceof Error ? error.message : "Not allowed.", reason });
    }
  };
}

/** `GET /api/unfurl?url=`. Successes are cached. Refusals are not. */
export function attachUnfurl(app: Express, options: UnfurlRouteOptions = {}) {
  const auth = options.auth ?? collabAuthConfigFromEnv();
  if (options.allowAnonymous !== undefined) auth.allowAnonymous = options.allowAnonymous;
  app.get(
    "/api/unfurl",
    rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }),
    authorize(auth),
    (req, res) => {
      void handleUnfurl(req, res, options);
    },
  );
}

async function handleUnfurl(req: Request, res: ExpressResponse, options: UnfurlRouteOptions) {
  const url = typeof req.query.url === "string" ? req.query.url : "";
  const hit = url ? cached(url) : null;
  if (hit) {
    res.json(hit);
    return;
  }
  const result = await readUnfurl(url, options);
  if (!result.ok) {
    res.status(400).json({ error: "Could not read that page.", reason: result.reason });
    return;
  }
  const page: PageMetadata = {
    url: result.url,
    title: result.title,
    description: result.description,
    image: result.image,
    favicon: result.favicon,
    siteName: result.siteName,
  };
  store(url, page);
  res.json(page);
}

export function describeUnfurl(): string {
  return "Unfurl: GET /api/unfurl";
}
