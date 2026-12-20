import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR,
  QA_GOOGLE_ULTRA_STATE_DIR,
} from "../../google-ultra-admission.js";
import { proveGoogleUltraOAuthTurn } from "./google-ultra.js";

const { run, tmp } = vi.hoisted(() => ({ run: vi.fn(), tmp: vi.fn() }));
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runUtf8CommandWithTimeout: run,
}));
vi.mock("openclaw/plugin-sdk/temp-path", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/temp-path")>()),
  resolvePreferredOpenClawTmpDir: tmp,
}));
vi.mock("../../node-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../node-exec.js")>()),
  resolveQaNodeExecPath: async () => "/usr/bin/node",
}));
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  run.mockReset();
  tmp.mockReset();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function setup() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "qa-ultra-test-")));
  roots.push(root);
  const state = path.join(root, "state");
  const outputDir = path.join(root, "evidence");
  const tempRoot = path.join(root, "tmp");
  await Promise.all(
    [state, outputDir, tempRoot].map((folder) => fs.mkdir(folder, { mode: 0o700 })),
  );
  tmp.mockReturnValue(tempRoot);
  vi.stubEnv(QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR, state);
  const env = {
    providerMode: "live-frontier",
    primaryModel: "google/gemini-3.5-flash-lite",
    repoRoot: process.cwd(),
    outputDir,
  };
  return { env, state, tempRoot };
}

describe.skipIf(process.platform === "win32")("QA live Ultra worker boundary", () => {
  it("uses the state in place in a scrubbed subprocess and returns just phase outcomes", async () => {
    const { env, state, tempRoot } = await setup();
    vi.stubEnv("GOOGLE_API_KEY", "synthetic-not-forwarded");
    run.mockResolvedValue({ termination: "exit", code: 0, stdout: "private-text" });
    await expect(proveGoogleUltraOAuthTurn(env, new AbortController().signal)).resolves.toEqual({
      refreshedSelectedOAuthProfile: true,
      sameProfileTextTurn: true,
    });
    const [argv, options] = run.mock.calls[0]!;
    expect(argv).toContain(path.join(env.repoRoot, "scripts/qa/google-ultra-oauth-worker.ts"));
    expect(options).toMatchObject({
      baseEnv: {},
      env: { OPENCLAW_STATE_DIR: state },
      outputCapture: "discard",
      requireProcessTreeExtinction: true,
    });
    expect(options.env).not.toHaveProperty("GOOGLE_API_KEY");
    expect(await fs.readdir(state)).toEqual([]);
    expect(await fs.readdir(tempRoot)).toEqual([]);
  });

  it("does not use an ambient operator selector without a CLI handoff", async () => {
    const { env, state } = await setup();
    vi.stubEnv(QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR, undefined);
    vi.stubEnv(QA_GOOGLE_ULTRA_STATE_DIR, state);
    await expect(proveGoogleUltraOAuthTurn(env, new AbortController().signal)).rejects.toThrow(
      "explicit local QA CLI",
    );
    expect(tmp).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("never treats worker output, timeout, or uncertain cleanup as proof", async () => {
    const { env } = await setup();
    for (const result of [
      { termination: "exit", code: 22, stdout: "private-text" },
      { termination: "timeout", code: 0 },
      { termination: "exit", code: 0, cleanup: "uncertain" },
    ]) {
      run.mockResolvedValueOnce(result);
      const proof = proveGoogleUltraOAuthTurn(env, new AbortController().signal);
      await expect(proof).rejects.toThrow(/^Google AI Ultra QA/);
      await expect(proof).rejects.not.toThrow("private-text");
    }
  });

  it("refuses state inside QA artifacts, mismatched mode/model and foreign source", async () => {
    const { env } = await setup();
    const signal = new AbortController().signal;
    vi.stubEnv(QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR, env.outputDir);
    await expect(proveGoogleUltraOAuthTurn(env, signal)).rejects.toThrow(
      "outside the checkout and QA artifacts",
    );
    await expect(
      proveGoogleUltraOAuthTurn({ ...env, primaryModel: "google/other" }, signal),
    ).rejects.toThrow("exact Gemini model");
    await expect(
      proveGoogleUltraOAuthTurn({ ...env, repoRoot: env.outputDir }, signal),
    ).rejects.toThrow("live source QA worker");
    await expect(
      proveGoogleUltraOAuthTurn({ ...env, providerMode: "mock-openai" }, signal),
    ).rejects.toThrow("live source QA worker");
    expect(run).not.toHaveBeenCalled();
  });
});
