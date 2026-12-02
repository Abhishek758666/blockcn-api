import { readFileSync } from "node:fs";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type RawData } from "ws";
import { Hocuspocus, OutgoingMessage } from "@hocuspocus/server";
import * as Y from "yjs";
import {
  CollabAuthError,
  DEFAULT_CLOCK_TOLERANCE_SEC,
  authenticateCollab,
  collabAuthConfigFromEnv,
  collabAuthConfigProblem,
  type CollabAuthConfig,
} from "./collab/auth.js";
import { assertValidRoomName, isValidRoomName } from "./collab/rooms.js";
import { createStorage, describeStorage, type Storage } from "./collab/storage.js";
import { seedDocument, type CollabSeed, type SeedJSON } from "./collab/seed.js";

/** tsc does not emit this JSON. Accept it beside the compiled file or in the source tree. */
function loadDemoSeed(): SeedJSON {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "collab/demo-seed.json"), join(here, "../src/collab/demo-seed.json")];
  for (const file of candidates) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as SeedJSON;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error("Could not find collab/demo-seed.json next to the server or in src/collab.");
}

export const COLLABORATION_PATH = "/collaboration";

/** What `onAuthenticate` adds to each connection's context, for your own hooks. */
export interface CollabContext {
  /** `expiresAt` is the token's `exp` in ms (null when anonymous); token refreshes update it. */
  user: { id: string | null; name: string | null; readOnly: boolean; expiresAt: number | null };
}

/**
 * Close code for a document connection whose token expired (passed to
 * `connection.close`, so `onDisconnect` hooks see it). The socket stays open;
 * the client gets a `token-expired` auth failure for that document.
 */
export const TOKEN_EXPIRED_CLOSE_CODE = 4401;

export interface CollaborationOptions {
  storage: Storage;
  auth: CollabAuthConfig;
  /** How often open connections are checked for expiring tokens. Defaults to 30 s. */
  tokenSweepMs?: number;
  /** Ask the client for a fresh token when its current one expires within this window. Defaults to 60 s. */
  tokenRefreshWindowMs?: number;
  /**
   * Starter content for brand-new rooms (nothing in storage yet). It runs once
   * per room inside `onLoadDocument`, which Hocuspocus calls once even when
   * several clients open the room at the same moment, so the content is never
   * inserted twice. Clients should not seed.
   */
  seed?: CollabSeed;
  /**
   * Yjs garbage collection. `false` keeps deleted text so a snapshot can
   * restore it after the room is stored and loaded again. Disk and memory
   * grow with every edit. Defaults to on; `COLLAB_GC=off` turns it off.
   */
  gc?: boolean;
}

export interface Collaboration {
  hocuspocus: Hocuspocus<CollabContext>;
  /** Serves Hocuspocus on `ws://<host>/collaboration`, sharing the HTTP server's port. */
  attach(server: HttpServer): void;
  /**
   * Stops accepting connections, closes the open ones, and waits until every
   * pending store has been written. Pair with a timeout; see index.ts.
   */
  close(): Promise<void>;
  describe(): string;
}

// Hocuspocus v4 takes a Fetch-API Request rather than Node's IncomingMessage.
function toWebRequest(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  const host = request.headers.host ?? "localhost";
  return new Request(`http://${host}${request.url ?? "/"}`, { headers });
}

function toUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Yjs sync + awareness for the editor's collaboration add-on.
 *
 * - Room names are validated before anything else runs (`invalid-room`).
 * - `onAuthenticate` verifies a JWT for the room; `read` tokens get
 *   read-only connections, which Hocuspocus enforces by ignoring their edits.
 * - Documents load from and store to `storage`.
 */
export function createCollaboration({
  storage,
  auth,
  tokenSweepMs = 30_000,
  tokenRefreshWindowMs = 60_000,
  seed,
  gc = true,
}: CollaborationOptions): Collaboration {
  const pendingStores = new Set<Promise<void>>();
  let accepting = true;

  async function store(documentName: string, document: Y.Doc) {
    const pending = storage.store(documentName, Y.encodeStateAsUpdate(document));
    pendingStores.add(pending);
    try {
      await pending;
    } finally {
      pendingStores.delete(pending);
    }
  }

  const hocuspocus = new Hocuspocus<CollabContext>({
    quiet: true,
    async onConnect({ documentName }) {
      if (!isValidRoomName(documentName)) {
        throw new CollabAuthError("invalid-room", "Room names are 1-128 letters, digits, _ - . or :.");
      }
    },
    async onAuthenticate({ token, documentName, connectionConfig }) {
      const result = await authenticateCollab(token, documentName, auth);
      connectionConfig.readOnly = result.readOnly;
      return {
        user: { id: result.userId, name: result.name, readOnly: result.readOnly, expiresAt: result.expiresAt },
      };
    },
    // The client answers `requestToken()` (sent by the sweep below) with a
    // fresh token from its `token` function. A rejection closes the connection.
    async onTokenSync({ token, documentName, context }) {
      const result = await authenticateCollab(token, documentName, auth);
      const user = (context as Partial<CollabContext>).user;
      if (!user) return;
      if (result.readOnly && !user.readOnly) {
        throw new CollabAuthError("permission-changed", "The new token is read-only; reconnect to continue.");
      }
      user.expiresAt = result.expiresAt;
    },
    async onLoadDocument({ documentName, document }) {
      assertValidRoomName(documentName);
      if (!gc) document.gc = false;
      const update = await storage.load(documentName);
      if (update) {
        Y.applyUpdate(document, update);
      } else if (seed) {
        const content = await seed(documentName);
        // Store the seed before anyone syncs. Changes made here never trigger
        // onStoreDocument, so an untouched seeded room would otherwise unload
        // unsaved and be seeded again (with new Yjs ids) on the next load: a
        // client that kept its Y.Doc would then merge both copies.
        if (content && seedDocument(document, content)) await store(documentName, document);
      }
      return document;
    },
    async onStoreDocument({ documentName, document }) {
      await store(documentName, document);
    },
  });

  /**
   * A token is only checked when a connection opens, so without this a user
   * whose token expired (or was meant to) would stay connected indefinitely.
   * Once `exp` passes, that document's connection closes (TOKEN_EXPIRED_CLOSE_CODE)
   * and the client gets a `token-expired` auth failure; the socket and any other
   * documents on it stay open. Shortly before that, the client is asked for a
   * fresh token.
   */
  // Connection context → the `exp` a refresh was already requested for.
  const refreshRequestedFor = new WeakMap<object, number>();
  const toleranceMs = (auth.clockToleranceSec ?? DEFAULT_CLOCK_TOLERANCE_SEC) * 1000;
  function sweepExpiredTokens(now = Date.now()) {
    for (const document of hocuspocus.documents.values()) {
      for (const connection of document.getConnections()) {
        const context = connection.context as Partial<CollabContext>;
        const expiresAt = context.user?.expiresAt;
        if (expiresAt == null) continue;
        // Same tolerance as jwtVerify, so a reconnect with the old token isn't accepted and then closed again.
        if (expiresAt + toleranceMs <= now) {
          // One socket can carry several documents (a shared
          // HocuspocusProviderWebsocket), each with its own token: close only
          // this document's connection. The client is told why, as an auth
          // failure, and can re-authenticate on the same socket with a fresh token.
          connection.close({ code: TOKEN_EXPIRED_CLOSE_CODE, reason: "token-expired" } as Parameters<typeof connection.close>[0]);
          connection.webSocket.send(
            new OutgoingMessage(connection.messageAddress).writePermissionDenied("token-expired").toUint8Array(),
          );
        } else if (expiresAt - now <= tokenRefreshWindowMs && refreshRequestedFor.get(context) !== expiresAt) {
          // Once per token: a successful onTokenSync changes expiresAt.
          refreshRequestedFor.set(context, expiresAt);
          connection.requestToken();
        }
      }
    }
  }
  const sweep = setInterval(sweepExpiredTokens, tokenSweepMs);
  sweep.unref();

  /** True while any loaded document has a debounced or running store. */
  const storesBusy = () =>
    [...hocuspocus.documents.values()].some((document) => {
      const id = `onStoreDocument-${document.name}`;
      return hocuspocus.debouncer.isDebounced(id) || hocuspocus.debouncer.isCurrentlyExecuting(id);
    });

  /**
   * flushPendingStores() starts the debounced stores but doesn't return them,
   * and closing connections schedules more. Keep flushing and awaiting until
   * nothing is queued, running or in our own pending set.
   */
  async function drainStores() {
    for (;;) {
      hocuspocus.flushPendingStores();
      await nextTick();
      if (pendingStores.size) {
        await Promise.allSettled(pendingStores);
        continue;
      }
      if (!storesBusy()) return;
      await sleep(10);
    }
  }

  return {
    hocuspocus,

    attach(server) {
      const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

      server.on("upgrade", (request, socket, head) => {
        const { pathname } = new URL(request.url ?? "/", "http://localhost");
        if (pathname !== COLLABORATION_PATH) {
          socket.destroy();
          return;
        }
        if (!accepting) {
          socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
          return;
        }

        wss.handleUpgrade(request, socket, head, (websocket) => {
          const connection = hocuspocus.handleConnection(websocket, toWebRequest(request));
          websocket.on("message", (data) => connection.handleMessage(toUint8Array(data)));
          websocket.on("close", (code, reason) =>
            connection.handleClose({ code, reason: reason.toString() }),
          );
          websocket.on("error", (error) => console.error("Collaboration socket error:", error));
        });
      });
    },

    async close() {
      accepting = false;
      clearInterval(sweep);
      hocuspocus.closeConnections();
      await drainStores();
      await storage.close?.();
    },

    describe() {
      const access = auth.allowAnonymous
        ? auth.secret
          ? "tokens or anonymous"
          : "anonymous (dev)"
        : "tokens required";
      const collection = gc ? "" : ", gc off";
      return `Collaboration (Hocuspocus) on ${COLLABORATION_PATH}: ${access}, ${describeStorage(storage)}${collection}`;
    },
  };
}

/** The editor's demo document (`DEFAULT_EDITOR_CONTENT`). */
export const DEMO_SEED = loadDemoSeed();

/** COLLAB_SEED=demo seeds new rooms with the demo document; unset or `none` leaves them empty. */
export function seedFromEnv(env: NodeJS.ProcessEnv = process.env): CollabSeed | undefined {
  const value = (env.COLLAB_SEED || "none").toLowerCase();
  if (value === "none") return undefined;
  if (value === "demo") return () => DEMO_SEED;
  throw new Error(`Unknown COLLAB_SEED "${env.COLLAB_SEED}". Use demo or none.`);
}

/** The server's instance, configured from env (COLLAB_SECRET, COLLAB_ALLOW_ANONYMOUS, COLLAB_STORAGE, COLLAB_SEED, ...). */
export function createCollaborationFromEnv(env: NodeJS.ProcessEnv = process.env): Collaboration {
  const auth = collabAuthConfigFromEnv(env);
  const problem = collabAuthConfigProblem(auth);
  if (problem) console.warn(`Collaboration: ${problem}`);
  return createCollaboration({
    storage: createStorage(env),
    auth,
    seed: seedFromEnv(env),
    gc: env.COLLAB_GC === "off" ? false : true,
  });
}
