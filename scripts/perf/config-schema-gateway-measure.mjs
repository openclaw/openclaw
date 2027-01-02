import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { measureGatewayRpc, startBuiltGateway } from "./gateway-rpc-sample.mjs";

function countEnumerations() {
  const entries = Object.entries;
  const counts = [];
  Object.entries = (value) => {
    const pairs = entries(value);
    if (
      Object.hasOwn(value, "gateway.auth.mode") &&
      /findWildcardHintMatch|lookupConfigSchema/.test(new Error().stack)
    ) {
      counts.push(pairs.length);
    }
    return pairs;
  };
  return () => {
    Object.entries = entries;
    assert(counts.length > 0 && counts.every((n) => n === counts[0]));
    return { enumerations: counts.length, hints: counts[0] };
  };
}

const built = process.argv.includes("--built");
await measureGatewayRpc({
  built,
  start: built
    ? startBuiltGateway
    : async (...args) => (await import("../../src/gateway/server.ts")).startGatewayServer(...args),
  frames: ["lookupConfigSchema", "findWildcardHintMatch", "buildLookupChildren"],
  instrument: countEnumerations,
  async measure({ client, sample, idle, collect }) {
    const flag = process.argv[2];
    assert(flag === "--root" || flag === "--leaf", "Specify --root or --leaf");
    const path = flag === "--root" ? "." : "gateway.auth.mode";
    const rows = [await idle("startup", 3500), await collect("before")];
    let expected;
    async function lookup(label, mode) {
      const { value, row } = await sample(
        label,
        () => client.request("config.schema.lookup", { path }),
        mode,
      );
      assert.equal(value.path, path);
      assert(value.reloadKind);
      if (flag === "--leaf") {
        assert(value.hint && value.hintPath === path && !value.children.length);
      } else {
        assert(value.children.some((c) => c.path === "gateway" && c.hint && c.reloadKind));
      }
      const digest = createHash("sha256").update(JSON.stringify(value)).digest("hex");
      expected ??= digest;
      assert.equal(digest, expected);
      rows.push({ ...row, path, digest, children: value.children.length });
    }
    await lookup("first");
    rows.push(await idle("preWarm"));
    for (let i = 0; i < 8; i++) {
      await lookup("warm");
    }
    rows.push(await idle("postWarm"), await idle("settled", 1500), await collect("after"));
    await lookup("allocation", "heap");
    await lookup("enumeration", "count");
    await lookup("stack", "profile");
    return rows;
  },
});
