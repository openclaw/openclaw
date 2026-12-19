import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestWizardPrompter } from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/provider-auth";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { runVibeLogin } from "./vibe-login.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

async function fixture() {
  const dir = directories.make("vibe-login-");
  const binaryPath = join(dir, "fake-vibe");
  await writeFile(
    binaryPath,
    `#!${process.execPath}
const lines = require("node:readline").createInterface({input:process.stdin});
let polled = false;
lines.on("line", line => {
  const {id,method,params} = JSON.parse(line);
  if (!id) return;
  if (process.env.VIBE_TOKEN_STORE !== "file" || process.env.VIBE_HOME !== process.cwd() || process.env.MISTRAL_API_KEY) process.exit(1);
  let result;
  if (method === "initialize" && params.clientInfo.entrypoint === "programmatic") result={protocolVersion:1,cliAuthMechanism:"oidc"};
  if (method === "config/read") result={config:{models:polled ? [{alias:"mistral-large-4-0",source:"local"}] : [
    {alias:"mistral-large-4-0",source:"catalog",requires:{kind:"higher_plan"}},
    {alias:"mistral-5-0-nano",source:"catalog",requires:null,missingApiKey:null}
  ]}};
  if (method === "setup/oidc-start" && params.flow === "device") result={attemptId:"a",flow:"device"};
  if (method === "setup/oidc-poll" && params.attemptId === "a") {
    result = polled ? {status:"completed",cliAuthMechanism:"oidc"} : {status:"waiting",verificationUri:process.env.URL,userCode:"TEST-CODE"};
    polled=true;
  }
  console.log(JSON.stringify({id,result}));
});`,
    { mode: 0o700 },
  );
  const env = { OPENCLAW_STATE_DIR: dir, URL: "https://auth.mistral.ai/device" };
  const ctx: ProviderAuthContext = {
    env,
    config: { plugins: { entries: { vibe: { config: { binaryPath } } } } },
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    prompter: createTestWizardPrompter({ deviceCode: vi.fn() }),
    isRemote: true,
    openUrl: vi.fn(),
    oauth: { createVpsAwareHandlers: vi.fn() },
  };
  return { ctx, env };
}

it("selects a signed-in Vibe model instead of the login process's local fallback", async () => {
  const { ctx, env } = await fixture();
  expect(await runVibeLogin(ctx)).toMatchObject({
    profiles: [],
    agentRuntimeId: "vibe",
    defaultModel: "mistral/mistral-5-0-nano",
    configPatch: { plugins: { entries: { vibe: { enabled: true } } } },
  });
  expect(ctx.prompter.deviceCode).toHaveBeenCalledWith({
    title: "Authorize Mistral Vibe",
    code: "TEST-CODE",
  });
  expect(ctx.openUrl).toHaveBeenCalledWith(env.URL);
});

it("refuses an unexpected verification domain before displaying the code", async () => {
  const { ctx, env } = await fixture();
  env.URL = "https://auth.mistral.ai.invalid/device";
  await expect(runVibeLogin(ctx)).rejects.toThrow("unexpected sign-in URL");
  expect(ctx.openUrl).not.toHaveBeenCalled();
  expect(ctx.prompter.deviceCode).not.toHaveBeenCalled();
});

it("does not claim a connection after cancellation", async () => {
  const { ctx } = await fixture();
  const controller = new AbortController();
  await expect(
    runVibeLogin({ ...ctx, signal: controller.signal, openUrl: async () => controller.abort() }),
  ).rejects.toThrow();
});

it("does not connect a subscription under a Gateway API key", async () => {
  const { ctx, env } = await fixture();
  await expect(runVibeLogin({ ...ctx, env: { ...env, MISTRAL_API_KEY: "test" } })).rejects.toThrow(
    "MISTRAL_API_KEY",
  );
});
