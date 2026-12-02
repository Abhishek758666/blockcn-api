import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import express from "express";
import { ProviderError, type AIProvider } from "./providers.js";
import { STREAM_ERROR_TRAILER, STREAM_PROTOCOL_HEADER, attachAI } from "./route.js";

/** A provider that yields `chunks`, then throws `failure` if given. */
function fakeProvider(chunks: string[], failure?: Error): AIProvider {
  return {
    name: "anthropic",
    model: "fake",
    missingConfig: () => null,
    async *stream() {
      for (const chunk of chunks) yield chunk;
      if (failure) throw failure;
    },
  };
}

async function serve(provider: AIProvider) {
  const app = express();
  attachAI(app, provider);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai` };
}

const ask = (url: string, accept = "text/plain") =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: accept },
    body: JSON.stringify({ action: "continue", context: { before: "Once upon a time" } }),
  });

describe("Ask AI stream outcomes", () => {
  const servers: Server[] = [];
  const start = async (provider: AIProvider) => {
    const { server, url } = await serve(provider);
    servers.push(server);
    return url;
  };
  after(() => servers.forEach((server) => server.close()));

  it("a finished plain-text stream has the protocol header and no trailer", async () => {
    const res = await ask(await start(fakeProvider(["Hello ", "world"])));
    assert.equal(res.headers.get(STREAM_PROTOCOL_HEADER), "v1");
    assert.equal(await res.text(), "Hello world");
  });

  it("a mid-stream failure ends plain text with the error trailer, not a clean finish", async () => {
    const res = await ask(await start(fakeProvider(["Partial"], new Error("socket hang up"))));
    const body = await res.text();
    assert.ok(body.startsWith(`Partial${STREAM_ERROR_TRAILER}`), JSON.stringify(body));
    const trailer = JSON.parse(body.slice(`Partial${STREAM_ERROR_TRAILER}`.length));
    assert.deepEqual(trailer, { error: "The AI provider request failed.", reason: "error" });
  });

  for (const reason of ["max_tokens", "refusal"] as const) {
    it(`reports ${reason} as its own outcome (plain text and SSE)`, async () => {
      const url = await start(fakeProvider(["Some text"], new ProviderError(`stopped: ${reason}`, reason)));
      const plain = await (await ask(url)).text();
      assert.match(plain, new RegExp(`"reason":"${reason}"`));
      const sse = await (await ask(url, "text/event-stream")).text();
      assert.match(sse, /event: error\ndata: \{"error":"stopped: [a-z_]+","reason":"[a-z_]+"\}/);
      assert.match(sse, new RegExp(`"reason":"${reason}"`));
      assert.doesNotMatch(sse, /\[DONE\]/);
    });
  }

  it("a failure before any text is a 502 JSON error with the reason", async () => {
    const res = await ask(await start(fakeProvider([], new ProviderError("declined", "refusal"))));
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "declined", reason: "refusal" });
  });
});
