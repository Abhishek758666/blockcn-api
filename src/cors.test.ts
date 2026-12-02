import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { corsOptions } from "./cors.js";
import { STREAM_PROTOCOL_HEADER } from "./ai/route.js";

describe("corsOptions", () => {
  // Without this a cross-origin client can't read the header, so it never parses the error trailer.
  it("exposes the stream protocol header, with an allowlist and with *", () => {
    for (const env of [{}, { CORS_ORIGINS: "https://app.test" }, { CORS_ORIGINS: "*" }]) {
      assert.deepEqual(corsOptions(env).exposedHeaders, [STREAM_PROTOCOL_HEADER], JSON.stringify(env));
    }
  });
});
