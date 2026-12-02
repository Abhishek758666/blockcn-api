import "dotenv/config";
import type { Server } from "node:http";
import express from "express";
import cors from "cors";
import { createCollaborationFromEnv } from "./collaboration.js";
import { attachAI, describeAI } from "./ai/route.js";
import { corsOptions } from "./cors.js";
import { parseTrustProxy } from "./trustProxy.js";
import { attachUnfurl, describeUnfurl } from "./unfurl.js";
import { attachUploads, describeUploads } from "./uploads.js";
import { attachVersions } from "./versions.js";

const PORT = Number(process.env.PORT) || 8001;
// Northflank's proxy connects to the container IP. An omitted host can bind
// IPv6-only, which that proxy cannot reach.
const HOST = "0.0.0.0";
// The public port is named in the URL, not numbered. In production, also open
// the ports Northflank services commonly use so a mismatch still accepts traffic.
const PRODUCTION_PORTS = [80, 3000, 8000, 8001, 8080];

function listenPorts(): number[] {
  const ports = new Set<number>();
  const add = (port: number) => {
    if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
  };
  add(PORT);
  if (process.env.NODE_ENV === "production") {
    for (const port of PRODUCTION_PORTS) add(port);
  }
  return [...ports];
}

const app = express();
// Behind a proxy, set TRUST_PROXY (e.g. 1) so rate limits see the client's IP.
try {
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  if (trustProxy !== undefined) app.set("trust proxy", trustProxy);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
app.use(cors(corsOptions()));
const aiProvider = attachAI(app);
attachUploads(app);
attachUnfurl(app);

const collaboration = createCollaborationFromEnv();
const versions = attachVersions(app);

console.log(describeAI(aiProvider));
console.log(collaboration.describe());
console.log(describeUploads());
console.log(describeUnfurl());
console.log(versions.describe());

const servers: Server[] = [];
const ports = listenPorts();
let remaining = ports.length;

function settled() {
  remaining -= 1;
  if (remaining > 0) return;
  if (servers.length === 0) {
    console.error("No port could be opened.");
    process.exit(1);
  }
}

for (const port of ports) {
  const server = app.listen(port, HOST);
  server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(`Not listening on ${HOST}:${port}: ${error.code ?? error.message}`);
    settled();
  });
  server.on("listening", () => {
    servers.push(server);
    collaboration.attach(server);
    console.log(`Listening on http://${HOST}:${port}`);
    settled();
  });
}

/** How long shutdown may take to write pending documents before giving up. */
const SHUTDOWN_TIMEOUT_MS = Number(process.env.COLLAB_SHUTDOWN_TIMEOUT_MS) || 10_000;
let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: saving open documents…`);
  const timeout = setTimeout(() => {
    console.error(`Shutdown took longer than ${SHUTDOWN_TIMEOUT_MS} ms; exiting with unsaved changes.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timeout.unref();

  for (const server of servers) server.close();
  try {
    await collaboration.close();
    process.exit(0);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exit(1);
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void shutdown(signal));
}
