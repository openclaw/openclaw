import { createHash, randomInt } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hasUnjoinedWork } from "../../scripts/lib/managed-child-process.mts";
import {
  verifyVitestWorkerArtifacts,
  type VitestWorkerManifest,
} from "../../scripts/lib/vitest-worker-artifacts.mts";
import { retainVitestWorkerArtifacts } from "../../scripts/lib/vitest-worker-cache.mts";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { testRunnerFixtureEnv } from "./prepared-script-wrapper.test-support.js";

it("inherits current host identity on cold compilation and real cache restoration", async ({
  signal,
  onTestFinished,
}) => {
  const root = process.cwd();
  const lifetime = createFixtureLifetime();
  onTestFinished(() => lifetime.cleanup());
  await lifetime.run(async () => {
    const slot = `run-cache-${randomInt(1_000_000_000_000)}`;
    let joined = true;
    const { directory } = await lifetime.acquire(async (rejectAfterCleanup) => {
      const created: string[] = [];
      const cleanup = async () => {
        if (!joined) {
          throw new Error("Compiler fixture remains unjoined");
        }
        for (const ownedDirectory of created.toReversed()) {
          await fs.promises.rm(ownedDirectory, { recursive: true, force: true });
        }
      };
      const reserved = path.join(root, ".artifacts/vitest-workers", slot);
      try {
        for (const target of [reserved, path.join(root, ".artifacts/vitest-worker-cache", slot)]) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.mkdirSync(target, { mode: 0o700 });
          created.push(target);
        }
        fs.writeFileSync(path.join(reserved, "package.json"), '{"type":"module"}\n');
        return { directory: reserved, cleanup };
      } catch (error) {
        return rejectAfterCleanup(error, cleanup);
      }
    });
    const metadata = path.join(
      lifetime.createTempDir("worker-host-", os.tmpdir()),
      "build-info.json",
    );
    const localeRoot = path.join(path.dirname(metadata), "locales");
    const localeSource = path.join(localeRoot, "src/gateway/control-ui-public-session-locales.ts");
    fs.mkdirSync(path.dirname(localeSource), { recursive: true });
    fs.writeFileSync(localeSource, "export const PUBLIC_SESSION_LOCALES = {};\n");
    fs.mkdirSync(path.join(localeRoot, "src/shared"));
    for (const name of ["public-session-copy.ts", "control-ui-locale.ts"]) {
      fs.copyFileSync(
        path.join(root, "src/shared", name),
        path.join(localeRoot, "src/shared", name),
      );
    }
    const firstHost = {
      version: "2026.11.1",
      commit: "a".repeat(40),
      builtAt: "2026-11-01T00:00:00.000Z",
      modelCatalogUpdatedAt: "2026-10-30T00:00:00.000Z",
      buildId: "host-first",
      capabilities: ["continuation-turn-start-fence"],
    };
    const secondHost = {
      ...firstHost,
      builtAt: "2026-11-02T00:00:00.000Z",
      modelCatalogUpdatedAt: "2026-10-31T00:00:00.000Z",
      buildId: "host-second",
    };
    const run = async (mode: "cold" | "restore" | "changed") => {
      joined = false;
      const result = await lifetime.track(
        runNodeScript(
          [
            path.join(root, "test/scripts/fixtures/vitest-worker-build-identity.cjs"),
            path.join(root, "scripts/lib/vitest-worker-compiler.mts"),
            directory,
            metadata,
            mode,
            localeRoot,
          ],
          testRunnerFixtureEnv({
            CI: "1",
            OPENCLAW_VITEST_WORKER_CACHE: "1",
            NODE_OPTIONS: "",
            NODE_PATH: "",
            NAPI_RS_NATIVE_LIBRARY_PATH: "",
            NAPI_RS_WASI_FLAVOR: "",
            NAPI_RS_FORCE_WASI: "",
          }),
          undefined,
          {
            cwd: root,
            signal,
            maxBuffer: 64 * 1024,
            requireProcessTreeExit: process.platform !== "win32",
          },
        ),
      );
      joined = !hasUnjoinedWork(result.error);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const observed = JSON.parse(result.stdout) as { builds: number; execArgv: string[] };
      expect(observed.execArgv).toEqual([]);
      expect(result.stderr).toContain(
        `[vitest-workers] local cache ${mode === "restore" ? "hit" : "miss"}`,
      );
      if (mode !== "restore") {
        expect(observed.builds).toBeGreaterThan(0);
        expect(result.stderr).toContain(
          `[vitest-workers] cache miss reason: ${mode === "cold" ? "record-unavailable" : "input-validation"}`,
        );
      } else {
        expect(observed.builds).toBe(0);
        expect(result.stderr).toContain("[vitest-workers] reused local compiler outputs");
        expect(result.stderr).not.toContain("[vitest-workers] cache miss reason:");
      }
      await verifyVitestWorkerArtifacts(directory);
      return JSON.parse(
        fs.readFileSync(path.join(directory, "manifest.json"), "utf8"),
      ) as VitestWorkerManifest;
    };
    const readIdentity = () =>
      JSON.parse(fs.readFileSync(path.join(directory, "dist/build-info.json"), "utf8"));
    fs.writeFileSync(metadata, JSON.stringify(firstHost));
    const cold = await run("cold");
    expect(readIdentity()).toEqual(firstHost);
    expect(JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))).toEqual({
      type: "module",
    });
    expect(await retainVitestWorkerArtifacts(root, directory, cold)).toBe(true);
    fs.writeFileSync(metadata, JSON.stringify(secondHost));
    const restored = await run("restore");
    expect(readIdentity()).toEqual(secondHost);
    expect(restored.identity).not.toBe(cold.identity);
    expect(restored.outputs["build-info.json"]).not.toBe(cold.outputs["build-info.json"]);
    const compiledOutputs = (manifest: VitestWorkerManifest) =>
      Object.fromEntries(
        Object.entries(manifest.outputs).filter(([name]) => name !== "build-info.json"),
      );
    expect(compiledOutputs(restored)).toEqual(compiledOutputs(cold));
    expect(restored.inputs).toEqual(cold.inputs);
    expect(await retainVitestWorkerArtifacts(root, directory, restored)).toBe(true);
    const memory = path.join(localeRoot, "ui/src/i18n/.i18n/fr.tm.jsonl");
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(
      memory,
      JSON.stringify({
        cache_key: "publicReader.copy",
        segment_id: "publicReader.copy",
        source_path: "fixture.ts",
        src_lang: "en",
        tgt_lang: "fr",
        text: "Copy",
        text_hash: createHash("sha256").update("Copy").digest("hex"),
        translated: "Copier",
        updated_at: "2026-01-01T00:00:00Z",
      }) + "\n",
    );
    const changed = await run("changed");
    expect(changed.outputs["gateway/control-ui-public-session-locales.js"]).not.toBe(
      cold.outputs["gateway/control-ui-public-session-locales.js"],
    );
    expect(
      fs.readFileSync(
        path.join(directory, "dist/gateway/control-ui-public-session-locales.js"),
        "utf8",
      ),
    ).toContain("Copier");
  });
});
