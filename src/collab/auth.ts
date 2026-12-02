import { SignJWT, errors, jwtVerify } from "jose";

export type CollabPermission = "read" | "write";

/** Claims a collaboration token carries, besides the standard `exp`, `sub`, etc. */
export interface CollabClaims {
  /** The one room this token opens. */
  room: string;
  /** `read` connects read-only; `write` can edit (and upload, see `authenticateUpload`). */
  permission: CollabPermission;
  /** Optional display name, available to server hooks via the connection context. */
  name?: string;
}

/** An upload-only token for `POST /api/upload`. It opens no room. */
export interface UploadClaims {
  permission: "upload";
  room?: string;
  name?: string;
}

export interface CollabAuthConfig {
  /** HS256 key, at least 32 characters. Without it only anonymous access can work. */
  secret?: string;
  /** Accept connections without a token, with write access. Local development only. */
  allowAnonymous: boolean;
  issuer?: string;
  audience?: string;
  /** Seconds of clock skew allowed on `exp`, here and when open connections are closed. Defaults to 5. */
  clockToleranceSec?: number;
}

export const DEFAULT_CLOCK_TOLERANCE_SEC = 5;

export interface CollabAuthResult {
  readOnly: boolean;
  /** `sub` from the token, or null for an anonymous connection. */
  userId: string | null;
  name: string | null;
  /** `exp` from the token in ms since the epoch, or null for an anonymous connection. */
  expiresAt: number | null;
}

/**
 * Rejections carry a `reason`, which Hocuspocus forwards to the client's
 * `onAuthenticationFailed({ reason })`.
 */
export class CollabAuthError extends Error {
  reason: string;
  constructor(reason: string, message = reason) {
    super(message);
    this.reason = reason;
  }
}

export const MIN_SECRET_LENGTH = 32;

export function collabAuthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CollabAuthConfig {
  return {
    secret: env.COLLAB_SECRET || undefined,
    allowAnonymous: env.COLLAB_ALLOW_ANONYMOUS === "true",
    issuer: env.COLLAB_JWT_ISSUER || undefined,
    audience: env.COLLAB_JWT_AUDIENCE || undefined,
  };
}

/** A problem with the config that means tokens can't be verified, or null. */
export function collabAuthConfigProblem(config: CollabAuthConfig): string | null {
  if (!config.secret) {
    return config.allowAnonymous
      ? null
      : "COLLAB_SECRET is not set and COLLAB_ALLOW_ANONYMOUS isn't true, so every collaboration connection will be rejected.";
  }
  if (config.secret.length < MIN_SECRET_LENGTH) {
    return `COLLAB_SECRET must be at least ${MIN_SECRET_LENGTH} characters; tokens will be rejected.`;
  }
  return null;
}

function key(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

/** Verifies signature, `exp`, issuer and audience. Throws CollabAuthError. */
async function verifyToken(token: string, config: CollabAuthConfig): Promise<Record<string, unknown>> {
  if (!config.secret || config.secret.length < MIN_SECRET_LENGTH) {
    throw new CollabAuthError("server-misconfigured", "The server can't verify tokens.");
  }
  try {
    const { payload } = await jwtVerify(token, key(config.secret), {
      algorithms: ["HS256"],
      requiredClaims: ["exp"],
      issuer: config.issuer,
      audience: config.audience,
      clockTolerance: config.clockToleranceSec ?? DEFAULT_CLOCK_TOLERANCE_SEC,
    });
    return payload;
  } catch (error) {
    if (error instanceof errors.JWTExpired) throw new CollabAuthError("token-expired", "The token has expired.");
    throw new CollabAuthError("invalid-token", "The token is not valid.");
  }
}

/** Checks a connection's token against the room it asked for. */
export async function authenticateCollab(
  token: string | null | undefined,
  room: string,
  config: CollabAuthConfig,
): Promise<CollabAuthResult> {
  if (!token) {
    if (config.allowAnonymous) return { readOnly: false, userId: null, name: null, expiresAt: null };
    throw new CollabAuthError("missing-token", "A token is required to join this room.");
  }
  const payload = await verifyToken(token, config);

  if (payload.room !== room) {
    throw new CollabAuthError("room-mismatch", "The token is for a different room.");
  }
  if (payload.permission !== "read" && payload.permission !== "write") {
    throw new CollabAuthError("invalid-token", 'The token needs a "permission" of "read" or "write".');
  }
  return {
    readOnly: payload.permission === "read",
    userId: typeof payload.sub === "string" ? payload.sub : null,
    name: typeof payload.name === "string" ? payload.name : null,
    expiresAt: typeof payload.exp === "number" ? payload.exp * 1000 : null,
  };
}

/**
 * Checks a token for `POST /api/upload`: an `upload` token, or a room `write`
 * token (anyone who can edit a room can already put any URL in it). `read`
 * tokens are refused with reason `forbidden`.
 */
export async function authenticateUpload(
  token: string,
  config: CollabAuthConfig,
): Promise<{ userId: string | null }> {
  const payload = await verifyToken(token, config);
  if (payload.permission !== "upload" && payload.permission !== "write") {
    throw new CollabAuthError("forbidden", 'Uploads need a token with "upload" or "write" permission.');
  }
  return { userId: typeof payload.sub === "string" ? payload.sub : null };
}

/**
 * Checks a token for `GET /api/unfurl`. Reading a public page needs `read`,
 * `write`, or `upload`. Anything else is `forbidden`.
 */
export async function authenticateUnfurl(token: string, config: CollabAuthConfig): Promise<void> {
  const payload = await verifyToken(token, config);
  if (payload.permission !== "read" && payload.permission !== "write" && payload.permission !== "upload") {
    throw new CollabAuthError("forbidden", 'Unfurl needs a token with "read", "write", or "upload" permission.');
  }
}

/**
 * Mints a token. Your app's backend does this for a signed-in user; it is
 * here for the `collab:token` script and tests.
 */
export async function signCollabToken(
  claims: (CollabClaims | UploadClaims) & { sub?: string },
  secret: string,
  { expiresIn = "1h", issuer, audience }: { expiresIn?: string | number; issuer?: string; audience?: string } = {},
): Promise<string> {
  const { sub, ...rest } = claims;
  let jwt = new SignJWT({ ...rest }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(expiresIn);
  if (sub) jwt = jwt.setSubject(sub);
  if (issuer) jwt = jwt.setIssuer(issuer);
  if (audience) jwt = jwt.setAudience(audience);
  return jwt.sign(key(secret));
}
