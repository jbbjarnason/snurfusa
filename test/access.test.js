import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { handle } from "../src/api.js";
import { ACCESS_TEAM, resetAccessKeys } from "../src/access.js";
import { createStore } from "../src/store.js";
import { openTestDb } from "./db-node.js";

// A local RSA key stands in for the Access team key; the certs fetch is mocked.
const KID = "test-kid";
const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };

let certFetches = 0;
const fetchImpl = async (url) => {
  assert.equal(url, `${ACCESS_TEAM}/cdn-cgi/access/certs`);
  certFetches++;
  return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
};

const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
async function token(claims = {}, { key = pair.privateKey, kid = KID } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${enc({ alg: "RS256", kid, typ: "JWT" })}.${enc({ iss: ACCESS_TEAM, aud: ["aud-tag"], email: "Jon@Example.com", iat: now, exp: now + 3600, ...claims })}`;
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body))).toString("base64url");
  return `${body}.${sig}`;
}

let store;
async function call(headers, opts = {}) {
  const res = await handle(new Request("http://test/api/state", { headers }), store, { fetchImpl, ...opts });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  resetAccessKeys();
  certFetches = 0;
  store = createStore(openTestDb());
});

describe("Cloudflare Access JWT", () => {
  test("a valid token links the login to person 1", async () => {
    const r = await call({ "cf-access-jwt-assertion": await token(), "x-snurfusa-name": "J%C3%B3n" });
    assert.equal(r.status, 200);
    assert.equal(r.body.identity, true);
    assert.equal(r.body.me, 1);
    assert.deepEqual(r.body.people[0], { id: 1, name: "Jón", linked: true });
    // Same login again (email case differs): same person; keys are cached.
    assert.equal((await call({ "cf-access-jwt-assertion": await token({ email: "jon@example.com" }) })).body.me, 1);
    assert.equal(certFetches, 1);
  });

  test("the CF_Authorization cookie alone works", async () => {
    const r = await call({ cookie: `foo=bar; CF_Authorization=${await token({ email: "maki@example.com" })}; x=y` });
    assert.equal(r.status, 200);
    assert.equal(r.body.me, 1);
    assert.equal(r.body.people[0].name, "Maki");
  });

  test("expired, wrong issuer, wrong signature, unknown key, garbage: 401", async () => {
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      await token({ exp: now - 10 }),
      await token({ iss: "https://evil.cloudflareaccess.com" }),
      await token({}, { key: other.privateKey }),
      await token({}, { kid: "nope" }),
      await token({ email: undefined }),
      "not.a.jwt",
    ];
    for (const t of bad) assert.deepEqual(await call({ "cf-access-jwt-assertion": t }), { status: 401, body: { error: "bad_token" } });
    // Nothing got linked.
    assert.equal((await call({})).body.people.some((p) => p.linked), false);
  });

  test("AUD is checked when configured", async () => {
    const t = await token();
    assert.equal((await call({ "cf-access-jwt-assertion": t }, { aud: "other-aud" })).status, 401);
    assert.equal((await call({ "cf-access-jwt-assertion": t }, { aud: "aud-tag" })).status, 200);
  });

  test("no header and no cookie: local dev, no identity", async () => {
    const r = await call({});
    assert.equal(r.status, 200);
    assert.equal(r.body.identity, false);
    assert.equal(certFetches, 0);
  });
});
