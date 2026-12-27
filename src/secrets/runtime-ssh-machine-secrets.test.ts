import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareSecretsRuntimeSnapshot } from "./runtime.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("SSH machine secrets", () => {
  it.each([
    ["a number", { bad: 12345678 }, "file"],
    ["empty", { bad: "" }, "file"],
    ["missing", {}, "file"],
    ["from an unknown provider", {}, "unknown"],
  ])("isolates one machine when its secret is %s", async (_, values, provider) => {
    const file = path.join(makeTempDir(tempDirs, "ssh-secrets-"), "secrets.json");
    await fs.writeFile(file, JSON.stringify({ good: "good-placeholder", ...values }), {
      mode: 0o600,
    });
    const machine = { host: "lab.example", user: "operator", port: 22 };
    const bad = { source: "file", provider, id: "/bad" } as const;
    const good = { source: "file", provider: "file", id: "/good" } as const;
    const config: OpenClawConfig = {
      secrets: { providers: { file: { source: "file", path: file, mode: "json" } } },
      gateway: {
        nodes: {
          ssh: {
            Bad: { ...machine, password: bad },
            Good: { ...machine, password: good },
          },
        },
      },
    };
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {},
      includeAuthStoreRefs: false,
      allowUnavailableSecretOwners: true,
      loadablePluginOrigins: new Map(),
    });
    expect(snapshot.config.gateway?.nodes?.ssh?.Bad?.password).toEqual(bad);
    expect(snapshot.config.gateway?.nodes?.ssh?.Good?.password).toBe("good-placeholder");
    expect(snapshot.degradedOwners).toMatchObject([
      { ownerId: "ssh-machine:Bad", degradationState: "cold" },
    ]);
  });
});
