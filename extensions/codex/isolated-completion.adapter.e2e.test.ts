import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Model } from "openclaw/plugin-sdk/llm";
import { createIsolatedCompletionBoundaryFixture } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveNodeRuntimeExecutable } from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import { createCodexAppServerAgentHarness } from "./harness.js";
import { testCodexAppServerBindingStore } from "./src/app-server/session-binding.test-helpers.js";
import { CODEX_APP_SERVER_VERSION } from "./src/app-server/version.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const dirs = useAutoCleanupTempDirTracker(afterEach);
beforeAll(async () => {
  await Promise.all([
    import("./src/app-server/isolated-completion.js"),
    import("./src/app-server/config-parsing.js"),
  ]);
});
afterEach(() => vi.unstubAllEnvs());

function unexpectedSessionBinding(): never {
  throw new Error("Isolated completion must not access session bindings");
}

async function runAdapterProof(
  access:
    | "prepared"
    | "unrestricted"
    | "restricted"
    | "lost binding"
    | "expired before native"
    | "expired after native",
  sampling?: "preferred" | "strict",
) {
  const allowed =
    (access === "prepared" && sampling === undefined) ||
    (access === "unrestricted" && sampling !== "strict");
  const root = dirs.make("isolated-adapter-proof-");
  for (const key of ["HOME", "CODEX_HOME", "OPENCLAW_STATE_DIR"]) {
    vi.stubEnv(key, root);
  }
  vi.stubEnv("OPENCLAW_QA_CODEX_APP_SERVER_VERSION", CODEX_APP_SERVER_VERSION);
  const log = path.join(root, "messages.jsonl");
  vi.stubEnv("OPENCLAW_QA_CODEX_AUTH_APP_SERVER_LOG", log);
  const platform: Model<"openai-responses"> = {
    provider: "openai",
    id: "gpt-test",
    name: "Test",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 4096,
  };
  const subscription: Model<"openai-chatgpt-responses"> = {
    ...platform,
    api: "openai-chatgpt-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
  };
  const config = {};
  const node = resolveNodeRuntimeExecutable();
  assert(node, "The Codex adapter fixture requires a Node runtime");
  const harness = createCodexAppServerAgentHarness({
    bindingStore: new Proxy(testCodexAppServerBindingStore, { get: unexpectedSessionBinding }),
    pluginConfig: {
      appServer: {
        command: node,
        args: [
          path.join(repo, "test/e2e/qa-lab/runtime/codex-isolated-app-server.fixture.mjs"),
          "app-server",
        ],
        transport: "stdio",
        homeScope: "agent",
      },
    },
  });
  const caller = new AbortController();
  const native = harness.runIsolatedCompletionV2;
  assert(native, "The real adapter must support bounded inference");
  const retire = () => caller.abort(new Error("Scoped caller retired"));
  const fixture = await createIsolatedCompletionBoundaryFixture({
    config,
    root,
    operatorProfileId:
      access === "unrestricted" || access === "restricted" ? "adapter-operator" : undefined,
    missingOperatorBinding: access === "lost binding",
    callerSignal: access.startsWith("expired") ? caller.signal : undefined,
    operatorModelAllowlist: access === "restricted" ? ["openai/gpt-test"] : undefined,
    catalog: { entries: [platform], routeVariants: [platform, subscription] },
    authStore: {
      version: 1,
      profiles: {
        "openai:allowed": {
          type: "oauth",
          provider: "openai",
          access: "synthetic-allowed-access",
          refresh: "synthetic-allowed-refresh",
          expires: 4102444800000,
          accountId: "synthetic-allowed-account",
        },
      },
    },
    harness: access.startsWith("expired")
      ? {
          ...harness,
          async runIsolatedCompletionV2(request) {
            if (access === "expired before native") {
              retire();
            }
            const result = await native(request);
            if (access === "expired after native") {
              retire();
            }
            return result;
          },
        }
      : harness,
    async resolveModel(call) {
      return call === 1 ? platform : subscription;
    },
  });
  try {
    const completion = fixture.run({
      config,
      provider: "openai",
      model: "gpt-test",
      systemPrompt: "Return text.",
      prompt: "Do the task.",
      agentHarnessRuntimeOverride: "codex",
      agentDir: root,
      workspaceDir: root,
      timeoutMs: 20000,
      ...(sampling ? { streamParams: { maxTokens: 300, temperature: 0 } } : {}),
      ...(sampling === "preferred" ? { streamParamsMode: "preferred" as const } : {}),
      authProfileId: "openai:allowed",
    });
    if (allowed) {
      expect((await completion).text).toBe("Completed as synthetic-allowed-account");
    } else {
      await expect(completion).rejects.toThrow(
        access.startsWith("expired")
          ? "Scoped caller retired"
          : access === "lost binding"
            ? "lost its caller binding"
            : "requires an owned inference relay",
      );
    }
  } finally {
    await harness.dispose?.();
  }
  if (access === "lost binding" || access === "expired before native") {
    expect(fs.existsSync(log)).toBe(false);
    return;
  }
  const messages: Array<{ method?: string; params?: unknown }> = fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const logins = messages.filter((message) => message.method === "account/login/start");
  expect(logins).toHaveLength(1);
  expect(logins[0]?.params).toMatchObject({
    type: "chatgptAuthTokens",
    accessToken: "synthetic-allowed-access",
    chatgptAccountId: "synthetic-allowed-account",
  });
  const login = messages.findIndex(({ method }) => method === "account/login/start");
  const account = messages.findIndex(
    ({ method }, index) => index > login && method === "account/read",
  );
  expect(account).toBeGreaterThan(login);
  const thread = messages.findIndex(({ method }) => method === "thread/start");
  const turn = messages.findIndex(({ method }) => method === "turn/start");
  if (allowed || access === "expired after native") {
    expect(thread).toBeGreaterThan(account);
    expect(turn).toBeGreaterThan(thread);
  } else {
    expect(thread).toBe(-1);
    expect(turn).toBe(-1);
  }
}

it("preserves the selected account through the real Codex adapter without limits or an operator", () =>
  runAdapterProof("prepared"));
it("uses native defaults on the operator-admitted preferred route", () =>
  runAdapterProof("unrestricted", "preferred"));
it("refuses unrelayed advisory sampling without an admitted operator", () =>
  runAdapterProof("prepared", "preferred"));
it("does not omit strict sampling limits for an admitted operator", () =>
  runAdapterProof("unrestricted", "strict"));
it("keeps a relay mandatory for a restricted operator even without limits", () =>
  runAdapterProof("restricted"));

it("does not reinterpret a lost operator binding as a prepared no-limit request", () =>
  runAdapterProof("lost binding"));

it.each(["expired before native", "expired after native"] as const)(
  "retains the independent no-limit caller lifetime: %s",
  (timing) => runAdapterProof(timing),
);
