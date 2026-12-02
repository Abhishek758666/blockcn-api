import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { COLLABORATION_PATH, createCollaboration } from "../collaboration.js";
import type { Storage } from "./storage.js";

class MemoryStorage implements Storage {
  data = new Map<string, Uint8Array>();
  async load(name: string) {
    return this.data.get(name) ?? null;
  }
  async store(name: string, update: Uint8Array) {
    this.data.set(name, update);
  }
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

describe("collaboration server: garbage collection", () => {
  const providers: HocuspocusProvider[] = [];
  let server: Server | null = null;

  after(async () => {
    for (const provider of providers) provider.destroy();
    if (server) await new Promise((resolve) => server?.close(resolve));
  });

  it("keeps deleted text when gc is off, so a snapshot restores after the room is stored", async () => {
    const storage = new MemoryStorage();
    const collaboration = createCollaboration({ storage, auth: { secret: undefined, allowAnonymous: true }, gc: false });
    server = createServer();
    collaboration.attach(server);
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${COLLABORATION_PATH}`;

    const doc = new Y.Doc({ gc: false });
    const provider = new HocuspocusProvider({ url, name: "room-1", document: doc });
    providers.push(provider);
    await until(() => provider.synced);
    doc.getText("t").insert(0, "hello");
    const snapshot = Y.snapshot(doc);
    doc.getText("t").delete(0, 5);
    doc.getText("t").insert(0, "hi");
    await until(() => collaboration.hocuspocus.documents.get("room-1")?.getText("t").toString() === "hi");
    await collaboration.close();

    const loaded = new Y.Doc({ gc: false });
    const update = storage.data.get("room-1");
    assert.ok(update);
    Y.applyUpdate(loaded, update);
    assert.equal(loaded.gc, false);
    const restored = Y.createDocFromSnapshot(loaded, snapshot);
    assert.equal(restored.getText("t").toString(), "hello");
  });
});
