import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  malformedConfig,
  model,
  modelDirectory,
  parseObject,
  revision,
  stable,
} from "./artifacts.mts";
import { Foundation } from "./foundation.mts";
import { deniedCacheError, Helpers } from "./helper.mts";
import { requireHostedCI } from "./platform.mts";
import { isolatedEnvironment, type NativeRun, type Variant } from "./run.mts";
import { build, snapshot, verifySource } from "./source.mts";

export async function verifyModelRevision(run: NativeRun) {
  const deadline = run.deadline(10);
  const signal = AbortSignal.any([
    run.signal,
    AbortSignal.timeout(Math.max(1, Math.floor(deadline - performance.now()))),
  ]);
  const response = await fetch("https://huggingface.co/api/models/" + model + "/revision/main", {
    signal,
  });
  const body = response.body;
  assert(body && response.ok, "model revision probe unavailable");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.byteLength;
    assert(length <= 1024 ** 2, "model metadata exceeds the input bound");
    chunks.push(chunk);
  }
  assert(parseObject(Buffer.concat(chunks)).sha === revision, "public model main moved");
}

function verifySnapshot(dir: string) {
  const data = parseObject(fs.readFileSync(path.join(dir, ".mlx-audio-snapshot.json")));
  assert(data.revision === revision, "native snapshot revision mismatch");
}

const connectionProbe = `
const net = require("node:net");
const [port,expected] = process.argv.slice(1);
const socket = net.connect(Number(port), "127.0.0.1");
socket.setTimeout(3000,()=>socket.destroy(new Error("control timed out")));
socket.once("connect",()=>{
  socket.destroy();
  if(expected==="deny")process.exitCode=1;
});
socket.once("error",error=>{
  if(expected==="deny" && (error.code==="EACCES" || error.code==="EPERM"))console.log("network-denied");
  else process.exitCode=1;
});
`;

export class Scenario {
  readonly run: NativeRun;
  readonly foundation: Foundation;
  readonly helpers: Helpers;
  constructor(run: NativeRun) {
    this.run = run;
    this.foundation = new Foundation(run);
    this.helpers = new Helpers(run, this.foundation);
  }

  async execute(extended: boolean, foundationOnly = false) {
    const { run } = this;
    const env = process.env;
    assert(!foundationOnly || extended, "Foundation admission-only requires extended admission");
    assert(
      env.CHECKOUT_SHA && env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT && env.GITHUB_JOB,
      "missing native CI identity",
    );
    const source = await verifySource(run, env.CHECKOUT_SHA);
    Object.assign(run.result, {
      source,
      workflowSHA: env.GITHUB_WORKFLOW_SHA,
      triggerSHA: env.GITHUB_SHA,
      run: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
      extended,
    });
    run.result.variants.fixed = { ...source };
    fs.writeFileSync(
      path.join(run.proofDir, "source.txt"),
      "source_sha=" +
        source.sha +
        "\nrun_id=" +
        env.GITHUB_RUN_ID +
        "\nrun_attempt=" +
        env.GITHUB_RUN_ATTEMPT +
        "\njob=" +
        env.GITHUB_JOB +
        "\n",
      { flag: "wx" },
    );
    if (foundationOnly) {
      Object.assign(run.result, {
        diagnosticOnly: true,
        helperBuildRun: false,
        modelInferenceRun: false,
        offlineHelperCacheComplete: false,
        settingsUpgradeComplete: false,
      });
      await this.foundation.admit();
      run.result.diagnosticComplete = true;
      return;
    }
    const fixed = await build(run, "fixed", run.checkout);
    if (extended) {
      await this.foundation.preparePlatformStaging();
      await this.extended(fixed);
    }
    run.signal.throwIfAborted();
    run.result.complete = true;
  }

  async controls(variant: Variant) {
    const { run, foundation } = this;
    run.begin("offline sandbox network and Metal controls");
    const env = isolatedEnvironment(
      run.env,
      path.join(run.scratch, "controls-home"),
      path.join(run.cache.root, "controls"),
    );
    const server = createServer((socket) => socket.destroy());
    try {
      server.listen(0, "127.0.0.1", 4);
      await once(server, "listening", { signal: run.signal });
      const address = server.address();
      assert(address && typeof address !== "string");
      const args = [process.execPath, "-e", connectionProbe, String(address.port)];
      const connect = (argv: string[]) => run.command(argv, 10, run.checkout, env);
      await connect(args);
      const denied = await connect(foundation.sandbox([...args, "deny"]));
      assert(denied === "network-denied", "offline denial control failed");
      await connect(args);
      await connect(foundation.sandbox(args, true));
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    }
    const metal = await run.command(
      foundation.sandbox([variant.probe, variant.library, "required"]),
      30,
      run.checkout,
      env,
    );
    assert(
      metal.includes("MLX Metal device:") && metal.includes("MLX Metal library: available"),
      "sandboxed Metal admission failed",
    );
    return { network: "positive/denied/positive", onlineProfileNetwork: "positive", metal };
  }

  private async consume(name: string, id: string, variant: Variant, hub: string, online = false) {
    const child = await this.helpers.start(name, variant, hub, online);
    await this.helpers.pcm(child, id, false, online ? 240 : 120);
    await this.helpers.stop(child);
    return this.run.cache.verify(modelDirectory(hub));
  }

  private async expectDenied(name: string, id: string, variant: Variant, hub: string) {
    const child = await this.helpers.start(name, variant, hub);
    await this.helpers.request(child, id);
    const error = deniedCacheError(await this.helpers.receive(child, this.run.deadline(120)), id);
    await this.helpers.stop(child);
    return error;
  }

  async extended(fixed: Variant) {
    requireHostedCI();
    const { run, helpers } = this;
    const { cache, result } = run;
    const controls: Record<string, unknown> = { fixed: await this.controls(fixed) };
    result.controls = controls;
    run.begin("fixed: real empty-cache online bootstrap");
    await verifyModelRevision(run);
    const cold = path.join(cache.root, "cold");
    fs.mkdirSync(cold);
    const files = await this.consume("cold", "cold-native-download", fixed, cold, true);
    const modelRoot = modelDirectory(cold);
    verifySnapshot(modelRoot);
    result.model = { repo: model, revision, license: "Apache-2.0", files };
    const legacy = path.join(cache.root, "stable-used");
    const broken = path.join(cache.root, "bad");
    const offline = path.join(cache.root, "malformed-offline-control");
    const online = path.join(cache.root, "malformed-online-recovery");
    for (const hub of [legacy, broken, offline, online]) {
      const target = modelDirectory(hub);
      fs.mkdirSync(target, { recursive: true });
      for (const name of Object.keys(cache.pins)) {
        fs.copyFileSync(
          path.join(modelRoot, name),
          path.join(target, name),
          fs.constants.COPYFILE_EXCL,
        );
      }
      cache.verify(target);
    }
    result.legacyFixture =
      "six verified native-downloaded files; not a stable-created download; no snapshot/HTTP metadata";
    for (const hub of [offline, online]) {
      fs.writeFileSync(path.join(modelDirectory(hub), "config.json"), malformedConfig);
      cache.inventory(path.basename(hub) + "-created", hub);
    }
    cache.retire(cold);
    cache.measure();
    const historical = async (name: "stable" | "bad") => {
      const variant = await build(run, name, await snapshot(run, name));
      controls[name] = await this.controls(variant);
      run.begin(name + ": legacy cache under enforced offline boundary");
      return variant;
    };
    const previous = await historical("stable");
    await this.consume("stable", "stable-offline", previous, legacy);
    result.badCacheRed = await this.expectDenied(
      "bad",
      "bad-offline",
      await historical("bad"),
      broken,
    );
    cache.verify(modelDirectory(broken));
    run.begin("fixed: retained stable-used offline cache and real lifecycle");
    const child = await helpers.start("fixed-offline", fixed, legacy);
    await helpers.pcm(child, "fixed-retained-offline");
    await helpers.pcm(child, "fixed-stream", true);
    await helpers.activeCancel(child, "fixed-cancel");
    await helpers.pcm(child, "fixed-after-cancel");
    await helpers.activeCancel(child, "fixed-shutdown", true);
    cache.verify(modelDirectory(legacy));
    cache.retire(legacy);
    cache.retire(broken);
    await this.stableCacheHandoff(previous, fixed);
    await this.malformedCacheRecovery(fixed, offline, online);
    result.offlineHelperCacheComplete = true;
    result.settingsUpgradeComplete = false;
  }

  async stableCacheHandoff(previous: Variant, fixed: Variant) {
    const { run } = this;
    const { cache } = run;
    run.begin("v2026.11.3: genuine empty-cache online population");
    const hub = path.join(cache.root, "stable-complete");
    fs.mkdirSync(hub);
    assert(fs.readdirSync(hub).length === 0, "stable population did not start empty");
    await this.consume("stable-cold", "stable-native-download", previous, hub, true);
    const populated = cache.inventory("stable-online-complete", hub);
    run.begin("v2026.11.3: genuine cache offline reuse");
    await this.consume("stable-complete-offline", "stable-complete-offline", previous, hub);
    const retained = cache.inventory("stable-offline-complete", hub);
    run.begin("fixed: unmodified complete stable cache handoff");
    assert.deepEqual(
      cache.inventory("stable-to-fixed-handoff", hub),
      retained,
      "stable cache changed before fixed consumer",
    );
    await this.consume("fixed-stable-complete", "fixed-stable-complete-offline", fixed, hub);
    const consumed = cache.inventory("fixed-stable-complete", hub);
    run.result.stableCacheHandoff = {
      stable,
      stableRelease: "v2026.11.3",
      onlineInventory: populated.sha256,
      handoffInventory: retained.sha256,
      fixedInventory: consumed.sha256,
      harnessModifiedCache: false,
      stableConsumerChangedMetadata: populated.sha256 !== retained.sha256,
      fixedConsumerChangedMetadata: retained.sha256 !== consumed.sha256,
    };
    cache.retire(hub);
  }

  async malformedCacheRecovery(fixed: Variant, offline: string, online: string) {
    const { run } = this;
    const { cache } = run;
    assert(offline !== online, "malformed control and recovery populations must differ");
    run.begin("fixed: malformed offline control under enforced network denial");
    run.result.malformedCacheRed = await this.expectDenied(
      "malformed-offline",
      "malformed-offline",
      fixed,
      offline,
    );
    cache.inventory("malformed-offline-control-after-library-attempt", offline);
    cache.retire(offline);
    run.begin("fixed: untouched malformed seed, real online library recovery");
    const dir = modelDirectory(online);
    const config = path.join(dir, "config.json");
    assert(
      fs.lstatSync(config).isFile() && fs.readFileSync(config).equals(malformedConfig),
      "online recovery seed is no longer deliberately malformed",
    );
    const seed = cache.inventories["malformed-online-recovery-created"];
    assert.deepEqual(
      cache.inventory("malformed-online-seed-admission", online),
      seed,
      "online recovery seed changed before its first consumer",
    );
    await this.consume("malformed-online", "malformed-online-recovery", fixed, online, true);
    verifySnapshot(dir);
    const recovered = cache.inventory("malformed-online-recovered", online);
    run.begin("fixed: same repaired online population, fresh offline reuse");
    assert.deepEqual(
      cache.inventory("malformed-repaired-handoff", online),
      recovered,
      "repaired cache changed before offline consumer",
    );
    await this.consume("malformed-repaired-offline", "malformed-repaired-offline", fixed, online);
    cache.inventory("malformed-repaired-offline", online);
    run.result.malformedCacheRecovery = {
      offlineControlPopulation: path.basename(offline),
      onlineRecoveryPopulation: path.basename(online),
      untouchedMalformedOnlineSeed: true,
      offlineReuseSameRepairedPopulation: true,
      harnessRepairedConfig: false,
    };
    cache.retire(online);
  }
}
