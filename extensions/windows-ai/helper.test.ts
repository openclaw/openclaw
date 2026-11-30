import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { createWindowsAiHelper, type WindowsAiHelper } from "./helper.js";

const FIXTURE = fileURLToPath(new URL("./test-fixtures/fake-helper.mjs", import.meta.url));
const ACQUISITION_FLAG = "--allow-execution-provider-acquisition";
const helpers: WindowsAiHelper[] = [];

function launch(mode = "ok", generationAllowed = true) {
  const helper = createWindowsAiHelper({
    argv: [process.execPath, FIXTURE, mode, ...(generationAllowed ? [ACQUISITION_FLAG] : [])],
    generationAllowed,
  });
  helpers.push(helper);
  return helper;
}

async function echo(helper: WindowsAiHelper, prompt = "hello", extra = {}) {
  return JSON.parse(await helper.generate({ prompt, ...extra })) as {
    pid: number;
    request: Record<string, unknown>;
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.allSettled(helpers.splice(0).map((helper) => helper.stop()));
});

it("sends only declared v1 fields and serializes requests on one warm process", async () => {
  const helper = launch();
  const [first, second] = await Promise.all([
    echo(helper, "slow", { system: "", temperature: 0.2 }),
    echo(helper, "slow"),
  ]);
  expect(first.request).toEqual({
    v: 1,
    id: "1",
    op: "generate",
    prompt: "slow",
    system: "",
    temperature: 0.2,
    deadlineMs: 120_000,
  });
  expect(second.request).toEqual({
    v: 1,
    id: "2",
    op: "generate",
    prompt: "slow",
    deadlineMs: 120_000,
  });
  expect(second.pid).toBe(first.pid);
  await expect(helper.status()).resolves.toMatchObject({
    framework: { aionInstructPreview: { state: "present" } },
    generation: { enabled: true },
    busy: false,
    npuReadiness: "unknown",
  });
});

it("reports the generation gate without retiring the helper", async () => {
  const helper = launch("ok", false);
  await expect(helper.generate({ prompt: "hello" })).rejects.toMatchObject({
    outcome: "generation_disabled",
    message: expect.stringContaining("allowExecutionProviderAcquisition"),
  });
  await expect(helper.status()).resolves.toMatchObject({ generation: { enabled: false } });
});

it.each([
  ["timeout", "timeout", /outcome is unknown, so OpenClaw stopped the helper process/],
  ["crash", undefined, /exited with code 3: native callback faulted/],
])(
  "stops the owned process after a %s and starts fresh next time",
  async (prompt, outcome, message) => {
    const helper = launch();
    const { pid } = await echo(helper);
    await expect(helper.generate({ prompt })).rejects.toMatchObject({
      outcome,
      message: expect.stringMatching(message),
    });
    expect(alive(pid)).toBe(false);
    const next = await echo(helper);
    expect(next.pid).not.toBe(pid);
  },
);

it("terminates in-flight native work when the caller aborts", async () => {
  const helper = launch();
  const { pid } = await echo(helper);
  const abort = new AbortController();
  const pending = helper.generate({ prompt: "hang" }, { signal: abort.signal });
  setTimeout(() => abort.abort(new Error("caller gave up")), 50);
  await expect(pending).rejects.toThrow("caller gave up");
  expect(alive(pid)).toBe(false);
  expect((await echo(helper)).pid).not.toBe(pid);
});

it("rejects cancelled waiting callers without waiting for or stopping the active helper", async () => {
  const helper = launch();
  const { pid } = await echo(helper);
  const active = new AbortController();
  const hung = helper.generate({ prompt: "hang" }, { signal: active.signal });
  const hungSettled = expect(hung).rejects.toThrow("cleanup");
  await expect(
    helper.status({ signal: AbortSignal.abort(new Error("already cancelled")) }),
  ).rejects.toThrow("already cancelled");
  const queued = new AbortController();
  const waiting = helper.status({ signal: queued.signal });
  queued.abort(new Error("gave up waiting"));
  await expect(waiting).rejects.toThrow("gave up waiting");
  expect(alive(pid)).toBe(true);
  active.abort(new Error("cleanup"));
  await hungSettled;
});

it("rejects oversized requests before writing them", async () => {
  const helper = launch();
  const { pid } = await echo(helper);
  await expect(helper.generate({ prompt: "x".repeat(5_000) })).rejects.toThrow(
    /characters; the helper accepts at most 4096/,
  );
  expect((await echo(helper)).pid).toBe(pid);
});

it.each([
  ["exit64", /rejected its launch arguments \(exit 64\).*unknown argument/],
  ["bad-hello", /did not start with a protocol v1 hello/],
  ["lying-hello", /reports generationEnabled false, but OpenClaw launched it with/],
])("fails startup explicitly for %s", async (mode, message) => {
  await expect(launch(mode).status()).rejects.toThrow(message);
});

it("bounds a helper that never says hello by the caller deadline", async () => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(new Error("deadline")), 50);
  await expect(launch("silent").status({ signal: abort.signal })).rejects.toThrow("deadline");
});

it("stops the helper and refuses later work", async () => {
  const helper = launch();
  const { pid } = await echo(helper);
  await helper.stop();
  expect(alive(pid)).toBe(false);
  await expect(helper.generate({ prompt: "hello" })).rejects.toThrow(/shutting down/);
});
