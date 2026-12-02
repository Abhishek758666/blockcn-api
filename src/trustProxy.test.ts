import assert from "node:assert/strict";
import { describe, it } from "node:test";
import express from "express";
import { parseTrustProxy } from "./trustProxy.js";

describe("parseTrustProxy", () => {
  it("parses booleans, hop counts and address lists", () => {
    assert.equal(parseTrustProxy("true"), true);
    assert.equal(parseTrustProxy(" FALSE "), false);
    assert.equal(parseTrustProxy("1"), 1);
    assert.equal(parseTrustProxy("0"), 0);
    assert.deepEqual(parseTrustProxy("loopback"), ["loopback"]);
    assert.deepEqual(parseTrustProxy("10.0.0.1, 192.168.0.0/16,::1, fd00::/8, uniquelocal"), [
      "10.0.0.1",
      "192.168.0.0/16",
      "::1",
      "fd00::/8",
      "uniquelocal",
    ]);
  });

  it("returns undefined when unset or blank", () => {
    assert.equal(parseTrustProxy(undefined), undefined);
    assert.equal(parseTrustProxy("  "), undefined);
  });

  it("rejects values express would misread, with a clear message", () => {
    for (const bad of ["yes", "1.5", "-1", "10.0.0.300", "10.0.0.0/33", "proxy.example.com", "10.0.0.1,,", "::1/129"]) {
      assert.throws(() => parseTrustProxy(bad), /TRUST_PROXY/, bad);
    }
  });

  it("the parsed values are accepted by express (no crash at startup)", () => {
    for (const value of ["true", "false", "2", "loopback, 10.0.0.0/8"]) {
      const app = express();
      assert.doesNotThrow(() => app.set("trust proxy", parseTrustProxy(value)));
    }
  });
});
