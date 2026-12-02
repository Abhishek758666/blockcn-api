import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";
import { COLLABORATION_PATH, createCollaboration, type Collaboration } from "../collaboration.js";
import { signCollabToken } from "./auth.js";
import type { Storage } from "./storage.js";

const SECRET = "test-secret-that-is-at-least-32-chars!!";

/** In-memory storage whose writes take a while, to prove shutdown waits for them. */
class SlowMemoryStorage implements Storage {
  data = new Map<string, Uint8Array>();
  stores = 0;
  async load(name: string) {
    return this.data.get(name) ?? null;
  }
  async store(name: string, update: Uint8Array) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    this.data.set(name, update);
    this.stores += 1;
  }
}

function textOf(update: Uint8Array | null | undefined): string {
  const doc = new Y.Doc();
  if (update) Y.applyUpdate(doc, update);
  return doc.getText("t").toString();
}

interface Client {
  provider: HocuspocusProvider;
  doc: Y.Doc;
  result: Promise<{ scope?: string; failed?: string }>;
}

function until(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error("timed out"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("collaboration server", () => {
  let server: Server;
  let collaboration: Collaboration;
  let storage: SlowMemoryStorage;
  let url: string;
  const clients: Client[] = [];

  const connect = (room: string, token?: string): Client => {
    const doc = new Y.Doc();
    let settle!: (value: { scope?: string; failed?: string }) => void;
    const result = new Promise<{ scope?: string; failed?: string }>((resolve) => (settle = resolve));
    const provider = new HocuspocusProvider({
      url,
      name: room,
      document: doc,
      token: token ?? null,
      onAuthenticated: ({ scope }) => settle({ scope }),
      onAuthenticationFailed: ({ reason }) => settle({ failed: reason }),
    });
    const client = { provider, doc, result };
    clients.push(client);
    return client;
  };
  const token = (room: string, permission: "read" | "write") =>
    signCollabToken({ room, permission }, SECRET);

  before(async () => {
    storage = new SlowMemoryStorage();
    collaboration = createCollaboration({ storage, auth: { secret: SECRET, allowAnonymous: false } });
    server = createServer();
    collaboration.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    url = `ws://localhost:${(server.address() as AddressInfo).port}${COLLABORATION_PATH}`;
  });

  after(async () => {
    for (const client of clients) client.provider.destroy();
    server.close();
  });

  it("rejects connections without a valid token, for a bad room name, or for another room", async () => {
    assert.deepEqual(await connect("demo").result, { failed: "missing-token" });
    assert.deepEqual(await connect("demo", "garbage").result, { failed: "invalid-token" });
    assert.deepEqual(await connect("demo", await token("other", "write")).result, { failed: "room-mismatch" });
    assert.deepEqual(await connect("../etc", await token("../etc", "write")).result, { failed: "invalid-room" });
    assert.equal(storage.data.size, 0, "rejected connections never touch storage");
  });

  it("syncs writers, gives readers a read-only connection and drops their edits", async () => {
    const writer = connect("doc-1", await token("doc-1", "write"));
    const reader = connect("doc-1", await token("doc-1", "read"));
    assert.deepEqual(await writer.result, { scope: "read-write" });
    assert.deepEqual(await reader.result, { scope: "readonly" });

    writer.doc.getText("t").insert(0, "hello");
    await until(() => reader.doc.getText("t").toString() === "hello");

    reader.doc.getText("t").insert(0, "HACK ");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(writer.doc.getText("t").toString(), "hello", "the writer never sees the reader's edit");
    const server = collaboration.hocuspocus.documents.get("doc-1");
    assert.equal(server?.getText("t").toString(), "hello");
  });

  it("close() waits for debounced stores, then refuses new connections", async () => {
    const writer = connect("doc-2", await token("doc-2", "write"));
    await writer.result;
    writer.doc.getText("t").insert(0, "saved on shutdown");
    await until(() => collaboration.hocuspocus.documents.get("doc-2")?.getText("t").toString() === "saved on shutdown");

    // The 2s store debounce hasn't fired, so nothing for doc-2 is stored yet.
    assert.equal(storage.data.has("doc-2"), false);
    await collaboration.close();
    assert.equal(textOf(storage.data.get("doc-2")), "saved on shutdown");
    assert.equal(textOf(storage.data.get("doc-1")), "hello");

    const late = connect("doc-3", await token("doc-3", "write"));
    const outcome = await Promise.race([
      late.result,
      new Promise((resolve) => setTimeout(() => resolve("no connection"), 500)),
    ]);
    assert.equal(outcome, "no connection");
  });
});

describe("collaboration server: token expiry on open connections", () => {
  let server: Server;
  let collaboration: Collaboration;
  let url: string;
  const providers: HocuspocusProvider[] = [];

  before(async () => {
    collaboration = createCollaboration({
      storage: new SlowMemoryStorage(),
      auth: { secret: SECRET, allowAnonymous: false, clockToleranceSec: 0 },
      tokenSweepMs: 50,
      tokenRefreshWindowMs: 1500,
    });
    server = createServer();
    collaboration.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    url = `ws://localhost:${(server.address() as AddressInfo).port}${COLLABORATION_PATH}`;
  });

  after(async () => {
    for (const provider of providers) provider.destroy();
    await collaboration.close();
    server.close();
  });

  it("closes the document once its token expires (token-expired), and refuses the stale token again", async () => {
    // Long enough to authenticate under a loaded test run, short enough to expire during the test.
    const stale = await signCollabToken({ room: "exp-1", permission: "write" }, SECRET, { expiresIn: "3s" });
    const failures: string[] = [];
    let authenticated = false;
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url,
      name: "exp-1",
      document: doc,
      token: stale,
      onAuthenticated: () => (authenticated = true),
      onAuthenticationFailed: ({ reason }) => failures.push(reason),
    });
    providers.push(provider);
    await until(() => authenticated, 3000);
    await until(() => failures.includes("token-expired"), 6000);
    const serverDoc = collaboration.hocuspocus.documents.get("exp-1");
    assert.equal(serverDoc?.getConnectionsCount() ?? 0, 0);
    // Re-sending the expired token on the same socket is refused.
    await provider.sendToken();
    await until(() => failures.length === 2, 3000);
    assert.deepEqual(failures, ["token-expired", "token-expired"]);
  });

  it("asks the client's token function for a fresh token before expiry and keeps syncing", async () => {
    let calls = 0;
    const getToken = () => {
      calls += 1;
      // `exp` has 1 s granularity: 3 s leaves the refresh (1.5 s window) room to get a later `exp`.
      return signCollabToken({ room: "exp-2", permission: "write" }, SECRET, { expiresIn: "3s" });
    };
    const closes: number[] = [];
    let authenticated = false;
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url,
      name: "exp-2",
      document: doc,
      token: getToken,
      onAuthenticated: () => (authenticated = true),
      onClose: ({ event }) => closes.push(event.code),
    });
    providers.push(provider);
    await until(() => authenticated);
    // Past the first token's expiry.
    await new Promise((resolve) => setTimeout(resolve, 4200));
    assert.ok(calls >= 2, `token function called ${calls} times`);
    assert.deepEqual(closes, [], `never disconnected (calls ${calls})`);
    doc.getText("t").insert(0, "still live");
    await until(() => collaboration.hocuspocus.documents.get("exp-2")?.getText("t").toString() === "still live");
  });
});

describe("collaboration server: token expiry on a shared socket", () => {
  let server: Server;
  let collaboration: Collaboration;
  let url: string;
  const cleanup: (() => void)[] = [];

  before(async () => {
    collaboration = createCollaboration({
      storage: new SlowMemoryStorage(),
      auth: { secret: SECRET, allowAnonymous: false, clockToleranceSec: 0 },
      tokenSweepMs: 50,
      tokenRefreshWindowMs: 0,
    });
    server = createServer();
    collaboration.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    url = `ws://localhost:${(server.address() as AddressInfo).port}${COLLABORATION_PATH}`;
  });

  after(async () => {
    for (const fn of cleanup) fn();
    await collaboration.close();
    server.close();
  });

  it("closes only the expired document; other documents on the same socket keep syncing", async () => {
    let socketCloses = 0;
    const socket = new HocuspocusProviderWebsocket({ url, onClose: () => (socketCloses += 1) });
    cleanup.push(() => socket.destroy());
    const failures: string[] = [];
    let expiringToken = await signCollabToken({ room: "share-exp", permission: "write" }, SECRET, { expiresIn: "3s" });
    let expiringAuthed = 0;
    const expiringDoc = new Y.Doc();
    const expiring = new HocuspocusProvider({
      websocketProvider: socket,
      name: "share-exp",
      document: expiringDoc,
      token: () => expiringToken,
      onAuthenticated: () => (expiringAuthed += 1),
      onAuthenticationFailed: ({ reason }) => failures.push(reason),
    });
    let keptAuthed = false;
    const keptDoc = new Y.Doc();
    const kept = new HocuspocusProvider({
      websocketProvider: socket,
      name: "share-keep",
      document: keptDoc,
      token: await signCollabToken({ room: "share-keep", permission: "write" }, SECRET),
      onAuthenticated: () => (keptAuthed = true),
    });
    expiring.attach();
    kept.attach();
    cleanup.push(() => {
      expiring.destroy();
      kept.destroy();
    });
    await until(() => expiringAuthed === 1 && keptAuthed, 3000);
    await until(() => failures.includes("token-expired"), 6000);
    assert.equal(collaboration.hocuspocus.documents.get("share-exp")?.getConnectionsCount() ?? 0, 0);
    assert.equal(socketCloses, 0, "the shared socket stays open");

    keptDoc.getText("t").insert(0, "still syncing");
    await until(() => collaboration.hocuspocus.documents.get("share-keep")?.getText("t").toString() === "still syncing");

    // A fresh token re-authenticates the expired document on the same socket.
    expiringToken = await signCollabToken({ room: "share-exp", permission: "write" }, SECRET);
    await expiring.sendToken();
    await until(() => expiringAuthed === 2);
    expiringDoc.getText("t").insert(0, "back");
    await until(() => collaboration.hocuspocus.documents.get("share-exp")?.getText("t").toString() === "back");
    assert.equal(socketCloses, 0);
  });
});

describe("collaboration server: seeding new rooms", () => {
  let server: Server;
  let collaboration: Collaboration;
  let storage: SlowMemoryStorage;
  let url: string;
  const providers: HocuspocusProvider[] = [];
  let seeds = 0;

  before(async () => {
    storage = new SlowMemoryStorage();
    collaboration = createCollaboration({
      storage,
      auth: { allowAnonymous: true },
      seed: (name) => {
        seeds += 1;
        return name.startsWith("seeded")
          ? { type: "doc", content: [{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Welcome" }] }] }
          : null;
      },
    });
    server = createServer();
    collaboration.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    url = `ws://localhost:${(server.address() as AddressInfo).port}${COLLABORATION_PATH}`;
  });

  after(async () => {
    for (const provider of providers) provider.destroy();
    await collaboration.close();
    server.close();
  });

  const open = (room: string) => {
    const doc = new Y.Doc();
    let synced = false;
    const provider = new HocuspocusProvider({ url, name: room, document: doc, onSynced: () => (synced = true) });
    providers.push(provider);
    return { doc, isSynced: () => synced };
  };
  const headings = (doc: Y.Doc) =>
    doc.getXmlFragment("default").toArray().filter((node) => node instanceof Y.XmlElement && node.nodeName === "heading");

  it("seeds a new room exactly once when three clients open it at the same moment", async () => {
    const clients = [open("seeded-1"), open("seeded-1"), open("seeded-1")];
    await until(() => clients.every((client) => client.isSynced()));
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const client of clients) {
      assert.equal(headings(client.doc).length, 1);
      assert.equal(client.doc.getXmlFragment("default").toString(), "<heading level=\"1\">Welcome</heading>");
    }
    assert.equal(seeds, 1);
  });

  it("stores the seed right away: a client that kept its Y.Doc sees the content once after the room unloads", async () => {
    const doc = new Y.Doc();
    let synced = false;
    const first = new HocuspocusProvider({ url, name: "seeded-3", document: doc, onSynced: () => (synced = true) });
    await until(() => synced);
    assert.equal(headings(doc).length, 1);
    first.destroy();
    // Everyone left: the server unloads the room.
    await until(() => !collaboration.hocuspocus.documents.has("seeded-3"));
    await until(() => !collaboration.hocuspocus.documents.has("seeded-3") && storage.data.has("seeded-3"), 1000).catch(() => {});

    synced = false;
    const again = new HocuspocusProvider({ url, name: "seeded-3", document: doc, onSynced: () => (synced = true) });
    providers.push(again);
    await until(() => synced);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(headings(doc).length, 1, doc.getXmlFragment("default").toString());
    const server = collaboration.hocuspocus.documents.get("seeded-3")!;
    assert.equal(headings(server).length, 1);
  });

  it("never seeds a room that has stored state, even if it is empty of content", async () => {
    const existing = new Y.Doc();
    existing.getMap("other").set("x", 1);
    storage.data.set("seeded-2", Y.encodeStateAsUpdate(existing));
    const client = open("seeded-2");
    await until(client.isSynced);
    assert.equal(client.doc.getXmlFragment("default").length, 0);
  });

  it("leaves a room empty when the seed returns null", async () => {
    const client = open("plain");
    await until(client.isSynced);
    assert.equal(client.doc.getXmlFragment("default").length, 0);
  });
});
