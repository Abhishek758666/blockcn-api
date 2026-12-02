import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import express from "express";
import { signCollabToken } from "./collab/auth.js";
import { attachUploads, uploadsConfigFromEnv, type UploadsConfig } from "./uploads.js";

const SECRET = "test-secret-that-is-at-least-32-chars!!";

async function start(overrides: Partial<UploadsConfig>, env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "blockcn-uploads-"));
  const config: UploadsConfig = {
    ...uploadsConfigFromEnv({ ENABLE_UPLOADS: "true", COLLAB_SECRET: SECRET, ...env }),
    dir,
    ...overrides,
  };
  const app = express();
  attachUploads(app, config);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    dir,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function post(base: string, headers: Record<string, string> = {}, bytes = 4, type = "image/png") {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type }), "a.png");
  return fetch(`${base}/api/upload`, { method: "POST", body: form, headers });
}

describe("uploads: authorization", () => {
  let app: Awaited<ReturnType<typeof start>>;
  before(async () => {
    app = await start({ allowAnonymous: false });
  });
  after(() => app.close());

  it("rejects a request with no token (e.g. a cross-site form post)", async () => {
    const res = await post(app.base, { Origin: "http://localhost:5173" });
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { reason: string }).reason, "missing-token");
    assert.deepEqual(readdirSync(app.dir), []);
  });

  it("rejects a forged or expired token", async () => {
    const forged = await signCollabToken({ permission: "upload" }, "another-secret-that-is-32-chars-long!!");
    assert.equal((await post(app.base, { Authorization: `Bearer ${forged}` })).status, 401);
    const expired = await signCollabToken({ permission: "upload" }, SECRET, { expiresIn: -60 });
    assert.equal((await post(app.base, { Authorization: `Bearer ${expired}` })).status, 401);
    assert.equal((await post(app.base, { Authorization: "Basic abc" })).status, 401);
  });

  it("rejects a read-only room token with 403", async () => {
    const read = await signCollabToken({ room: "demo", permission: "read" }, SECRET);
    const res = await post(app.base, { Authorization: `Bearer ${read}` });
    assert.equal(res.status, 403);
  });

  it("accepts upload and room write tokens", async () => {
    for (const claims of [{ permission: "upload" as const }, { room: "demo", permission: "write" as const }]) {
      const token = await signCollabToken(claims, SECRET);
      const res = await post(app.base, { Authorization: `Bearer ${token}` });
      assert.equal(res.status, 201);
      const body = (await res.json()) as { url: string };
      assert.match(body.url, /\/uploads\/[0-9a-f-]+\.png$/);
    }
  });
});

describe("uploads: anonymous (dev) mode", () => {
  let app: Awaited<ReturnType<typeof start>>;
  before(async () => {
    app = await start({}, { UPLOADS_ALLOW_ANONYMOUS: "true", CORS_ORIGINS: "https://app.example.com" });
  });
  after(() => app.close());

  it("accepts an allowlisted Origin", async () => {
    assert.equal((await post(app.base, { Origin: "https://app.example.com" })).status, 201);
  });

  it("rejects other origins and requests without an Origin", async () => {
    assert.equal((await post(app.base, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await post(app.base)).status, 403);
  });

  it("is off unless UPLOADS_ALLOW_ANONYMOUS=true", () => {
    assert.equal(uploadsConfigFromEnv({}).allowAnonymous, false);
  });
});

describe("uploads: quota", () => {
  it("refuses an upload that would go over UPLOADS_MAX_TOTAL_MB and deletes it", async () => {
    const app = await start({ maxTotalBytes: 10 });
    try {
      const auth = { Authorization: `Bearer ${await signCollabToken({ permission: "upload" }, SECRET)}` };
      assert.equal((await post(app.base, auth, 6)).status, 201);
      const over = await post(app.base, auth, 6);
      assert.equal(over.status, 507);
      assert.equal(readdirSync(app.dir).length, 1);
      assert.equal((await post(app.base, auth, 4)).status, 201);
      assert.equal((await post(app.base, auth, 1)).status, 507);
    } finally {
      await app.close();
    }
  });

  it("reads UPLOADS_MAX_TOTAL_MB", () => {
    assert.equal(uploadsConfigFromEnv({ UPLOADS_MAX_TOTAL_MB: "5" }).maxTotalBytes, 5 * 1024 * 1024);
  });
});

describe("uploads: content sniffing", () => {
  it("rejects an image/png whose body is SVG and leaves nothing on disk", async () => {
    const app = await start({ allowAnonymous: false });
    try {
      const token = await signCollabToken({ permission: "upload" }, SECRET);
      const form = new FormData();
      form.append("file", new Blob(["<svg onload=\"alert(1)\"></svg>"], { type: "image/png" }), "a.png");
      const res = await fetch(`${app.base}/api/upload`, {
        method: "POST",
        body: form,
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 415);
      assert.deepEqual(readdirSync(app.dir), []);
    } finally {
      await app.close();
    }
  });
});

describe("uploads: serving", () => {
  it("serves PDFs inline without the CSP sandbox (Chrome won't render a sandboxed PDF), everything else sandboxed", async () => {
    const app = await start({ allowAnonymous: false });
    try {
      const auth = { Authorization: `Bearer ${await signCollabToken({ permission: "upload" }, SECRET)}` };
      const upload = async (type: string, name: string) => {
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(4)], { type }), name);
        const res = await fetch(`${app.base}/api/upload`, { method: "POST", body: form, headers: auth });
        assert.equal(res.status, 201);
        return ((await res.json()) as { url: string }).url;
      };

      const pdf = await fetch(await upload("application/pdf", "r.pdf"));
      assert.equal(pdf.headers.get("content-type"), "application/pdf");
      assert.equal(pdf.headers.get("x-content-type-options"), "nosniff");
      assert.equal(pdf.headers.get("content-disposition"), "inline");
      assert.doesNotMatch(pdf.headers.get("content-security-policy") ?? "", /sandbox/);

      const png = await fetch(await upload("image/png", "a.png"));
      assert.equal(png.headers.get("x-content-type-options"), "nosniff");
      assert.match(png.headers.get("content-security-policy") ?? "", /sandbox/);
    } finally {
      await app.close();
    }
  });
});
