import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import {
  CollabAuthError,
  authenticateCollab,
  collabAuthConfigFromEnv,
  type CollabAuthConfig,
} from "./collab/auth.js";
import { assertValidRoomName, isValidRoomName } from "./collab/rooms.js";
import { roomFileName, tempFileName } from "./collab/storage.js";

export const VERSIONS_PATH = "/api/versions";

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_PER_ROOM = 100;

interface VersionAuthor {
  id: string;
  name: string;
}

interface VersionRecord {
  id: string;
  createdAt: number;
  authors: VersionAuthor[];
  name: string | null;
  kind: "json" | "yjs";
  data: string;
}

export interface VersionsAttachment {
  dir: string;
  describe(): string;
}

function meta(version: VersionRecord) {
  return {
    id: version.id,
    createdAt: version.createdAt,
    authors: version.authors,
    name: version.name,
    kind: version.kind,
  };
}

function parseVersion(body: unknown, id: string): VersionRecord | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Partial<VersionRecord>;
  if (record.id !== id || !ID_RE.test(id)) return null;
  if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) return null;
  if (record.kind !== "json" && record.kind !== "yjs") return null;
  if (typeof record.data !== "string") return null;
  if (!Array.isArray(record.authors)) return null;
  const authors = record.authors
    .filter((author): author is VersionAuthor => Boolean(author) && typeof author.id === "string" && typeof author.name === "string")
    .slice(0, 20)
    .map((author) => ({ id: author.id.slice(0, 200), name: author.name.slice(0, 200) }));
  const name = typeof record.name === "string" ? record.name.slice(0, 200) : null;
  return { id, createdAt: record.createdAt, authors, name, kind: record.kind, data: record.data };
}

/**
 * File-backed version history next to collaboration storage.
 * A read token can list and fetch. A write token can save, delete, and restore.
 */
export function attachVersions(
  app: Express,
  options: { dir?: string; auth?: CollabAuthConfig; maxPerRoom?: number } = {},
): VersionsAttachment {
  const auth = options.auth ?? collabAuthConfigFromEnv();
  const dir = path.resolve(options.dir ?? process.env.VERSIONS_DATA_DIR ?? path.join(process.env.COLLAB_DATA_DIR || "data", "versions"));
  const maxPerRoom = options.maxPerRoom ?? (Number(process.env.VERSIONS_MAX) || DEFAULT_MAX_PER_ROOM);
  const router = express.Router({ mergeParams: true });
  router.use(express.json({ limit: MAX_BYTES }));

  function roomDir(room: string): string {
    assertValidRoomName(room);
    const target = path.resolve(dir, roomFileName(room).replace(/\.bin$/, ""));
    if (target !== dir && !target.startsWith(dir + path.sep)) throw new Error("Invalid room path.");
    return target;
  }

  function fileFor(room: string, id: string): string {
    if (!ID_RE.test(id)) throw new Error("Invalid version id.");
    const target = path.resolve(roomDir(room), `${id}.json`);
    const folder = roomDir(room);
    if (!target.startsWith(folder + path.sep)) throw new Error("Invalid version path.");
    return target;
  }

  async function readVersion(file: string): Promise<VersionRecord | null> {
    try {
      return JSON.parse(await readFile(file, "utf8")) as VersionRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function listRoom(room: string): Promise<VersionRecord[]> {
    let names: string[];
    try {
      names = await readdir(roomDir(room));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const versions: VersionRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const version = await readVersion(path.join(roomDir(room), name));
      if (version) versions.push(version);
    }
    return versions.sort((a, b) => b.createdAt - a.createdAt);
  }

  async function trim(room: string) {
    if (maxPerRoom < 1) return;
    const versions = await listRoom(room);
    let extra = versions.length - maxPerRoom;
    const oldest = [...versions].sort((a, b) => a.createdAt - b.createdAt);
    for (const version of [...oldest.filter((item) => !item.name), ...oldest.filter((item) => item.name)]) {
      if (extra <= 0) break;
      await rm(fileFor(room, version.id), { force: true });
      extra -= 1;
    }
  }

  async function authorize(req: Request, res: Response, write: boolean): Promise<boolean> {
    const room = String(req.params.room ?? "");
    if (!isValidRoomName(room)) {
      res.status(400).json({ error: "Invalid room." });
      return false;
    }
    const header = req.get("authorization") ?? "";
    const token = /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : undefined;
    try {
      const result = await authenticateCollab(token, room, auth);
      if (write && result.readOnly) {
        res.status(403).json({ error: "A write token is required to change versions.", reason: "read-only" });
        return false;
      }
      return true;
    } catch (error) {
      if (error instanceof CollabAuthError) {
        const status = error.reason === "missing-token" || error.reason === "invalid-token" || error.reason === "token-expired" ? 401 : 403;
        res.status(status).json({ error: error.message, reason: error.reason });
        return false;
      }
      throw error;
    }
  }

  router.get("/:room", async (req, res) => {
    if (!(await authorize(req, res, false))) return;
    const versions = await listRoom(String(req.params.room));
    res.json(versions.map(meta));
  });

  router.get("/:room/:id", async (req, res) => {
    if (!(await authorize(req, res, false))) return;
    const id = String(req.params.id);
    if (!ID_RE.test(id)) {
      res.status(400).json({ error: "Invalid version id." });
      return;
    }
    const version = await readVersion(fileFor(String(req.params.room), id));
    if (!version) {
      res.status(404).json({ error: "Version not found." });
      return;
    }
    res.json(version);
  });

  router.put("/:room/:id", async (req, res) => {
    if (!(await authorize(req, res, true))) return;
    const room = String(req.params.room);
    const version = parseVersion(req.body, String(req.params.id));
    if (!version) {
      res.status(400).json({ error: "Invalid version." });
      return;
    }
    const folder = roomDir(room);
    await mkdir(folder, { recursive: true });
    const file = fileFor(room, version.id);
    const temp = path.join(folder, tempFileName(path.basename(file)));
    await writeFile(temp, JSON.stringify(version));
    await rename(temp, file);
    await trim(room);
    res.status(204).end();
  });

  router.delete("/:room/:id", async (req, res) => {
    if (!(await authorize(req, res, true))) return;
    const id = String(req.params.id);
    if (!ID_RE.test(id)) {
      res.status(400).json({ error: "Invalid version id." });
      return;
    }
    await rm(fileFor(String(req.params.room), id), { force: true });
    res.status(204).end();
  });

  router.post("/:room/:id/restore", async (req, res) => {
    if (!(await authorize(req, res, true))) return;
    const id = String(req.params.id);
    if (!ID_RE.test(id)) {
      res.status(400).json({ error: "Invalid version id." });
      return;
    }
    const version = await readVersion(fileFor(String(req.params.room), id));
    if (!version) {
      res.status(404).json({ error: "Version not found." });
      return;
    }
    res.json(version);
  });

  app.use(VERSIONS_PATH, router);
  return {
    dir,
    describe: () => `Versions on ${VERSIONS_PATH} (files in ${dir}, ${maxPerRoom} per room)`,
  };
}
