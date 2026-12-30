// Cloudflare Pages Function for every /api/* request. D1 binding: DB.
import { handle } from "../../src/api.js";
import { createStore } from "../../src/store.js";

const d1 = (DB) => ({
  all: async (sql, params = []) => (await DB.prepare(sql).bind(...params).all()).results,
});

export const onRequest = async ({ request, env }) => handle(request, createStore(d1(env.DB)));
