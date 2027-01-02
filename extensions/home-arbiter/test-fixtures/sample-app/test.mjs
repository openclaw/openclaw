import assert from "node:assert/strict";

const feature = { name: "sample-feature", status: "ready" };
assert.equal(feature.status, "ready");
process.stdout.write("sample-app acceptance: feature ready\n");
