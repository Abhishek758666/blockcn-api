import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import express from "express";
import { signCollabToken } from "./auth.js";
import { attachVersions } from "../versions.js";

const SECRET = "test-secret-that-is-at-least-32-chars!!";

const version = {
  id: "ver-1",
  createdAt: 1_700_000_000_000,
  authors: [{ id: "ada", name: "Ada" }],
  name: null,
  kind: "json" as const,
  data: JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
};

async function start() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "blockcn-versions-"));
  const app = express();
  attachVersions(app, { dir, auth: { secret: SECRET, allowAnonymous: false }, maxPerRoom: 100 });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/versions`;
  return {
    base,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("version history auth", () => {
  let app: Awaited<ReturnType<typeof start>>;
  const token = (permission: "read" | "write", room = "demo") => signCollabToken({ room, permission }, SECRET);
  const headers = async (permission: "read" | "write", room?: string) => ({
    Authorization: `Bearer ${await token(permission, room)}`,
    "Content-Type": "application/json",
  });

  before(async () => {
    app = await start();
  });
  after(() => app.close());

  it("rejects a missing token", async () => {
    const res = await fetch(`${app.base}/demo`);
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { reason: string }).reason, "missing-token");
  });

  it("lets a read token list and fetch, and refuses save, delete, and restore", async () => {
    const write = await headers("write");
    assert.equal((await fetch(`${app.base}/demo/ver-1`, { method: "PUT", headers: write, body: JSON.stringify(version) })).status, 204);
    const read = await headers("read");
    const list = await fetch(`${app.base}/demo`, { headers: read });
    assert.equal(list.status, 200);
    assert.equal(((await list.json()) as { id: string }[])[0]?.id, "ver-1");
    const got = await fetch(`${app.base}/demo/ver-1`, { headers: read });
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { kind: string }).kind, "json");
    assert.equal((await fetch(`${app.base}/demo/ver-1`, { method: "PUT", headers: read, body: JSON.stringify(version) })).status, 403);
    assert.equal((await fetch(`${app.base}/demo/ver-1/restore`, { method: "POST", headers: read })).status, 403);
    assert.equal((await fetch(`${app.base}/demo/ver-1`, { method: "DELETE", headers: read })).status, 403);
  });

  it("lets a write token restore and delete, and rejects another room", async () => {
    const write = await headers("write");
    const restored = await fetch(`${app.base}/demo/ver-1/restore`, { method: "POST", headers: write });
    assert.equal(restored.status, 200);
    assert.equal(((await restored.json()) as { id: string }).id, "ver-1");
    const other = await headers("write", "other");
    assert.equal((await fetch(`${app.base}/demo`, { headers: other })).status, 403);
    assert.equal((await fetch(`${app.base}/demo/ver-1`, { method: "DELETE", headers: write })).status, 204);
    assert.equal((await fetch(`${app.base}/demo/ver-1`, { headers: write })).status, 404);
  });

  it("rejects a bad version id", async () => {
    const write = await headers("write");
    const res = await fetch(`${app.base}/demo/${encodeURIComponent("../x")}`, { method: "PUT", headers: write, body: JSON.stringify(version) });
    assert.equal(res.status, 400);
  });
});
