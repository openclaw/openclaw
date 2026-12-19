import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { ProviderAuthContext, ProviderAuthResult } from "openclaw/plugin-sdk/provider-auth";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export async function runVibeLogin(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  const parent = ctx.env ?? process.env;
  if (parent.MISTRAL_API_KEY?.trim()) {
    throw new Error(
      "MISTRAL_API_KEY takes priority over Vibe sign-in. Remove it from the Gateway environment before connecting Vibe.",
    );
  }
  const home = join(resolveStateDir(parent), "vibe", "login");
  const pluginConfig = ctx.config.plugins?.entries?.vibe?.config;
  const binary =
    isRecord(pluginConfig) && typeof pluginConfig.binaryPath === "string"
      ? pluginConfig.binaryPath
      : "vibe-app-server";
  const timeout = AbortSignal.timeout(10 * 60_000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  function check() {
    signal.throwIfAborted();
    ctx.assertCurrent?.();
  }
  check();
  await mkdir(home, { recursive: true, mode: 0o700 });
  check();

  type Request = (method: string, params: object) => Promise<Record<string, unknown>>;
  async function withServer<T>(
    run: (request: Request, init: Record<string, unknown>) => Promise<T>,
  ) {
    check();
    const child = spawn(binary, [], {
      cwd: home,
      env: {
        ...parent,
        VIBE_HOME: home,
        VIBE_TOKEN_STORE: "file",
        VIBE_ENABLE_AUTO_UPDATE: "false",
        VIBE_ENABLE_CONNECTORS: "false",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const reader = createInterface({ input: child.stdout });
    const lines = reader[Symbol.asyncIterator]();
    const close = () => {
      reader.close();
      child.kill("SIGKILL");
    };
    child.on("error", close);
    child.stdin.on("error", close);
    signal.addEventListener("abort", close, { once: true });
    let id = 0;
    async function request(method: string, params: object) {
      check();
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      while (true) {
        const line = await lines.next();
        check();
        if (line.done) {
          throw new Error(
            "Vibe stopped during sign-in. Check that vibe-app-server is installed on the Gateway.",
          );
        }
        const frame: unknown = JSON.parse(line.value);
        if (!isRecord(frame) || frame.id !== id) {
          continue;
        }
        if (!isRecord(frame.result)) {
          throw new Error(
            "Vibe could not complete browser sign-in. Check device login support and try again.",
          );
        }
        return frame.result;
      }
    }
    try {
      const init = await request("initialize", {
        clientInfo: { name: "openclaw", version: "1", entrypoint: "programmatic" },
        capabilities: {},
      });
      if (init.protocolVersion !== 1) {
        throw new Error("Vibe sign-in requires app-server protocol 1.");
      }
      child.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n');
      return await run(request, init);
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  }
  await withServer(async (request) => {
    const { attemptId, flow } = await request("setup/oidc-start", { flow: "device" });
    if (typeof attemptId !== "string" || flow !== "device") {
      throw new Error("Vibe did not start device sign-in.");
    }
    let presented = false;
    while (true) {
      const result = await request("setup/oidc-poll", { attemptId });
      if (result.status === "completed" && presented && result.cliAuthMechanism === "oidc") {
        return;
      }
      if (result.status !== "waiting" && result.status !== "exchanging") {
        throw new Error("Mistral Vibe sign-in did not complete. Start sign-in again.");
      }
      if (!presented && typeof result.userCode === "string" && result.userCode) {
        const url = new URL(String(result.verificationUriComplete ?? result.verificationUri));
        if (url.origin !== "https://auth.mistral.ai" || url.username || url.password) {
          throw new Error("Vibe returned an unexpected sign-in URL.");
        }
        const title = "Authorize Mistral Vibe";
        if (ctx.prompter.deviceCode) {
          await ctx.prompter.deviceCode({ title, code: result.userCode });
        } else {
          await ctx.prompter.note(`Confirm code ${result.userCode} in your browser.`, title);
        }
        check();
        await ctx.openUrl(url.href);
        presented = true;
      }
      await delay(500, undefined, { signal });
    }
  });
  return withServer(async (request, init) => {
    if (init.cliAuthMechanism !== "oidc") {
      throw new Error("Vibe did not retain the browser sign-in. Start sign-in again.");
    }
    const { config } = await request("config/read", {});
    const model =
      isRecord(config) && Array.isArray(config.models)
        ? config.models.find(
            (entry: unknown) =>
              isRecord(entry) &&
              (entry.source === "catalog" || entry.source === "admin") &&
              !entry.requires &&
              !entry.missingApiKey &&
              typeof entry.alias === "string" &&
              entry.alias.startsWith("mistral-"),
          )
        : undefined;
    if (!isRecord(model) || typeof model.alias !== "string") {
      throw new Error("No Mistral model is available on this Vibe plan.");
    }
    return {
      profiles: [],
      defaultModel: `mistral/${model.alias}`,
      agentRuntimeId: "vibe",
      configPatch: { plugins: { entries: { vibe: { enabled: true } } } },
    };
  });
}
