import "dotenv/config";
import { parseArgs } from "node:util";
import { signCollabToken } from "./collab/auth.js";
import { isValidRoomName } from "./collab/rooms.js";

/**
 * Mints a collaboration token for local testing:
 *   pnpm collab:token --room demo --permission read --expires 2h --sub alice
 *   pnpm collab:token --upload            (an upload-only token for POST /api/upload)
 * In production your app's backend signs tokens for signed-in users.
 */
const { values } = parseArgs({
  options: {
    room: { type: "string" },
    permission: { type: "string", default: "write" },
    expires: { type: "string", default: "1h" },
    sub: { type: "string" },
    name: { type: "string" },
    upload: { type: "boolean", default: false },
  },
});

const secret = process.env.COLLAB_SECRET;
if (!secret) {
  console.error("Set COLLAB_SECRET in server/.env first.");
  process.exit(1);
}
const signOptions = {
  expiresIn: values.expires,
  issuer: process.env.COLLAB_JWT_ISSUER || undefined,
  audience: process.env.COLLAB_JWT_AUDIENCE || undefined,
};

if (values.upload) {
  console.log(await signCollabToken({ permission: "upload", sub: values.sub, name: values.name }, secret, signOptions));
  process.exit(0);
}
if (!isValidRoomName(values.room)) {
  console.error("Pass a valid --room (letters, digits, _ - . :), or --upload for an upload token.");
  process.exit(1);
}
if (values.permission !== "read" && values.permission !== "write") {
  console.error('--permission must be "read" or "write".');
  process.exit(1);
}

console.log(
  await signCollabToken(
    { room: values.room, permission: values.permission, sub: values.sub, name: values.name },
    secret,
    signOptions,
  ),
);
