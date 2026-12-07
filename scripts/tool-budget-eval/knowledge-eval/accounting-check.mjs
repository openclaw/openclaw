#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { priceRequests } from "./assess.mjs";
import { remoteOnly, locations, readJson, writeJson } from "./common.mjs";
import { parseResponse } from "./proxy.mjs";

remoteOnly();
const { control } = locations();
assert(process.env.KNOWLEDGE_EVAL_PRICES, "Provide the parent's verified-route-prices.json.");
const pricing = await readJson(process.env.KNOWLEDGE_EVAL_PRICES),
  proof = [];
const priceSnapshot = {
  source: "https://developers.openai.com/api/docs/pricing",
  checkedAt: "2026-12-07T15:42:40Z",
};
assert.equal(pricing.source, priceSnapshot.source);
assert.equal(
  pricing.checkedAt,
  priceSnapshot.checkedAt,
  "Reconcile expected fixture amounts with the newly verified pricing snapshot before running.",
);
const near = (actual, expected) =>
  assert(Math.abs(actual - expected) < 1e-12, String(actual) + " != " + expected);
function captured(id, model, input, cached, writes, twelve, output, tier = "default") {
  const parsed = parseResponse(
    Buffer.from(
      JSON.stringify({
        object: "response",
        id: "synthetic-" + id,
        model,
        service_tier: tier,
        status: "completed",
        usage: {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
          input_tokens_details: {
            cached_tokens: cached,
            ...(writes === null ? {} : { cache_write_tokens: writes }),
            ...(twelve === null ? {} : { cache_write_tokens_details: { ttl_12h_tokens: twelve } }),
          },
        },
      }),
    ),
    "application/json",
  );
  return { id, ...parsed };
}
const ordinary = captured(1, "gpt-6.2-sol", 1000, 200, 300, 100, 40);
assert.equal(ordinary.usage.cacheWrite, 300);
assert.equal(ordinary.usage.cacheWrite12h, 100);
assert.equal(ordinary.serviceTier, "default");
const short = priceRequests([ordinary], pricing, "gpt-6.2-sol");
near(short.costUsd, (500 * 2 + 200 * 0.1 + 200 * 2.5 + 100 * 5 + 40 * 10) / 1e6);
proof.push("cache writes and 12-hour subset priced once");
const boundary = captured(2, "gpt-6.2-sol", 272000, 10000, 2000, 500, 50);
const above = captured(3, "gpt-6.2-sol", 272001, 10000, 2000, 500, 50);
const boundaryPrice = priceRequests([boundary], pricing, "gpt-6.2-sol");
const abovePrice = priceRequests([above], pricing, "gpt-6.2-sol");
near(boundaryPrice.costUsd, (260000 * 2 + 10000 * 0.1 + 1500 * 2.5 + 500 * 5 + 50 * 10) / 1e6);
near(abovePrice.costUsd, (260001 * 4 + 10000 * 0.2 + 1500 * 5 + 500 * 10 + 50 * 15) / 1e6);
near(
  priceRequests([boundary, above], pricing, "gpt-6.2-sol").costUsd,
  boundaryPrice.costUsd + abovePrice.costUsd,
);
proof.push(
  "272000 boundary and full-request long-context rates; mixed requests never priced from aggregate length",
);
const missingWrites = priceRequests(
  [captured(4, "gpt-6.2-sol", 1000, 100, null, null, 50)],
  pricing,
  "gpt-6.2-sol",
);
assert.equal(missingWrites.costUsd, null);
assert.equal(missingWrites.cacheWrite, null);
assert.equal(missingWrites.billedUsageComplete, false);
assert.equal(
  priceRequests([captured(5, "gpt-6.2-sol", 1000, 100, 300, null, 50)], pricing, "gpt-6.2-sol")
    .costUsd,
  null,
);
const partial = priceRequests(
  [ordinary, captured(6, "gpt-6.2-sol", 1000, 100, 0, 0, 50, "priority")],
  pricing,
  "gpt-6.2-sol",
);
assert.equal(partial.costUsd, null);
near(partial.knownCostUsd, short.costUsd);
assert.equal(
  priceRequests([captured(7, "gpt-6.2-sol", 1000, 100, 0, 0, 50, null)], pricing, "gpt-6.2-sol")
    .costUsd,
  null,
);
proof.push(
  "missing billed fields and unpriced/missing returned tiers remain null; partial known cost retained",
);
const mini = priceRequests(
  [captured(8, "gpt-5.4-mini", 1000, 100, 0, null, 50)],
  pricing,
  "gpt-5.4-mini",
);
near(mini.costUsd, (900 * 0.75 + 100 * 0.075 + 50 * 4.5) / 1e6);
assert.equal(mini.requestCosts[0].cacheWrite12hSource, "derived-from-observed-zero-total-writes");
assert.equal(priceRequests([], pricing, "gpt-5.4-mini").costUsd, null);
assert.equal(
  priceRequests([{ id: 9, usage: null, serviceTier: "default" }], pricing, "gpt-5.4-mini").input,
  null,
);
proof.push(
  "observed zero writes imply zero 12-hour subset; absent requests/usage never become zero cost",
);
await writeJson(path.join(control, "accounting-check.json"), {
  ok: true,
  paidRequests: 0,
  syntheticUnitChecks: true,
  source: pricing.source,
  checkedAt: pricing.checkedAt,
  proof,
  scope: "Pure reducer and Responses parsing proof only; not live Gateway/provider qualification.",
});
console.log(
  JSON.stringify({
    ok: true,
    paidRequests: 0,
    artifact: path.join(control, "accounting-check.json"),
  }),
);
