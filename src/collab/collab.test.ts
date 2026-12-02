import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { CollabAuthError, authenticateCollab, collabAuthConfigProblem, signCollabToken } from "./auth.js";
import { isValidRoomName } from "./rooms.js";
import { FileStorage, SqliteStorage, createStorage, roomFileName, tempFileName, type Storage } from "./storage.js";

const SECRET = "test-secret-that-is-at-least-32-chars!!";
const auth = { secret: SECRET, allowAnonymous: false };

describe("room names", () => {
  it("accepts ids and namespaced names", () => {
    for (const name of ["demo", "Doc-1", "team:doc_2", "a.b", "x".repeat(128)]) {
      assert.ok(isValidRoomName(name), name);
    }
  });
  it("rejects paths, traversal, spaces, empty and long names", () => {
    for (const name of ["", "../etc/passwd", "a/b", "a\\b", "..", "a..b", ".hidden", "-x", "has space", "é", "x".repeat(129), "a\0b"]) {
      assert.equal(isValidRoomName(name), false, JSON.stringify(name));
    }
    assert.equal(isValidRoomName(42), false);
  });
});

describe("authenticateCollab", () => {
  const reason = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof CollabAuthError);
      return error.reason;
    }
    assert.fail("expected a rejection");
  };

  it("grants write or read-only access from the permission claim", async () => {
    const write = await signCollabToken({ room: "demo", permission: "write", sub: "u1", name: "Ada" }, SECRET);
    const granted = await authenticateCollab(write, "demo", auth);
    assert.deepEqual({ ...granted, expiresAt: undefined }, { readOnly: false, userId: "u1", name: "Ada", expiresAt: undefined });
    assert.ok(granted.expiresAt && Math.abs(granted.expiresAt - (Date.now() + 3600_000)) < 10_000);
    const read = await signCollabToken({ room: "demo", permission: "read" }, SECRET);
    assert.equal((await authenticateCollab(read, "demo", auth)).readOnly, true);
  });

  it("rejects missing, forged, expired, wrong-room and permission-less tokens", async () => {
    assert.equal(await reason(authenticateCollab("", "demo", auth)), "missing-token");
    const forged = await signCollabToken({ room: "demo", permission: "write" }, "another-secret-that-is-32-chars-long!!");
    assert.equal(await reason(authenticateCollab(forged, "demo", auth)), "invalid-token");
    const expired = await signCollabToken({ room: "demo", permission: "write" }, SECRET, { expiresIn: Math.floor(Date.now() / 1000) - 60 });
    assert.equal(await reason(authenticateCollab(expired, "demo", auth)), "token-expired");
    const other = await signCollabToken({ room: "other", permission: "write" }, SECRET);
    assert.equal(await reason(authenticateCollab(other, "demo", auth)), "room-mismatch");
    const bad = await signCollabToken({ room: "demo", permission: "admin" as "write" }, SECRET);
    assert.equal(await reason(authenticateCollab(bad, "demo", auth)), "invalid-token");
    assert.equal(await reason(authenticateCollab("not.a.jwt", "demo", auth)), "invalid-token");
  });

  it("rejects tokens without exp and alg=none", async () => {
    const { SignJWT, UnsecuredJWT } = await import("jose");
    const noExp = await new SignJWT({ room: "demo", permission: "write" })
      .setProtectedHeader({ alg: "HS256" })
      .sign(new TextEncoder().encode(SECRET));
    assert.equal(await reason(authenticateCollab(noExp, "demo", auth)), "invalid-token");
    const unsigned = new UnsecuredJWT({ room: "demo", permission: "write" }).setExpirationTime("1h").encode();
    assert.equal(await reason(authenticateCollab(unsigned, "demo", auth)), "invalid-token");
  });

  it("checks issuer and audience when configured", async () => {
    const config = { ...auth, issuer: "app", audience: "collab" };
    const good = await signCollabToken({ room: "demo", permission: "write" }, SECRET, { issuer: "app", audience: "collab" });
    assert.equal((await authenticateCollab(good, "demo", config)).readOnly, false);
    const wrong = await signCollabToken({ room: "demo", permission: "write" }, SECRET, { issuer: "evil", audience: "collab" });
    assert.equal(await reason(authenticateCollab(wrong, "demo", config)), "invalid-token");
  });

  it("allows anonymous write access only when enabled, and still honours tokens then", async () => {
    const dev = { allowAnonymous: true };
    assert.deepEqual(await authenticateCollab(undefined, "demo", dev), {
      readOnly: false,
      userId: null,
      name: null,
      expiresAt: null,
    });
    const read = await signCollabToken({ room: "demo", permission: "read" }, SECRET);
    assert.equal(await reason(authenticateCollab(read, "demo", dev)), "server-misconfigured");
    assert.equal((await authenticateCollab(read, "demo", { ...dev, secret: SECRET })).readOnly, true);
  });

  it("reports unusable config", () => {
    assert.match(collabAuthConfigProblem({ allowAnonymous: false }) ?? "", /COLLAB_SECRET is not set/);
    assert.match(collabAuthConfigProblem({ allowAnonymous: false, secret: "short" }) ?? "", /at least 32/);
    assert.equal(collabAuthConfigProblem(auth), null);
    assert.equal(collabAuthConfigProblem({ allowAnonymous: true }), null);
  });
});

describe("storage", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "blockcn-collab-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const [label, make] of [
    ["file", () => new FileStorage(path.join(dir, "files"))],
    ["sqlite", () => new SqliteStorage(path.join(dir, "db", "collab.sqlite"))],
  ] as const) {
    it(`${label}: round-trips updates, returns null for new rooms, rejects bad names`, async () => {
      const storage: Storage = make();
      assert.equal(await storage.load("new-room"), null);
      await storage.store("team:doc", new Uint8Array([1, 2, 3]));
      await storage.store("team:doc", new Uint8Array([4, 5]));
      assert.deepEqual(await storage.load("team:doc"), new Uint8Array([4, 5]));
      await assert.rejects(storage.store("../escape", new Uint8Array([1])), /Invalid room name/);
      await assert.rejects(storage.load("a/b"), /Invalid room name/);
      await storage.close?.();
    });
  }

  it("file storage uses case-safe hex file names and leaves no temp files", async () => {
    const files = path.join(dir, "hex");
    const storage = new FileStorage(files);
    await storage.store("Team", new Uint8Array([1]));
    await storage.store("team", new Uint8Array([2]));
    await storage.store("team:doc", new Uint8Array([3]));
    const names = (await readdir(files)).sort();
    assert.equal(names.length, 3);
    for (const name of names) assert.match(name, /^room-[0-9a-f]+\.bin$/);
    // Distinct even on a case-insensitive filesystem (macOS, Windows).
    assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 3);
    assert.deepEqual(await storage.load("Team"), new Uint8Array([1]));
    assert.deepEqual(await storage.load("team"), new Uint8Array([2]));
  });

  it("file storage loads a legacy <room>.bin only when its case matches exactly", async () => {
    const files = path.join(dir, "legacy");
    await mkdir(files, { recursive: true });
    await writeFile(path.join(files, "Team.bin"), new Uint8Array([7]));
    await writeFile(path.join(files, "team%3Adoc.bin"), new Uint8Array([6]));
    const storage = new FileStorage(files);
    assert.deepEqual(await storage.load("Team"), new Uint8Array([7]));
    assert.deepEqual(await storage.load("team:doc"), new Uint8Array([6]));
    // On a case-insensitive filesystem "team.bin" would open Team.bin; it must not.
    assert.equal(await storage.load("team"), null);
    // The next store moves the room to its new name; the new file wins from then on.
    await storage.store("Team", new Uint8Array([9]));
    assert.deepEqual(await storage.load("Team"), new Uint8Array([9]));
    assert.ok((await readdir(files)).includes(`room-${Buffer.from("Team").toString("hex")}.bin`));
  });

  it("file names (and their temp files) stay within 255 bytes for every room name", async () => {
    const files = path.join(dir, "long");
    const storage = new FileStorage(files);
    const ascii = "a".repeat(128);
    const other = "a".repeat(127) + "b";
    await storage.store(ascii, new Uint8Array([1]));
    await storage.store(other, new Uint8Array([2]));
    assert.deepEqual(await storage.load(ascii), new Uint8Array([1]));
    assert.deepEqual(await storage.load(other), new Uint8Array([2]));
    const names = await readdir(files);
    assert.equal(names.length, 2);
    for (const name of names) assert.ok(Buffer.byteLength(name) <= 255, name);
    // CJK names aren't valid rooms, but the file name function must still never exceed the limit.
    const cjk = "文".repeat(128);
    assert.equal(isValidRoomName(cjk), false);
    await assert.rejects(storage.store(cjk, new Uint8Array([1])), /Invalid room name/);
    for (const name of [ascii, cjk, "x".repeat(102), "x".repeat(103), "a"]) {
      assert.ok(Buffer.byteLength(roomFileName(name)) <= 255, `${name.length}: ${roomFileName(name)}`);
      assert.ok(Buffer.byteLength(tempFileName(roomFileName(name))) <= 255, `${name.length}: temp`);
    }
    // Short names keep their hex file name (no migration); long ones are hashed and never collide with it.
    assert.equal(roomFileName("Team"), `room-${Buffer.from("Team").toString("hex")}.bin`);
    assert.notEqual(roomFileName(ascii), roomFileName(other));
    assert.match(roomFileName(ascii), /^room-h-[0-9a-f]{64}\.bin$/);
  });

  it("file storage still loads a legacy <room>.bin for a 128-character name", async () => {
    const files = path.join(dir, "legacy-long");
    await mkdir(files, { recursive: true });
    const name = "L".repeat(128);
    await writeFile(path.join(files, `${name}.bin`), new Uint8Array([5]));
    const storage = new FileStorage(files);
    assert.deepEqual(await storage.load(name), new Uint8Array([5]));
    await storage.store(name, new Uint8Array([6]));
    assert.deepEqual(await storage.load(name), new Uint8Array([6]));
  });

  it("sqlite storage persists across instances", async () => {
    const file = path.join(dir, "persist.sqlite");
    const first = new SqliteStorage(file);
    await first.store("demo", new Uint8Array([1, 1]));
    first.close();
    const second = new SqliteStorage(file);
    assert.deepEqual(await second.load("demo"), new Uint8Array([1, 1]));
    second.close();
  });

  it("createStorage picks the backend from env", () => {
    assert.ok(createStorage({ COLLAB_DATA_DIR: dir }) instanceof FileStorage);
    const sqlite = createStorage({ COLLAB_STORAGE: "sqlite", COLLAB_SQLITE_PATH: path.join(dir, "env.sqlite") });
    assert.ok(sqlite instanceof SqliteStorage);
    sqlite.close?.();
    assert.throws(() => createStorage({ COLLAB_STORAGE: "redis" }), /Unknown COLLAB_STORAGE/);
  });
});
