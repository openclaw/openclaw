import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { NativeCiBudget } from "../native-ci-budget.mts";
import { ModelCache, type Facts } from "./artifacts.mts";
import { NativeChild, PhaseDeadline } from "./process.mts";

export const text = "The quiet fox waits beside the river.";
export const activeText =
  "Along the quiet river, the patient fox watches the evening light settle over the stones and waits for the wind. " +
  "The path behind the old bridge stays empty while distant birds circle above the forest and the water moves below.";

export class CaptureCustodyError extends Error {}
export type Clock = Pick<NativeCiBudget, "workEnd" | "cleanupEnd">;
export type Capture = {
  child: NativeChild;
  code: number | null;
  failure: string | null;
  started: number;
  ended: number;
};
export type Variant = { binary: string; library: string; probe: string };
export type Source = { sha: string; tree: string; blobs: Record<string, string> };

type Report = Facts & {
  phases: Facts[];
  variants: Record<string, Facts>;
  requests: Facts[];
  complete: boolean;
  source?: Source;
  helperExits?: Facts[];
  foundationAdmission?: Facts;
  cleanupErrors?: string[];
};
export function detail(error: unknown) {
  if (!(error instanceof Error)) {
    return "unknown native failure";
  }
  if ("code" in error && typeof error.code === "string") {
    if (error.code.startsWith("ERR_PARSE_ARGS_")) {
      return "invalid native proof arguments";
    }
    if ("path" in error) {
      return "native operation failed (" + error.code + ")";
    }
  }
  return error.message;
}

export function isolatedEnvironment(env: NodeJS.ProcessEnv, home: string, hub: string) {
  const tmp = path.join(home, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  return {
    ...env,
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: tmp,
    HF_HOME: path.join(home, "hf"),
    HF_HUB_CACHE: hub,
  };
}

export class NativeRun {
  readonly checkout: string;
  readonly scratch: string;
  readonly proofDir: string;
  readonly budget: Clock;
  readonly signal: AbortSignal;
  readonly cache: ModelCache;
  readonly children: NativeChild[] = [];
  readonly destinations = new Set<string>();
  readonly result: Report = {
    version: 1,
    phases: [],
    variants: {},
    requests: [],
    complete: false,
    generation: { text, activeText, defaultMaxTokensPerSentence: 1200, parameterOverrides: false },
  };
  phase = "initialization";
  readonly env: NodeJS.ProcessEnv = {
    CI: "true",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
  };

  constructor(
    checkout: string,
    scratch: string,
    proofDir: string,
    budget: Clock,
    signal: AbortSignal,
  ) {
    this.checkout = checkout;
    this.scratch = scratch;
    this.proofDir = proofDir;
    this.budget = budget;
    this.signal = signal;
    this.cache = new ModelCache(scratch, this.result);
    for (const key of [
      "HOME",
      "PATH",
      "DEVELOPER_DIR",
      "SDKROOT",
      "TOOLCHAINS",
      "LANG",
      "LC_ALL",
    ]) {
      if (process.env[key] !== undefined) {
        this.env[key] = process.env[key];
      }
    }
  }

  begin(phase: string) {
    this.signal.throwIfAborted();
    this.phase = phase;
    this.result.phases.push({ name: phase, started: performance.now() / 1000 });
    console.log("[mlx-native] " + phase);
  }

  deadline(seconds: number) {
    this.signal.throwIfAborted();
    const now = performance.now();
    assert(now < this.budget.workEnd, "native proof work budget exhausted");
    return Math.min(this.budget.workEnd, now + seconds * 1000);
  }

  async command(argv: string[], seconds: number, cwd = this.checkout, env = this.env) {
    const deadline = this.deadline(seconds);
    const child = new NativeChild(this.children, argv, cwd, env, { signal: this.signal });
    try {
      const code = await child.join(deadline);
      assert(code === 0, this.phase + ": command failed (exit " + code + ")");
      return child.stdout.toString("utf8").trim();
    } finally {
      await this.retire(child, "command");
    }
  }

  async capture(
    argv: string[],
    seconds: number,
    env = this.env,
    mode: "quiet" | "blob" = "quiet",
  ): Promise<Capture> {
    const deadline = this.deadline(seconds);
    const started = Date.now() / 1000;
    const before = this.children.length;
    let child: NativeChild;
    let code: number | null = null;
    let failure: string | null = null;
    try {
      child = new NativeChild(this.children, argv, this.checkout, env, {
        mode,
        signal: this.signal,
      });
      try {
        code = await child.join(deadline);
      } catch (error) {
        if (!(error instanceof PhaseDeadline)) {
          throw error;
        }
        failure = "capture-deadline";
      }
    } finally {
      const spawned = this.children[before];
      if (spawned) {
        await this.retire(spawned, "capture");
      }
    }
    return { code, failure, child, started, ended: Date.now() / 1000 };
  }

  private async retire(child: NativeChild, kind: "capture" | "command") {
    try {
      await child.retire(this.budget.cleanupEnd);
      assert(child.joined());
    } catch (cause) {
      (this.result.cleanupErrors ??= []).push(detail(cause));
      if (kind === "command") {
        throw cause;
      }
      this.result.captureCustodyFailed = true;
      throw new CaptureCustodyError(
        "quiet diagnostic child retirement unverified. Retaining scratch.",
        { cause },
      );
    }
  }

  async close() {
    const result = this.result;
    result.processesAndPipesRetired = true;
    for (const child of this.children) {
      try {
        await child.retire(this.budget.cleanupEnd);
        assert(child.joined(), "child still active");
      } catch (error) {
        result.processesAndPipesRetired = false;
        (result.cleanupErrors ??= []).push(detail(error));
        child.releaseUnverifiedHandles();
      }
    }
    result.platformDestinationsRetired = this.destinations.size === 0;
    const removable =
      result.processesAndPipesRetired &&
      result.platformDestinationsRetired &&
      !result.cleanupErrors?.length &&
      !result.platformCleanupFailed;
    result.scratchRemoved = false;
    if (removable) {
      try {
        fs.rmSync(this.scratch, { recursive: true });
        result.scratchRemoved = true;
      } catch (error) {
        (result.cleanupErrors ??= []).push(detail(error));
      }
    }
    result.complete = result.complete && result.scratchRemoved === true;
    let payload = JSON.stringify(result, null, 2);
    for (const [dir, label] of [
      [this.scratch, "<owned-scratch>"],
      [this.checkout, "<checkout>"],
      [this.env.HOME, "<runner-home>"],
    ] as const) {
      if (dir) {
        payload = payload.replaceAll(dir, label);
      }
    }
    assert(
      Buffer.byteLength(payload) + 1 <= 128 * 1024,
      "native proof metadata exceeded artifact bound",
    );
    fs.writeFileSync(path.join(this.proofDir, "native-proof.json"), payload + "\n", { flag: "wx" });
    assert(result.scratchRemoved, "native proof cleanup is incomplete");
  }
}
