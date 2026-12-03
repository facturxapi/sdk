import assert from "node:assert/strict";
import test from "node:test";
import { attestStagingApi } from "../src/staging-health.ts";

const staging = {
  FACTURX_BASE_URL: "https://api-staging.facturxapi.com",
  WEB_ORIGIN: "https://staging.facturxapi.com",
};
const releaseHeader = "x-canonical-api-release-id";
const revision = "e95e2be4d01f3ab2a7861de35de518bb0a9760b1";

test("staging attestation relays the exact release from the staging API without credentials", async () => {
  const respond: typeof fetch = async (target, options) => {
    assert.equal(String(target), "https://api-staging.facturxapi.com/meta");
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.headers, undefined);
    return new Response(null, { headers: { [releaseHeader]: revision } });
  };
  const response = await attestStagingApi(staging, respond);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get(releaseHeader), revision);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("staging attestation refuses a mismatched origin without contacting it", async () => {
  let fetched = false;
  const respond: typeof fetch = async () => {
    fetched = true;
    return new Response();
  };
  for (const override of [
    { FACTURX_BASE_URL: "https://api.facturxapi.com" },
    { WEB_ORIGIN: "https://facturxapi.com" },
  ]) {
    const response = await attestStagingApi({ ...staging, ...override }, respond);
    assert.equal(response.status, 503);
    assert.equal(response.headers.has(releaseHeader), false);
  }
  assert.equal(fetched, false);
});

test("staging attestation refuses a missing or invalid upstream release", async () => {
  for (const value of [null, "unknown", "e95e2be4"]) {
    const respond: typeof fetch = async () => new Response(null, {
      headers: value ? { [releaseHeader]: value } : {},
    });
    const response = await attestStagingApi(staging, respond);
    assert.equal(response.status, 503);
    assert.equal(response.headers.has(releaseHeader), false);
  }
});

test("staging attestation refuses a redirect even if it carries a valid release", async () => {
  const respond: typeof fetch = async () => new Response(null, {
    status: 302,
    headers: {
      Location: "https://api.facturxapi.com/meta",
      [releaseHeader]: revision,
    },
  });
  const response = await attestStagingApi(staging, respond);
  assert.equal(response.status, 503);
  assert.equal(response.headers.has(releaseHeader), false);
});
