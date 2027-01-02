import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gitBlob,
  malformedConfig,
  modelDirectory,
  revision,
  sha256,
} from "../../scripts/lib/macos-mlx-native/artifacts.mts";
import * as platform from "../../scripts/lib/macos-mlx-native/platform.mts";
import { Frames } from "../../scripts/lib/macos-mlx-native/process.mts";
import { detail } from "../../scripts/lib/macos-mlx-native/run.mts";
import { Scenario, verifyModelRevision } from "../../scripts/lib/macos-mlx-native/scenario.mts";
import * as source from "../../scripts/lib/macos-mlx-native/source.mts";
import { main, proofDirectory } from "../../scripts/test-macos-mlx-native.mts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { nativeRun, nodeCommand } from "./macos-mlx-native.test-support.js";

afterEach(() => vi.unstubAllGlobals());

const binary = (name: string) => ({
  binary: name,
  library: name + ".metallib",
  probe: name + "-probe",
});
const fixed = binary("fixed");
function selected() {
  const run = nativeRun();
  const scenario = new Scenario(run);
  const sha = "a".repeat(40);
  const workflowSHA = "b".repeat(40);
  const triggerSHA = "c".repeat(40);
  const env = {
    CHECKOUT_SHA: sha,
    GITHUB_WORKFLOW_SHA: workflowSHA,
    GITHUB_SHA: triggerSHA,
    GITHUB_RUN_ID: "1",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_JOB: "fixture",
  };
  for (const [k, value] of Object.entries(env)) {
    vi.stubEnv(k, value);
  }
  const verify = vi
    .spyOn(source, "verifySource")
    .mockResolvedValue({ sha, tree: "d".repeat(40), blobs: {} });
  const build = vi.spyOn(source, "build").mockImplementation(async (_run, name) => binary(name));
  return { run, scenario, sha, workflowSHA, triggerSHA, verify, build };
}

describe("native MLX proof scope", () => {
  it("keeps the selected helper checkout distinct from workflow and trigger revisions", async () => {
    const { run, scenario, sha, workflowSHA, triggerSHA, verify, build } = selected();
    await scenario.execute(false);
    expect(verify).toHaveBeenCalledWith(run, sha);
    expect(build).toHaveBeenCalledWith(run, "fixed", run.checkout);
    expect(run.result).toMatchObject({ complete: true, source: { sha }, workflowSHA, triggerSHA });
    expect(fs.readFileSync(path.join(run.proofDir, "source.txt"), "utf8")).toContain(
      "source_sha=" + sha,
    );
  });

  it.each(["private-positional", "--private-option"])(
    "omits rejected CLI inputs from diagnostics (%s)",
    (input) => {
      const driver = fileURLToPath(
        new URL("../../scripts/test-macos-mlx-native.mts", import.meta.url),
      );
      const child = spawnSync(resolveTestNodeExecPath(), [driver, input], { encoding: "utf8" });
      expect(child.status).toBe(1);
      expect(child.stderr).not.toContain(input);
      expect(child.stderr.trim().split("\n").slice(-2)).toEqual([
        "invalid native proof arguments",
        "[mlx-native] FAILED (exit 1)",
      ]);
    },
  );
  it("keeps a rejected proof path out of the failure message", () => {
    const run = nativeRun();
    try {
      proofDirectory(path.join(run.checkout, "private-missing"), run.checkout);
    } catch (error) {
      expect(detail(error)).toBe("native operation failed (ENOENT)");
      return;
    }
    throw new Error("expected a missing proof directory");
  });

  it("enforces the diagnostic scope in the CLI and runs no helper or inference", async () => {
    const { run, scenario, build } = selected();
    const args = ["--started", "1", "--proof-dir", run.proofDir, "--foundation-admission-only"];
    await expect(main(args)).rejects.toThrow("requires extended");
    const driver = fileURLToPath(
      new URL("../../scripts/test-macos-mlx-native.mts", import.meta.url),
    );
    const child = spawnSync(resolveTestNodeExecPath(), [driver, ...args], { encoding: "utf8" });
    expect(child.status).toBe(1);
    expect(child.stderr.trim().split("\n").slice(-2, -1)).toEqual([
      "Foundation admission-only requires extended admission",
    ]);
    expect(child.stderr.trim().split("\n").at(-1)).toBe("[mlx-native] FAILED (exit 1)");
    const admit = vi.spyOn(scenario.foundation, "admit").mockResolvedValue(undefined);
    await expect(scenario.execute(false, true)).rejects.toThrow("requires extended");
    await scenario.execute(true, true);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(build).not.toHaveBeenCalled();
    expect(run.result).toMatchObject({
      diagnosticOnly: true,
      diagnosticComplete: true,
      complete: false,
      helperBuildRun: false,
      modelInferenceRun: false,
      offlineHelperCacheComplete: false,
      settingsUpgradeComplete: false,
    });
  });

  it.each([
    ["network-denied", "network-connected", true],
    ["network-connected", "network-connected", false],
    ["", "network-connected", false],
    ["network-denied", "network-denied", false],
  ] as const)(
    "checks the same scratch probe offline (%s) and online (%s)",
    async (offline, online, admitted) => {
      const { run, scenario } = selected();
      const probe = path.join(run.scratch, "metal-capability");
      vi.spyOn(scenario.foundation, "sandbox").mockImplementation((argv, connected) => [
        connected ? "online" : "offline",
        ...argv,
      ]);
      const command = vi.spyOn(run, "command").mockImplementation(async (argv) => {
        if (argv.at(-1) === "required") {
          return "MLX Metal device: available\nMLX Metal library: available";
        }
        if (argv[0] === "offline") {
          return offline;
        }
        return argv[0] === "online" ? online : "network-connected";
      });
      const check = scenario.controls({ ...fixed, probe });
      if (!admitted) {
        await expect(check).rejects.toThrow("sandbox network control expected");
        return;
      }
      await expect(check).resolves.toMatchObject({ onlineProfileNetwork: "positive" });
      const port = command.mock.calls[0]![0].at(-1);
      expect(port).toMatch(/^\d+$/u);
      const connection = [probe, "--loopback", port];
      expect(command.mock.calls.map(([argv]) => argv)).toEqual([
        connection,
        ["offline", ...connection],
        connection,
        ["online", ...connection],
        ["offline", probe, fixed.library, "required"],
      ]);
    },
  );

  it("admits platform staging before extended controls and skips HTTP warmup", async () => {
    const { run, scenario, build } = selected();
    const staging = vi
      .spyOn(scenario.foundation, "preparePlatformStaging")
      .mockResolvedValue("probe");
    const extended = vi
      .spyOn(scenario, "extended")
      .mockRejectedValue(new Error("reached admitted controls"));
    vi.stubGlobal("fetch", vi.fn());
    await expect(scenario.execute(true)).rejects.toThrow("reached admitted controls");
    expect(build).toHaveBeenCalledBefore(staging);
    expect(staging).toHaveBeenCalledBefore(extended);
    expect(fetch).not.toHaveBeenCalled();
    expect(run.result.foundationAdmission).toBeUndefined();
    expect(run.result.complete).toBe(false);
  });

  it("rejects a displaced model revision or an oversized reply", async () => {
    const run = nativeRun();
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ sha: "other" }))
      .mockResolvedValueOnce(new Response("a".repeat(1024 ** 2 + 1)));
    vi.stubGlobal("fetch", request);
    await expect(verifyModelRevision(run)).rejects.toThrow("main moved");
    await expect(verifyModelRevision(run)).rejects.toThrow("input bound");
  });

  it("bounds proof output beneath runner scratch and keeps one deadline for every phase", () => {
    const run = nativeRun();
    expect(proofDirectory(run.proofDir, run.checkout)).toBe(run.proofDir);
    expect(() => proofDirectory(run.checkout, run.checkout)).toThrow("owned runner scratch");
    expect(() => proofDirectory(run.proofDir, run.scratch)).toThrow("owned runner scratch");
    expect(run.deadline(480)).toBe(run.budget.workEnd);
    run.begin("next phase");
    expect(run.deadline(480)).toBe(run.budget.workEnd);
    Object.assign(run.budget, { workEnd: 0 });
    expect(() => run.deadline(480)).toThrow("budget exhausted");
  });
});

const config = Buffer.from("fixture");
const weights = Buffer.from("fixture weights");
const pins = {
  "config.json": [config.length, gitBlob(config)],
  "model.safetensors": [weights.length, sha256(weights)],
} as const;

function seed(directory: string) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "config.json"), config);
  fs.writeFileSync(path.join(directory, "model.safetensors"), weights);
}

it("checks both model byte identities and rejects cache links outside owned storage", () => {
  const run = nativeRun();
  Object.assign(run.cache, { pins });
  const hub = path.join(run.cache.root, "model");
  seed(hub);
  expect(run.cache.verify(hub)).toMatchObject({
    "config.json": { algorithm: "git-blob-sha1" },
    "model.safetensors": { algorithm: "sha256" },
  });
  const file = path.join(hub, "config.json");
  fs.writeFileSync(file, "changed");
  expect(() => run.cache.verify(hub)).toThrow("identity");
  fs.unlinkSync(file);
  const external = path.join(run.checkout, "outside");
  fs.writeFileSync(external, config);
  fs.symlinkSync(external, file);
  expect(() => run.cache.verify(hub)).toThrow("escapes");
  expect(() => run.cache.measure()).toThrow("escapes");
  expect(() => run.cache.inventory("external", hub)).toThrow("escapes");
});

it("keeps measuring when a cache file disappears after enumeration", () => {
  const { cache, result } = nativeRun();
  const file = path.join(cache.root, "partial");
  fs.writeFileSync(file, "retired");
  const resolve = fs.realpathSync;
  vi.spyOn(fs, "realpathSync").mockImplementationOnce((entry) => {
    fs.unlinkSync(file);
    return resolve(entry);
  });
  cache.measure();
  expect(fs.existsSync(file)).toBe(false);
  expect(result.maxCacheBytes).toBe(0);
  fs.writeFileSync(file, "complete");
  cache.measure();
  expect(result.maxCacheBytes).toBe(8);
});

it("tolerates a retired directory only during live measurement", () => {
  const { cache, result } = nativeRun();
  const dir = path.join(cache.root, "retiring");
  fs.mkdirSync(dir);
  const stat = fs.statSync;
  vi.spyOn(fs, "statSync").mockImplementationOnce((entry) => {
    const info = stat(entry);
    fs.rmdirSync(dir);
    return info;
  });
  cache.measure();
  expect(fs.existsSync(dir)).toBe(false);
  expect(result.maxCacheBytes).toBe(0);
  fs.mkdirSync(dir);
  const link = path.join(dir, "dangling");
  fs.symlinkSync("missing", link);
  expect(() => cache.measure()).toThrow(/ENOENT/u);
  expect(() => cache.inventory("missing", dir)).toThrow(/ENOENT/u);
  expect(cache.inventories).not.toHaveProperty("missing");
});

it("keeps malformed frame text out of the saved failure report", async () => {
  const run = nativeRun();
  const frame = Buffer.from("----PRIVATE_SAMPLE");
  frame.writeUInt32BE(frame.length - 4);
  try {
    new Frames().feed(frame);
  } catch (error) {
    run.result.failure = { phase: "helper", detail: detail(error) };
  }
  await run.close();
  const report = fs.readFileSync(path.join(run.proofDir, "native-proof.json"), "utf8");
  expect(report).not.toContain("PRIVATE_SAMPLE");
  expect(JSON.parse(report)).toMatchObject({
    failure: { phase: "helper", detail: "helper frame is not an object" },
    scratchRemoved: true,
  });
});

it("retains the exact inventory and bytes until every cache consumer has retired", () => {
  const { cache } = nativeRun();
  const hub = path.join(cache.root, "population");
  fs.mkdirSync(hub);
  const file = path.join(hub, "metadata");
  fs.writeFileSync(file, "retained");
  let retired = false;
  cache.track(hub, { joined: () => true });
  cache.track(hub, { joined: () => retired });
  const inventory = cache.inventory("before", hub);
  expect(inventory.entries[0]!.sha256).toBe(sha256("retained"));
  expect(() => cache.retire(hub)).toThrow("unjoined consumer");
  expect(fs.readFileSync(file, "utf8")).toBe("retained");
  expect(cache.inventory("after", hub)).toEqual(inventory);
  retired = true;
  cache.retire(hub);
  expect(fs.existsSync(hub)).toBe(false);
});

async function cacheFlow(fault?: "config" | "weights" | "terminal") {
  const { run, scenario } = selected();
  const { cache } = run;
  const { helpers } = scenario;
  Object.assign(cache, { pins });
  vi.spyOn(platform, "requireHostedCI").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ sha: revision })),
  );
  vi.spyOn(source, "snapshot").mockImplementation(async (_run, name) => name);
  vi.spyOn(scenario, "controls").mockResolvedValue({
    network: "fixture",
    onlineProfileNetwork: "fixture",
    metal: "fixture",
  });
  const { child } = await run.capture(nodeCommand("void 0"), 2);
  let hub = "";
  let request = "";
  let live = false;
  let online = false;
  const events: string[][] = [];
  const dir = () => modelDirectory(hub);
  const refs = () => path.join(hub, "hub-metadata", "refs", "main");
  vi.spyOn(helpers, "start").mockImplementation(
    async (name, variant, target, connected = false) => {
      expect(live).toBe(false);
      hub = target;
      online = connected;
      live = true;
      cache.track(hub, { joined: () => !live });
      events.push([name, variant.binary, path.basename(target), online ? "online" : "offline"]);
      if (name === "stable-cold") {
        expect(fs.readdirSync(hub)).toEqual([]);
      }
      if (name === "bad") {
        expect(fs.readdirSync(dir()).toSorted()).toEqual(Object.keys(pins).toSorted());
      }
      if (name === "fixed-stable-complete") {
        expect(fs.readFileSync(refs(), "utf8")).toBe(revision);
      }
      if (name === "malformed-online") {
        expect(fs.readFileSync(path.join(dir(), "config.json"))).toEqual(malformedConfig);
      }
      return child;
    },
  );
  vi.spyOn(helpers, "pcm").mockImplementation(async (_child, id) => {
    if (fault === "terminal" && id === "stable-complete-offline") {
      throw new Error("fixture terminal failure");
    }
    if (online) {
      seed(dir());
      fs.writeFileSync(path.join(dir(), ".mlx-audio-snapshot.json"), JSON.stringify({ revision }));
      fs.mkdirSync(path.dirname(refs()), { recursive: true });
      fs.writeFileSync(refs(), revision);
    }
    expect(fs.readFileSync(path.join(dir(), "config.json"))).toEqual(config);
    if (id === "stable-complete-offline") {
      fs.writeFileSync(path.join(hub, "consumer-metadata"), "stable-owned");
    }
  });
  vi.spyOn(helpers, "stop").mockImplementation(async () => {
    live = false;
  });
  vi.spyOn(helpers, "activeCancel").mockImplementation(async (_child, _id, shutdown) => {
    if (shutdown) {
      live = false;
    }
  });
  vi.spyOn(helpers, "request").mockImplementation(async (_child, id) => {
    request = id;
  });
  vi.spyOn(helpers, "receive").mockImplementation(async () => {
    if (request === "malformed-offline") {
      expect(fs.readFileSync(path.join(dir(), "config.json"))).toEqual(malformedConfig);
      fs.rmSync(dir(), { recursive: true });
      const pending = modelDirectory(path.join(cache.root, "malformed-online-recovery"));
      if (fault === "config") {
        fs.unlinkSync(path.join(pending, "config.json"));
      }
      if (fault === "weights") {
        fs.writeFileSync(path.join(pending, "model.safetensors"), "other");
      }
    }
    return {
      type: "error",
      error: { id: request, code: "model_load_failed", message: "NSURLErrorDomain Code=-1009" },
    };
  });
  return { run, scenario, events, invoke: () => scenario.extended(fixed) };
}

describe.skipIf(process.platform === "win32")("model cache ownership across releases", () => {
  it("keeps a bare legacy cache separate and hands complete stable metadata to the fixed offline helper", async () => {
    const { run, invoke, events } = await cacheFlow();
    await invoke();
    expect(events).toContainEqual(["bad", "bad", "bad", "offline"]);
    expect(events).toContainEqual(["stable-cold", "stable", "stable-complete", "online"]);
    expect(events).toContainEqual(["fixed-stable-complete", "fixed", "stable-complete", "offline"]);
    const { inventories, retired } = run.cache;
    expect(inventories["stable-offline-complete"]).toEqual(inventories["stable-to-fixed-handoff"]);
    expect(
      inventories["stable-online-complete"]!.entries.some(
        (entry) => entry.path === "hub-metadata/refs/main",
      ),
    ).toBe(true);
    expect(run.result.stableCacheHandoff).toMatchObject({
      stableConsumerChangedMetadata: true,
      harnessModifiedCache: false,
    });
    expect(events.slice(-3)).toEqual([
      ["malformed-offline", "fixed", "malformed-offline-control", "offline"],
      ["malformed-online", "fixed", "malformed-online-recovery", "online"],
      ["malformed-repaired-offline", "fixed", "malformed-online-recovery", "offline"],
    ]);
    expect(run.result.malformedCacheRed).toMatchObject({ id: "malformed-offline" });
    expect(run.result.malformedCacheRecovery).toMatchObject({
      harnessRepairedConfig: false,
      offlineReuseSameRepairedPopulation: true,
    });
    expect(retired.toSorted()).toEqual([
      "bad",
      "cold",
      "malformed-offline-control",
      "malformed-online-recovery",
      "stable-complete",
      "stable-used",
    ]);
    expect(fs.readdirSync(run.cache.root)).toEqual([]);
  });

  it.each(["config", "weights"] as const)(
    "rejects an altered %s before starting online repair",
    async (fault) => {
      const { run, scenario, events, invoke } = await cacheFlow(fault);
      await expect(invoke()).rejects.toThrow(fault === "weights" ? /seed changed/u : /ENOENT/u);
      expect(events.some(([name]) => name === "malformed-online")).toBe(false);
      expect(run.cache.retired).toContain("malformed-offline-control");
      await expect(scenario.malformedCacheRecovery(fixed, "same", "same")).rejects.toThrow(
        "populations must differ",
      );
    },
  );

  it("stops on failure without refreshing the work deadline or certifying later phases", async () => {
    const { run, invoke, events } = await cacheFlow("terminal");
    const end = run.budget.workEnd;
    await expect(invoke()).rejects.toThrow("fixture terminal failure");
    expect(run.budget.workEnd).toBe(end);
    expect(run.result.offlineHelperCacheComplete).toBeUndefined();
    expect(events.at(-1)?.[0]).toBe("stable-complete-offline");
  });
});
