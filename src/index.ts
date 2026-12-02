import "dotenv/config";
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

const server = app.listen(PORT, HOST, () => {
  const address = server.address();
  const bound = typeof address === "object" && address ? `${address.address}:${address.port}` : HOST;
  console.log(`${describeAI(aiProvider)} on http://${bound}`);
  console.log(`${collaboration.describe()} (ws://${bound})`);
  console.log(describeUploads());
  console.log(describeUnfurl());
  console.log(versions.describe());
});
collaboration.attach(server);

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

  server.close();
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
