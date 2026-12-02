import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import express from "express";
import { signCollabToken } from "./collab/auth.js";
import {
  attachUnfurl,
  isPrivateAddress,
  parsePageMetadata,
  readUnfurl,
  type LookupAddresses,
} from "./unfurl.js";

const SECRET = "test-secret-that-is-at-least-32-chars!!";
const PUBLIC = async () => ["93.184.216.34"];

function page(html: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
}

describe("private addresses", () => {
  it("rejects loopback, link-local, and the metadata address", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.16.0.1", "169.254.169.254", "::1", "fe80::1", "fd00::1"]) {
      assert.equal(isPrivateAddress(address), true, address);
    }
    assert.equal(isPrivateAddress("93.184.216.34"), false);
    assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  });
});

describe("readUnfurl", () => {
  it("refuses a loopback address, ipv6 loopback, and the metadata address without fetching", async () => {
    const fetched: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      fetched.push(String(input));
      return page("<title>no</title>");
    };
    for (const url of ["http://127.0.0.1/secret", "http://[::1]/secret", "http://169.254.169.254/latest"]) {
      const result = await readUnfurl(url, { fetch: fetchImpl, lookup: PUBLIC });
      assert.equal(result.ok, false);
      assert.equal(result.ok ? "" : result.reason, "private");
    }
    assert.deepEqual(fetched, []);
  });

  it("refuses file: and a redirect onto a private address", async () => {
    const file = await readUnfurl("file:///etc/passwd", { lookup: PUBLIC });
    assert.equal(file.ok, false);
    assert.equal(file.ok ? "" : file.reason, "protocol");

    const fetched: string[] = [];
    const lookup: LookupAddresses = async (host) => (host === "rebind.example" ? ["127.0.0.1"] : ["93.184.216.34"]);
    const fetchImpl: typeof fetch = async (input) => {
      fetched.push(String(input));
      return page("", 302, { location: "http://rebind.example/secret" });
    };
    const rebound = await readUnfurl("https://evil.example/start", { lookup, fetch: fetchImpl });
    assert.equal(rebound.ok, false);
    assert.equal(rebound.ok ? "" : rebound.reason, "private");
    assert.deepEqual(fetched, ["https://evil.example/start"]);
  });

  it("reads Open Graph, then Twitter, then the title", async () => {
    const og = await readUnfurl("https://example.com/a", {
      lookup: PUBLIC,
      fetch: async () =>
        page(`<html><head>
          <meta property="og:title" content="OG Title">
          <meta property="og:description" content="OG Desc">
          <meta property="og:image" content="/cover.png">
          <meta property="og:site_name" content="Example">
          <link rel="icon" href="/icon.png">
          <title>Fallback</title>
        </head></html>`),
    });
    assert.equal(og.ok, true);
    if (og.ok) {
      assert.equal(og.title, "OG Title");
      assert.equal(og.description, "OG Desc");
      assert.equal(og.image, "https://example.com/cover.png");
      assert.equal(og.favicon, "https://example.com/icon.png");
      assert.equal(og.siteName, "Example");
    }

    const twitter = await readUnfurl("https://example.com/b", {
      lookup: PUBLIC,
      fetch: async () =>
        page(`<meta name="twitter:title" content="Tw"><meta name="twitter:description" content="Td"><title>Ignored</title>`),
    });
    assert.equal(twitter.ok && twitter.title, "Tw");
    assert.equal(twitter.ok && twitter.description, "Td");

    const titled = await readUnfurl("https://example.com/c", {
      lookup: PUBLIC,
      fetch: async () => page("<title>Just a title</title>"),
    });
    assert.equal(titled.ok && titled.title, "Just a title");
  });

  it("refuses a non-html body, a huge body, and a slow host", async () => {
    const typed = await readUnfurl("https://example.com/a", {
      lookup: PUBLIC,
      fetch: async () => new Response("hi", { headers: { "content-type": "text/plain" } }),
    });
    assert.equal(typed.ok ? "" : typed.reason, "type");

    const sized = await readUnfurl("https://example.com/b", {
      lookup: PUBLIC,
      maxBytes: 8,
      fetch: async () => page("<title>too long</title>"),
    });
    assert.equal(sized.ok ? "" : sized.reason, "size");

    const slow = await readUnfurl("https://example.com/c", {
      lookup: PUBLIC,
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
    });
    assert.equal(slow.ok ? "" : slow.reason, "timeout");
  });
});

describe("parsePageMetadata", () => {
  it("drops a javascript image", () => {
    const meta = parsePageMetadata(`<meta property="og:image" content="javascript:alert(1)"><title>T</title>`, "https://example.com/");
    assert.equal(meta.image, "");
    assert.equal(meta.title, "T");
  });
});

describe("GET /api/unfurl", () => {
  const servers: Server[] = [];

  after(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function start(allowAnonymous = false, fetchImpl?: typeof fetch) {
    let calls = 0;
    const app = express();
    attachUnfurl(app, {
      auth: { secret: SECRET, allowAnonymous },
      lookup: PUBLIC,
      fetch:
        fetchImpl ??
        (async () => {
          calls += 1;
          return page("<title>Cached</title>");
        }),
    });
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
      servers.push(listening);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, calls: () => calls };
  }

  it("requires a token and accepts read, write, and upload", async () => {
    const { base } = await start();
    const missing = await fetch(`${base}/api/unfurl?url=${encodeURIComponent("https://example.com")}`);
    assert.equal(missing.status, 401);

    for (const claims of [
      { room: "demo", permission: "read" as const },
      { room: "demo", permission: "write" as const },
      { permission: "upload" as const },
    ]) {
      const token = await signCollabToken(claims, SECRET);
      const res = await fetch(`${base}/api/unfurl?url=${encodeURIComponent("https://example.com/page")}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { title: string };
      assert.equal(body.title, "Cached");
      assert.equal(JSON.stringify(body).includes("93.184.216.34"), false);
    }
  });

  it("caches a success and does not cache a refusal", async () => {
    const { base, calls } = await start();
    const token = await signCollabToken({ permission: "upload" }, SECRET);
    const headers = { Authorization: `Bearer ${token}` };
    const url = `${base}/api/unfurl?url=${encodeURIComponent("https://example.com/once")}`;
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal(calls(), 1);

    const refused = await fetch(`${base}/api/unfurl?url=${encodeURIComponent("http://127.0.0.1/")}`, { headers });
    assert.equal(refused.status, 400);
    const body = (await refused.json()) as { reason: string; error: string };
    assert.equal(body.reason, "private");
    assert.equal(body.error.includes("127.0.0.1"), false);
  });
});
