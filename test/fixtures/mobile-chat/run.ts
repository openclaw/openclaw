import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startQaMockOpenAiServer } from "../../../extensions/qa-lab/api.ts";
import { applyMockOpenAiModelConfig } from "../../../scripts/e2e/lib/fixtures/mock-openai-config.mjs";
import { runtimeProcessEntrypoints } from "../../../src/infra/runtime-process-entrypoints.ts";
import { resolveRuntimeWorkerUrl } from "../../../src/infra/runtime-worker-url.ts";
import { bindInheritedNativeProcessOwner } from "../../../src/process/supervisor/inherited-process-lineage.ts";
import { withBuiltGateway } from "../../helpers/built-gateway-proof.ts";
import { chatModel } from "./support/messages.ts";

const [platform, device, build, option] = process.argv.slice(2);
assert(option === undefined || option === "--video", "Optional flag: --video");
assert(platform === "ios" || platform === "android");
const serial =
  platform === "ios" ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i : /^emulator-\d+$/;
assert(device && serial.test(device), "Use a dedicated iOS simulator or Android emulator");
assert(build && build.endsWith(platform === "ios" ? ".app" : ".apk"), "Supply a debug app build");

process.umask(0o077);
await using home = await mkdtempDisposable(join(tmpdir(), "mobile-chat-"));
const { PATH, HOME, ANDROID_HOME } = process.env;
process.env = { PATH, HOME: home.path, TMPDIR: home.path, LANG: "en_US.UTF-8" };
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());

// The Linux supervisor needs a compiled entrypoint without the TypeScript loader.
if (process.platform === "linux") {
  bindInheritedNativeProcessOwner(
    resolveRuntimeWorkerUrl({
      ...runtimeProcessEntrypoints.serviceChildGroupAnchor,
      root: process.cwd(),
    }).href,
  );
}

await using cleanup = new AsyncDisposableStack();
const mock = await startQaMockOpenAiServer();
cleanup.defer(() => mock.stop());
const config = {
  cron: { enabled: false },
  plugins: { allow: ["openai"], slots: { memory: "none" } },
};
applyMockOpenAiModelConfig(config, {
  mockPort: new URL(mock.baseUrl).port,
  modelRef: `openai/${chatModel}`,
  utilityModelRef: "openai/mobile-utility",
});

await withBuiltGateway(
  {
    name: "mobile-chat",
    config,
    signal: abort.signal,
    startTimeoutMs: 180_000,
    env: {
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      OPENCLAW_SKIP_CHANNELS: "0",
      OPENCLAW_SKIP_PROVIDERS: "0",
      OPENAI_API_KEY: "local-synthetic-key",
    },
  },
  async (client, gateway) => {
    const { setupCode } = await client.request("device.pair.setupCode", {
      publicUrl: gateway.url,
      includeQr: false,
    });
    assert(typeof setupCode === "string" && setupCode.length > 0);
    // iOS accepts the same payload as JSON, which fits its 128-character typing limit.
    const pairingInput =
      platform === "ios" ? Buffer.from(setupCode, "base64url").toString("utf8") : setupCode;
    if (platform === "android") {
      const port = `tcp:${gateway.port}`;
      const reverse = (args: string[]) => execFileSync("adb", ["-s", device, "reverse", ...args]);
      reverse(["--no-rebind", port, port]);
      cleanup.defer(() => {
        reverse(["--remove", port]);
      });
    }

    const id = randomUUID().slice(0, 8);
    const output = join(import.meta.dirname, ".e2e");
    await mkdir(output, { recursive: true });
    await using report = await mkdtempDisposable(join(output, "private-"));
    const videoDir = join(output, `results-${id}`);
    if (option === "--video") {
      await mkdir(videoDir);
    }
    const runner = spawn(
      process.execPath,
      [
        "node_modules/e2e/dist/cli/bin.js",
        "run",
        "--target",
        platform,
        "--device",
        device,
        "--output",
        report.path,
      ],
      {
        cwd: import.meta.dirname,
        stdio: "inherit",
        signal: abort.signal,
        env: {
          ...process.env,
          HOME,
          ANDROID_HOME,
          E2E_TELEMETRY_DISABLED: "1",
          OC_PLATFORM: platform,
          OC_DEVICE: device,
          OC_BUILD: resolve(build),
          OC_RUN_ID: id,
          ...(option === "--video" ? { OC_VIDEO_DIR: videoDir } : {}),
          OC_MOCK_URL: mock.baseUrl,
          E2E_SECRET_SETUP: pairingInput,
        },
      },
    );
    const [exit] = await once(runner, "close");
    assert.equal(exit, 0, "Mobile test failed");
    if (option === "--video") {
      console.log("Recordings without the pairing code:", videoDir);
    }
  },
  { scopes: ["operator.admin", "operator.pairing"] },
);
