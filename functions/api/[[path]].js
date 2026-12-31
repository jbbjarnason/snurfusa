// Cloudflare Pages Function for every /api/* request. D1 binding: DB.
import { handle } from "../../src/api.js";
import { createStore } from "../../src/store.js";

const d1 = (DB) => ({
  all: async (sql, params = []) => (await DB.prepare(sql).bind(...params).all()).results,
  // D1 runs a batch as one transaction.
  batch: async (statements) => (await DB.batch(statements.map(([sql, params = []]) => DB.prepare(sql).bind(...params)))).map((r) => r.results),
});

// ACCESS_AUD (optional env var): the Access application's AUD tag; checked when set.
export const onRequest = async ({ request, env }) => handle(request, createStore(d1(env.DB)), { aud: env.ACCESS_AUD || undefined });
