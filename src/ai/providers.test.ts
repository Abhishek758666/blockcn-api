import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderError, geminiFinishError } from "./providers.js";

describe("geminiFinishError", () => {
  it("treats every finish reason other than STOP as a truncated answer", () => {
    const reasons = (finish: string | undefined) => {
      const error = geminiFinishError(finish);
      assert.ok(error === null || error instanceof ProviderError);
      return error?.reason ?? null;
    };
    assert.equal(reasons("STOP"), null);
    assert.equal(reasons(undefined), null);
    assert.equal(reasons("FINISH_REASON_UNSPECIFIED"), null);
    assert.equal(reasons("MAX_TOKENS"), "max_tokens");
    for (const finish of ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"]) assert.equal(reasons(finish), "refusal", finish);
    // Recitation and unknown stops ended the answer early too: never shown as finished.
    for (const finish of ["RECITATION", "OTHER", "MALFORMED_FUNCTION_CALL", "SOMETHING_NEW"]) {
      assert.equal(reasons(finish), "error", finish);
    }
  });
});
