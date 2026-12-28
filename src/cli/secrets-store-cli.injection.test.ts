import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { registerSecretsCli } from "./secrets-cli.js";

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  return createCliRuntimeMock(vi);
});

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.defaultRuntime,
}));
vi.mock("./one-shot-exit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./one-shot-exit.js")>()),
  exitCliAfterOutput: (runtime: typeof mocks.defaultRuntime, exitCode: number) =>
    runtime.exit(exitCode),
}));
// mock-isolation: These policy tests use the offline branch; owner routing has its own boundary suite.
vi.mock("./local-state-owner.js", () => import("./secrets-store-cli.test-support.js"));

const store = await import("../secrets/store/secret-store.js");
const tempDirs = createTempDirTracker();
let root: string;

beforeEach(() => {
  root = tempDirs.make("openclaw-store-injection-cli-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  mocks.runtimeLogs.length = 0;
  mocks.runtimeErrors.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

async function run(...args: string[]) {
  mocks.runtimeLogs.length = 0;
  const program = new Command().exitOverride();
  registerSecretsCli(program);
  await program.parseAsync(["secrets", "store", ...args], { from: "user" });
  return [...mocks.runtimeLogs];
}

async function entry(name: string) {
  const entries = await store.listSecretStoreEntries({ scope: { kind: "team" } });
  return entries.find((candidate) => candidate.name === name);
}

function file(name: string, value: string) {
  const filePath = path.join(root, name);
  fs.writeFileSync(filePath, value);
  return filePath;
}

it("creates entries on request and says how to inject them everywhere", async () => {
  expect(await run("set", "SERVICE_MODE", "--value", "a")).toEqual([
    "Stored SERVICE_MODE (env).",
    "Commands get SERVICE_MODE when they name it. To give it to every command: openclaw secrets store set SERVICE_MODE --inject always",
  ]);
  expect(await run("list")).toEqual(["SERVICE_MODE [env] = a; on request"]);
  expect(await run("set", "SERVICE_MODE", "--inject", "always", "--dry-run")).toEqual([
    "Would update injection for SERVICE_MODE.",
  ]);
  expect((await entry("SERVICE_MODE"))?.injection).toBe("on-request");
  expect(await run("set", "SERVICE_MODE", "--inject", "always")).toEqual([
    "Every Gateway command now gets SERVICE_MODE.",
  ]);
  expect(await run("set", "SERVICE_MODE", "--value", "b")).toEqual(["Stored SERVICE_MODE (env)."]);
  expect(await entry("SERVICE_MODE")).toMatchObject({ injection: "always", valuePreview: "b" });
  expect(await run("list")).toEqual(["SERVICE_MODE [env] = b"]);
});

it("changes hosts and injection of a secret without reading a value", async () => {
  await run("set", "SERVICE_API_KEY", "--value-file", file("key", "sk-test"));
  const hostsOnlyWrite = vi.spyOn(store, "updateSecretStoreAllowedHosts");
  expect(
    await run("set", "SERVICE_API_KEY", "--allow-host", "api.example.test", "--inject", "always"),
  ).toEqual([
    "Allowed SERVICE_API_KEY for api.example.test.",
    "Every Gateway command now gets SERVICE_API_KEY.",
  ]);
  expect(await entry("SERVICE_API_KEY")).toMatchObject({
    injection: "always",
    allowedHosts: ["api.example.test"],
  });
  // Both went in one write, not a hosts write followed by an injection write.
  expect(hostsOnlyWrite).not.toHaveBeenCalled();
  expect(await run("set", "SERVICE_API_KEY", "--inject", "on-request")).toEqual([
    "Commands now get SERVICE_API_KEY only when they name it.",
  ]);
});

it("applies --inject to imported entries and rejects other values", async () => {
  await run(
    "import",
    "--from",
    file("values.env", "A_MODE=1\nB_MODE=2\n"),
    "--yes",
    "--inject",
    "always",
  );
  expect((await entry("A_MODE"))?.injection).toBe("always");
  expect((await entry("B_MODE"))?.injection).toBe("always");
  await expect(run("set", "A_MODE", "--inject", "sometimes")).rejects.toThrow("__exit__:2");
  expect(mocks.runtimeErrors.join("\n")).toContain('use "always" or "on-request"');
});
