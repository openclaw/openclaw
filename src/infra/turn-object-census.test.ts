import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { it } from "vitest";
import { resolveNodeRuntimeExecutable } from "./node-runtime-executable.js";

it("collects unused targets with the census off or on, including replies with retained signals", async () => {
  await promisify(execFile)(
    expectDefined(resolveNodeRuntimeExecutable(), "Node runtime executable"),
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      fileURLToPath(new URL("./turn-object-census.test-support.ts", import.meta.url)),
    ],
    { timeout: 45_000 },
  );
}, 50_000);
