import { Command } from "commander";
import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => new Set<string>());

vi.mock("../../pairing/setup-code.js", async (importOriginal) => {
  loaded.add("gateway setup");
  return importOriginal<typeof import("../../pairing/setup-code.js")>();
});
vi.mock("../../worker/native-runtime-model-support.js", async (importOriginal) => {
  loaded.add("model registry");
  return importOriginal<typeof import("../../worker/native-runtime-model-support.js")>();
});

it("keeps gateway setup and the model registry out of node startup without models", async () => {
  const { registerNodeCli } = await import("./register.js");
  const { registerConnectCli } = await import("../connect-cli.js");
  const program = new Command();
  registerNodeCli(program);
  registerConnectCli(program);
  expect(loaded).toEqual(new Set());

  const { snapshotNodeWorkerNativeInference } =
    await import("../../node-host/node-worker-native-inference.js");
  expect(await snapshotNodeWorkerNativeInference({}, {}, "darwin")).toBeUndefined();
  const empty = { baseUrl: "https://model.example.test", models: [] };
  const config = { models: { providers: { local: empty } } };
  expect(await snapshotNodeWorkerNativeInference(config, {}, "darwin")).toBeUndefined();
  expect(loaded).toEqual(new Set());
});
