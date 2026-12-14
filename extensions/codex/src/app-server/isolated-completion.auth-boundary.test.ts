import { hash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexModel, threadStartResult } from "./bounded-turn.test-harness.js";
import { CodexAppServerClient } from "./client.js";
import { turnStartResult } from "./codex-app-server.test-fixtures.js";
import type { CodexAppServerStartOptions, CodexPluginConfig } from "./config.js";
import { runCodexIsolatedCompletion } from "./isolated-completion.js";
import { isolatedParams, type IsolatedParams } from "./isolated-completion.params-test-support.js";
import { setManagedCodexPluginRoot } from "./managed-binary.js";
import { resetSharedCodexAppServerClientForTests } from "./shared-client.test-support.js";
import { createClientHarness, stubCodexInferenceTransportEnv } from "./test-support.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

const nativeAccount = "native-account-a";
const profileAccount = "stored-account-b";
const profileMember = "stored-member-b";
function fixtureToken(claims: Record<string, unknown>) {
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
}
const profileAccess = fixtureToken({
  "https://api.openai.com/auth": { chatgpt_user_id: profileMember },
});
const storedProfile = (access = profileAccess) => ({
  version: 1,
  profiles: {
    "openai:stored-b": {
      type: "oauth" as const,
      provider: "openai",
      access,
      refresh: "synthetic-stored-b-refresh",
      expires: 4_102_444_800_000,
      accountId: profileAccount,
    },
  },
});

const createParams = (
  agentDir: string,
  forwardProfile = false,
  access = profileAccess,
): IsolatedParams => ({
  ...isolatedParams(
    storedProfile(access),
    forwardProfile ? "openai:stored-b" : undefined,
    agentDir,
    agentDir,
  ),
  assertNativeInferenceAllowedWithoutRelay: vi.fn(),
});

function createNativeBoundary(
  accountType = "chatgpt",
  respectSystemProxy = false,
  change?:
    | "replace at login"
    | "replace after account read"
    | "replace at thread start"
    | "unrelated thread model"
    | "other origin",
  scenario?: {
    reportedHome?: string;
    reportedMember?: (attempt: number, notified: boolean) => string | null | undefined;
    onSchemaRejection?: () => void;
    notification?: {
      at: "model/list" | "thread/start" | "turn/start";
      state:
        | "ready"
        | "member"
        | "workspace"
        | "origin"
        | "provider"
        | "logout"
        | "wrong mode"
        | "no member";
    };
    retry?:
      | "stable"
      | "stable direct"
      | "unknown account"
      | "blank account id"
      | "unknown member"
      | "changed member"
      | "unverified origin"
      | "changed home"
      | "changed wire model"
      | "changed provider"
      | "changed account"
      | "lost relay";
  },
) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const inferenceAccounts: string[] = [];
  let account = nativeAccount;
  let startedOptions: Partial<CodexAppServerStartOptions> | undefined;
  let attempt = 0;
  let loginUpdatePending = false;
  let notified = false;
  const harnessOptions = {
    onWrite(line, send) {
      const request = JSON.parse(line) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      calls.push({ method: request.method, params: request.params });
      if (request.id === undefined) {
        return;
      }
      const respond = (result: unknown) => send({ id: request.id, result });
      const notifyAccountUpdate = () =>
        send({
          method: "account/updated",
          params: {
            authMode: accountType === "apiKey" ? "apiKey" : "chatgptAuthTokens",
            planType: accountType === "apiKey" ? null : "plus",
          },
        });
      if (loginUpdatePending) {
        loginUpdatePending = false;
        notifyAccountUpdate();
      }
      if (request.method === "account/login/start") {
        if (request.params?.type === "chatgptAuthTokens") {
          account = String(request.params.chatgptAccountId);
        }
        respond({ type: request.params?.type });
        if (
          change === "replace at login" ||
          (attempt > 1 && scenario?.retry === "changed account")
        ) {
          account = "replacement-account";
        }
        loginUpdatePending = true;
        return;
      }
      if (!notified && scenario?.notification?.at === request.method) {
        notified = true;
        const state = scenario.notification.state;
        if (state === "workspace") {
          account = "other-workspace";
        }
        send({
          method: "account/updated",
          params: {
            authMode: state === "wrong mode" ? "apiKey" : state === "logout" ? null : "chatgpt",
            planType: "plus",
            reason: state === "logout" ? null : "workspaceRoutingReady",
          },
        });
      }
      if (request.method === "thread/start" && change === "replace at thread start") {
        account = "replacement-account";
        notifyAccountUpdate();
      }
      if (scenario?.retry && request.method === "turn/start" && request.params?.outputSchema) {
        scenario.onSchemaRejection?.();
        send({
          id: request.id,
          error: {
            code: -32602,
            message: JSON.stringify({
              code: "invalid_json_schema",
              param: "text.format.schema",
            }),
          },
        });
        return;
      }
      if (request.method === "turn/start") {
        inferenceAccounts.push(account);
        respond(turnStartResult("turn-boundary"));
        queueMicrotask(() =>
          send({
            method: "turn/completed",
            params: {
              threadId: "thread-finalizer",
              turn: {
                ...turnStartResult("turn-boundary", "completed").turn,
                items: [
                  { id: "answer", type: "agentMessage", text: `Garden Planning (${account})` },
                ],
              },
            },
          }),
        );
        return;
      }
      const cwd = (request.params?.cwds as string[] | undefined)?.[0];
      const wireModel =
        attempt > 1 && scenario?.retry === "changed wire model"
          ? "other-wire-model"
          : "native-model";
      const replies: Record<string, unknown> = {
        initialize: {
          userAgent: `codex-cli/${CODEX_APP_SERVER_VERSION}`,
          codexHome:
            attempt > 1 && scenario?.retry === "changed home"
              ? "/other-codex-home"
              : scenario?.reportedHome,
        },
        "account/read": {
          account: { type: accountType, email: null, planType: "plus" },
          userId: scenario?.reportedMember
            ? scenario.reportedMember(attempt, notified)
            : startedOptions?.args?.includes("proxy")
              ? profileMember
              : startedOptions?.homeScope === "user"
                ? "native-member"
                : null,
          requiresOpenaiAuth: true,
          ...(scenario?.notification ||
          startedOptions?.args?.includes("proxy") ||
          change === "other origin" ||
          scenario?.retry === "changed account" ||
          (startedOptions?.homeScope === "user" &&
            scenario?.retry &&
            scenario.retry !== "unknown account")
            ? {
                workspaceRouting: {
                  chatgptAccountId: scenario?.retry === "blank account id" ? " " : account,
                  backendOrigin:
                    change === "other origin" ||
                    scenario?.retry === "unverified origin" ||
                    (notified && scenario?.notification?.state === "origin")
                      ? "https://other.invalid"
                      : "https://chatgpt.com",
                  accountRoutingOverride: "NO_CONSTRAINT",
                },
              }
            : {}),
        },
        "model/list": { data: [codexModel(wireModel, "gpt-5.4")], nextCursor: null },
        get "config/read"() {
          const name = {
            type: "user",
            file: path.join(
              scenario?.reportedHome ?? startedOptions!.env!.CODEX_HOME!,
              "config.toml",
            ),
          };
          return {
            config: {
              mcp_servers: {},
              ...(notified && scenario?.notification?.state === "provider"
                ? { model_provider: "different" }
                : {}),
              features: {
                hooks: true,
                plugins: false,
                respect_system_proxy:
                  respectSystemProxy || (attempt > 1 && scenario?.retry === "lost relay"),
              },
              project_root_markers: [],
            },
            layers: [{ name, config: {} }],
          };
        },
        "hooks/list": { data: [{ cwd, hooks: [], warnings: [], errors: [] }] },
        "configRequirements/read": { requirements: null },
        "thread/start": threadStartResult(
          change === "unrelated thread model" ? "other" : scenario?.retry ? wireModel : "gpt-5.4",
          attempt > 1 && scenario?.retry === "changed provider"
            ? "other-provider"
            : typeof request.params?.modelProvider === "string"
              ? request.params.modelProvider
              : "openai",
        ),
        "mcpServerStatus/list": { data: [], nextCursor: null },
      };
      if (Object.hasOwn(replies, request.method)) {
        respond(replies[request.method]);
        if (request.method === "account/read" && change === "replace after account read") {
          account = "replacement-account";
          notifyAccountUpdate();
        }
      } else {
        send({ id: request.id, error: { code: -32601, message: request.method } });
      }
    },
  } satisfies NonNullable<Parameters<typeof createClientHarness>[0]>;
  let harness = createClientHarness(harnessOptions);
  const start = vi.spyOn(CodexAppServerClient, "start").mockImplementation(async (options) => {
    if (attempt++ > 0) {
      harness = createClientHarness(harnessOptions);
      account = scenario?.retry === "changed account" ? "replacement-account" : nativeAccount;
    }
    startedOptions = options;
    return harness.client;
  });
  return {
    calls,
    inferenceAccounts,
    start,
    get client() {
      return harness.client;
    },
  };
}

function createPluginConfig(root: string, homeScope: "user" | "agent", proxy = false) {
  vi.stubEnv("CODEX_HOME", path.join(root, "configured-home"));
  return {
    appServer: {
      command: path.join(root, "synthetic-codex"),
      args: proxy
        ? ["app-server", "proxy", "--sock", path.join(root, "configured-daemon.sock")]
        : ["app-server", "--listen", "stdio://"],
      transport: "stdio",
      homeScope,
    },
  } satisfies CodexPluginConfig;
}

function selectManagedBinary(root: string) {
  stubCodexInferenceTransportEnv();
  setManagedCodexPluginRoot(path.resolve("extensions/codex"));
  vi.stubEnv("PATH", root);
  vi.stubEnv("OPENCLAW_CODEX_APP_SERVER_BIN", undefined);
}

function readStart(boundary: ReturnType<typeof createNativeBoundary>) {
  expect(boundary.start).toHaveBeenCalledTimes(1);
  const options = boundary.start.mock.calls[0]![0];
  expect(options).toBeDefined();
  return options!;
}

describe("isolated completion account and daemon ownership", () => {
  afterEach(() => {
    resetSharedCodexAppServerClientForTests();
    setManagedCodexPluginRoot(undefined);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["chatgpt", "apiKey", "identity-only-profile"])(
    "keeps native %s authoritative over stored profile B",
    async (mode) => {
      const accountType = mode === "identity-only-profile" ? "chatgpt" : mode;
      await withTempDir("codex-isolated-auth-", async (root) => {
        const boundary = createNativeBoundary(accountType);
        const pluginConfig = createPluginConfig(root, "user");
        const params = createParams(root);
        if (mode === "identity-only-profile" && params.authorization.owner === "harness") {
          const credential = storedProfile().profiles["openai:stored-b"];
          params.authorization.authProfileStore = {
            version: 1,
            profiles: {
              "openai:stored-b": {
                ...credential,
                authFlow: "chatgpt-identity",
              },
            },
          };
        }
        const pending = runCodexIsolatedCompletion(params, { pluginConfig });
        if (accountType === "apiKey") {
          await expect(pending).rejects.toThrow("requires ChatGPT auth in the native Codex home");
        } else {
          expect((await pending).assistant.content).toEqual([
            { type: "text", text: `Garden Planning (${nativeAccount})` },
          ]);
          expect(boundary.calls.some((call) => call.method === "account/read")).toBe(true);
          expect(JSON.stringify(boundary.calls)).not.toContain(profileAccess);
          expect(readStart(boundary)).toMatchObject(pluginConfig.appServer);
        }
        expect(boundary.calls.filter((call) => call.method === "account/login/start")).toEqual([]);
        expect(boundary.inferenceAccounts).toEqual(
          accountType === "chatgpt" ? [nativeAccount] : [],
        );
      });
    },
  );

  it.each([
    ["managed", "model/list", "ready"],
    ["managed", "turn/start", "ready"],
    ["managed relay", "model/list", "ready"],
    ["managed", "model/list", "workspace"],
    ["managed", "model/list", "no member"],
    ["managed", "thread/start", "origin"],
    ["managed", "thread/start", "provider"],
    ["managed", "thread/start", "wrong mode"],
    ["managed", "turn/start", "member"],
    ["managed", "turn/start", "logout"],
    ["configured", "model/list", "ready"],
  ] as const)("checks %s routing on %s: %s", async (source, at, state) => {
    await withTempDir("codex-routing-ready-", async (root) => {
      selectManagedBinary(root);
      const home = path.join(root, "configured-home");
      vi.stubEnv("CODEX_HOME", home);
      const pluginConfig =
        source === "configured"
          ? createPluginConfig(root, "user")
          : { appServer: { homeScope: "user" as const } };
      const boundary = createNativeBoundary("chatgpt", source !== "managed relay", undefined, {
        reportedHome: home,
        notification: { at, state },
        reportedMember: (_attempt, notified) =>
          state === "no member"
            ? null
            : notified && state === "member"
              ? "other-member"
              : "native-member",
      });
      const revision = boundary.client.getModelCatalogRevision();
      const pending = runCodexIsolatedCompletion(createParams(root), { pluginConfig });
      const allowed = source !== "configured" && state === "ready";
      if (allowed) {
        await expect(pending).resolves.toMatchObject({
          assistant: { content: [{ text: `Garden Planning (${nativeAccount})` }] },
        });
      } else {
        await expect(pending).rejects.toThrow(/account or configuration changed/u);
      }
      expect(boundary.client.getModelCatalogRevision()).toBe(revision + 1);
      expect(boundary.inferenceAccounts).toEqual(
        allowed || at === "turn/start" ? [nativeAccount] : [],
      );
      if (!allowed && at === "model/list") {
        expect(boundary.calls.some(({ method }) => method === "thread/start")).toBe(false);
      }
    });
  });

  it.each([
    ["configured command", 300],
    ["managed with system proxy", 4_096],
    ["eligible managed", 4_096],
    ["managed with changed account", 4_096],
    ["managed with changed account after read", 4_096],
  ] as const)(
    "uses the selected account for preferred subscription sampling: %s (budget %i)",
    async (route, maxTokens) => {
      await withTempDir("codex-utility-sampling-", async (root) => {
        const boundary = createNativeBoundary(
          "chatgpt",
          route.startsWith("managed with"),
          route === "managed with changed account"
            ? "replace at thread start"
            : route === "managed with changed account after read"
              ? "replace after account read"
              : undefined,
        );
        const configured = route === "configured command";
        const pluginConfig = configured ? createPluginConfig(root, "user") : {};
        if (!configured) {
          selectManagedBinary(root);
        } else {
          stubCodexInferenceTransportEnv();
        }
        const params = {
          ...createParams(root, !configured),
          modelId: "requested-alias",
          ...(route === "eligible managed"
            ? { assertNativeInferenceAllowedWithoutRelay: undefined }
            : {}),
          streamParams: { maxTokens, temperature: 0.2 },
          streamParamsMode: "preferred" as const,
        };
        const pending = runCodexIsolatedCompletion(params, { pluginConfig });
        if (route.startsWith("managed with changed account")) {
          await expect(pending).rejects.toThrow("account or configuration changed");
          const login = boundary.calls.find(({ method }) => method === "account/login/start");
          expect(login?.params).toMatchObject({ chatgptAccountId: profileAccount });
          if (route === "managed with changed account after read") {
            expect(boundary.calls.some(({ method }) => method === "model/list")).toBe(false);
          }
          expect(boundary.inferenceAccounts).toEqual([]);
          return;
        }
        const result = await pending;
        const account = configured ? nativeAccount : profileAccount;
        expect(result.assistant.content).toEqual([
          { type: "text", text: `Garden Planning (${account})` },
        ]);
        expect(readStart(boundary).commandSource).toBe(configured ? "config" : "resolved-managed");
        expect(boundary.inferenceAccounts).toEqual([account]);
        const thread = boundary.calls.find((call) => call.method === "thread/start");
        expect(thread?.params?.model).toBe("native-model");
        if (route === "eligible managed") {
          expect(thread?.params?.config).toMatchObject({
            openai_base_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u),
          });
        } else if (!configured) {
          expect(thread?.params?.config).toMatchObject({
            openai_base_url: "https://chatgpt.com/backend-api/codex",
          });
        } else {
          expect(thread?.params?.config).not.toHaveProperty("openai_base_url");
        }
      });
    },
  );

  it.each([
    ["missing", undefined, /relay|admission/i],
    ["missing", { temperature: 0, maxTokens: 0 }, /relay|admission/i],
    ["refused", { temperature: 0 }, /Recap admission/],
    ["retired at write", undefined, /Recap admission/],
    ["unapplied profile", undefined, /did not apply the forwarded profile/],
    ["unknown route", undefined, /relay|admission/i],
    ["unrelated thread model", undefined, /different model or provider/],
    ["other origin", undefined, /account and endpoint/],
    ["admitted", { temperature: 0 }, undefined],
  ] as const)(
    "checks unrelayed admission %s with preferred controls %j",
    async (decision, controls, rejection) => {
      await withTempDir("codex-native-wire-", async (root) => {
        const boundary = createNativeBoundary(
          "chatgpt",
          false,
          decision === "unrelated thread model" || decision === "other origin"
            ? decision
            : undefined,
        );
        const checks: string[] = [];
        const guard = () => {
          if (boundary.inferenceAccounts.length) {
            checks.push("after start");
            throw new Error("Wire admission must not rerun after inference.");
          }
          if (boundary.client.getPendingRequestMethods().includes("turn/start")) {
            checks.push("turn write");
            if (decision === "retired at write") {
              throw new Error("Recap admission ended.");
            }
          }
          if (decision === "refused") {
            throw new Error("Recap admission refused.");
          }
        };
        const params = createParams(root, decision === "unapplied profile");
        if (decision === "unknown route" && params.authorization.owner === "harness") {
          delete params.authorization.plan.modelRoute;
        }
        const pending = runCodexIsolatedCompletion(
          {
            ...params,
            assertNativeInferenceAllowedWithoutRelay: decision === "missing" ? undefined : guard,
            streamParamsMode: "preferred",
            streamParams: controls,
          },
          { pluginConfig: createPluginConfig(root, "user") },
        );
        if (decision === "admitted") {
          await expect(pending).resolves.toMatchObject({
            assistant: { content: [{ type: "text", text: `Garden Planning (${nativeAccount})` }] },
          });
          expect(checks).toContain("turn write");
          expect(boundary.inferenceAccounts).toEqual([nativeAccount]);
          expect(checks).not.toContain("after start");
        } else {
          await expect(pending).rejects.toThrow(rejection);
          expect(boundary.inferenceAccounts).toEqual([]);
          if (decision === "retired at write") {
            expect(checks).toContain("turn write");
          } else {
            expect(boundary.calls.some(({ method }) => method === "thread/start")).toBe(
              decision === "unrelated thread model",
            );
          }
        }
      });
    },
  );

  it.each([
    ["user", false],
    ["user", true],
    ["agent", true],
  ] as const)(
    "uses the managed relay without sampling limits or direct admission (home=%s, forwarded=%s)",
    async (homeScope, forwarded) => {
      await withTempDir("codex-managed-native-", async (root) => {
        selectManagedBinary(root);
        vi.stubEnv("CODEX_HOME", path.join(root, "user-home"));
        const boundary = createNativeBoundary();
        const pending = runCodexIsolatedCompletion(
          { ...createParams(root, forwarded), assertNativeInferenceAllowedWithoutRelay: undefined },
          { pluginConfig: { appServer: { homeScope } } },
        );
        const refused = forwarded && homeScope === "user";
        const selected = forwarded ? profileAccount : nativeAccount;
        if (refused) {
          await expect(pending).rejects.toThrow("did not apply the forwarded profile");
          expect(boundary.start).not.toHaveBeenCalled();
        } else {
          await expect(pending).resolves.toMatchObject({
            assistant: { content: [{ text: `Garden Planning (${selected})` }] },
          });
          expect(
            boundary.calls.find(({ method }) => method === "thread/start")?.params?.config,
          ).toMatchObject({
            openai_base_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u),
          });
        }
        expect(boundary.inferenceAccounts).toEqual(refused ? [] : [selected]);
      });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "local",
      "native alias",
      "custom native alias",
      "wrong-target alias",
      "other socket",
      "other home",
      "remote workspace",
      "public socket",
    ] as const)("admits only the local native control socket: %s", async (selection) => {
    const home = await fs.mkdtemp("/tmp/c-");
    const server = createServer();
    try {
      const dir = path.join(home, "app-server-control");
      await fs.mkdir(dir, { mode: 0o700 });
      const socket = path.join(
        dir,
        selection === "other socket" || selection === "custom native alias"
          ? "other.sock"
          : "app-server-control.sock",
      );
      const alias =
        selection === "native alias" ||
        selection === "custom native alias" ||
        selection === "wrong-target alias";
      let endpoint = socket;
      if (alias) {
        const realpath = fs.realpath.bind(fs);
        vi.spyOn(fs, "realpath").mockImplementation((...args) =>
          args[0] === "/tmp" ? Promise.resolve(home) : realpath(...args),
        );
        await fs.chmod(dir, 0o755);
        const daemonDir = path.join(home, `codex-daemon-${process.geteuid!()}`);
        await fs.mkdir(daemonDir, { mode: 0o700 });
        const name = selection === "wrong-target alias" ? "other.sock" : path.basename(socket);
        endpoint = path.join(daemonDir, hash("sha256", path.join(await realpath(dir), name)));
      }
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpoint, resolve);
      });
      await fs.chmod(endpoint, selection === "public socket" ? 0o666 : 0o600);
      if (alias) {
        await fs.symlink(endpoint, socket);
      }
      vi.stubEnv("CODEX_HOME", home);
      const boundary = createNativeBoundary("chatgpt", false, undefined, {
        reportedHome: selection === "other home" ? path.join(home, "other") : home,
      });
      const pending = runCodexIsolatedCompletion(createParams(home), {
        pluginConfig: {
          appServer: {
            transport: "unix",
            homeScope: "user",
            url:
              selection === "other socket" || selection === "custom native alias"
                ? `unix://${socket}`
                : "unix://",
            ...(selection === "remote workspace" ? { remoteWorkspaceRoot: "/remote" } : {}),
          },
        },
      });
      if (
        selection === "local" ||
        selection === "native alias" ||
        selection === "custom native alias"
      ) {
        await expect(pending).resolves.toMatchObject({
          assistant: { content: [{ text: `Garden Planning (${nativeAccount})` }] },
        });
        expect(readStart(boundary)).toMatchObject({ transport: "unix", url: `unix://${endpoint}` });
      } else {
        await expect(pending).rejects.toThrow(
          /local user-home control socket|account and endpoint/u,
        );
        expect(boundary.calls.some(({ method }) => method === "thread/start")).toBe(false);
        if (selection === "wrong-target alias") {
          expect(boundary.start).not.toHaveBeenCalled();
        }
      }
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.each([
    ["agent", "stable"],
    ["agent", "changed wire model"],
    ["agent", "changed provider"],
    ["agent", "changed account"],
    ["agent", "lost relay"],
    ["user", "unknown account"],
    ["user", "blank account id"],
    ["user", "unknown member"],
    ["user", "changed member"],
    ["user", "unverified origin"],
    ["user", "stable"],
    ["user", "stable direct"],
    ["user", "changed account"],
    ["user", "changed home"],
    ["user", "lost relay"],
  ] as const)("pins the %s source and exact model on schema retry: %s", async (scope, retry) => {
    await withTempDir("codex-schema-source-", async (root) => {
      selectManagedBinary(root);
      vi.stubEnv("CODEX_HOME", path.join(root, "user-home"));
      const direct =
        retry === "stable direct" || retry === "unknown member" || retry === "changed member";
      const boundary = createNativeBoundary("chatgpt", direct, undefined, {
        retry,
        reportedHome: scope === "user" ? path.join(root, "user-home") : undefined,
        reportedMember:
          retry === "unknown member"
            ? () => null
            : retry === "changed member"
              ? (attempt) => (attempt === 1 ? "native-member" : "other-member")
              : undefined,
      });
      const pending = runCodexIsolatedCompletion(
        { ...createParams(root, scope === "agent"), outputSchema: { type: "object" } },
        { pluginConfig: { appServer: { homeScope: scope } } },
      );
      const account = scope === "agent" ? profileAccount : nativeAccount;
      const stable = retry === "stable" || retry === "stable direct";
      const unknown =
        retry === "unknown account" ||
        retry === "unknown member" ||
        retry === "blank account id" ||
        retry === "unverified origin";
      if (stable) {
        await expect(pending).resolves.toMatchObject({
          assistant: { content: [{ text: `Garden Planning (${account})` }] },
        });
      } else {
        await expect(pending).rejects.toThrow(
          unknown
            ? /invalid_json_schema/u
            : scope === "agent" && retry === "changed account"
              ? /did not apply the forwarded profile/u
              : /isolated retry/u,
        );
      }
      expect(boundary.start).toHaveBeenCalledTimes(unknown ? 1 : 2);
      const turns = boundary.calls.filter(({ method }) => method === "turn/start");
      expect(turns).toHaveLength(stable ? 2 : 1);
      expect(turns[0]?.params?.outputSchema).toEqual({ type: "object" });
      expect(boundary.inferenceAccounts).toEqual(stable ? [account] : []);
      if (retry === "changed wire model" || retry === "changed account" || retry === "lost relay") {
        expect(boundary.calls.filter(({ method }) => method === "thread/start")).toHaveLength(1);
      }
    });
  });

  it.each(["stable", "replaced", "withdrawn"] as const)(
    "rechecks the %s token-sharing profile on the owned schema retry",
    async (owner) => {
      await withTempDir("codex-sharing-retry-", async (root) => {
        selectManagedBinary(root);
        const profileId = "openai:stored-b";
        const credential = {
          ...storedProfile().profiles[profileId],
          authFlow: "chatgpt-token-sharing",
          issuer: "https://auth.openai.com",
          clientId: "fixture-client",
          idToken: fixtureToken({ sub: "selected-member" }),
        };
        const store = { version: 1, profiles: { [profileId]: credential } };
        const params = isolatedParams(store, profileId, root, root);
        if (params.authorization.owner !== "harness") {
          throw new Error("fixture");
        }
        const route = params.authorization.plan.modelRoute!;
        route.authRequirement = "api-key";
        route.api = "openai-responses";
        route.baseUrl = "https://api.openai.com/v1";
        params.outputSchema = { type: "object" };
        const boundary = createNativeBoundary("apiKey", false, undefined, {
          retry: "stable",
          onSchemaRejection() {
            if (owner === "replaced") {
              store.profiles[profileId] = {
                ...credential,
                idToken: fixtureToken({ sub: "replacement-member" }),
              };
            } else if (owner === "withdrawn") {
              store.profiles[profileId] = { ...credential, authFlow: "chatgpt-identity" };
            }
          },
        });
        const pending = runCodexIsolatedCompletion(params, {});
        if (owner === "stable") {
          await expect(pending).resolves.toMatchObject({ assistant: { model: "gpt-5.4" } });
        } else {
          await expect(pending).rejects.toThrow(
            owner === "replaced"
              ? "subscription sharing identity changed"
              : "subscription sharing is unavailable",
          );
        }
        const threads = boundary.calls.filter(({ method }) => method === "thread/start");
        expect(threads).toHaveLength(owner === "stable" ? 2 : 1);
        for (const thread of threads) {
          expect(thread.params).toMatchObject({
            modelProvider: "openclaw_token_sharing",
            config: {
              model_providers: {
                openclaw_token_sharing: {
                  base_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u),
                },
              },
            },
          });
        }
        const turns = boundary.calls.filter(({ method }) => method === "turn/start");
        expect(turns).toHaveLength(owner === "stable" ? 2 : 1);
        expect(turns[0]?.params?.outputSchema).toEqual(params.outputSchema);
        if (owner === "stable") {
          expect(turns[1]?.params).not.toHaveProperty("outputSchema");
          expect(turns[1]?.params?.input).toEqual([
            expect.objectContaining({ text: params.prompt }),
            expect.objectContaining({ text: expect.stringContaining('{"type":"object"}') }),
          ]);
        }
      });
    },
  );

  it("refuses an explicit subscription limit before thread/start without an owner", async () => {
    await withTempDir("codex-strict-sampling-", async (root) => {
      const boundary = createNativeBoundary();
      const params = { ...createParams(root), streamParams: { maxTokens: 300 } };
      await expect(
        runCodexIsolatedCompletion(params, { pluginConfig: createPluginConfig(root, "user") }),
      ).rejects.toThrow("requires an owned inference relay");
      expect(boundary.calls.some((call) => call.method === "thread/start")).toBe(false);
    });
  });

  it.each([
    "user",
    "agent",
    "agent with changed login",
    "agent with different member",
    "agent with unknown member",
    "agent with unidentified credential",
  ] as const)(
    "retains the configured stdio proxy and its %s authentication contract",
    async (selection) => {
      await withTempDir("codex-isolated-proxy-", async (root) => {
        const homeScope = selection === "user" ? "user" : "agent";
        const changed = selection !== "user" && selection !== "agent";
        const boundary = createNativeBoundary(
          "chatgpt",
          false,
          selection === "agent with changed login" ? "replace at login" : undefined,
          {
            reportedMember:
              selection === "agent with different member"
                ? () => "other-member"
                : selection === "agent with unknown member" ||
                    selection === "agent with unidentified credential"
                  ? () => undefined
                  : undefined,
          },
        );
        const pluginConfig = createPluginConfig(root, homeScope, true);
        const params = createParams(
          root,
          homeScope === "agent",
          selection === "agent with unidentified credential" ? "opaque-fixture" : profileAccess,
        );
        const pending = runCodexIsolatedCompletion(params, { pluginConfig });
        if (changed) {
          await expect(pending).rejects.toThrow("did not apply the forwarded profile");
          if (selection === "agent with unidentified credential") {
            expect(boundary.start).not.toHaveBeenCalled();
          }
          expect(boundary.calls.some(({ method }) => method === "thread/start")).toBe(false);
          expect(boundary.inferenceAccounts).toEqual([]);
          return;
        }
        const result = await pending;
        if (homeScope === "user") {
          expect(result.assistant.content).toEqual([
            { type: "text", text: `Garden Planning (${nativeAccount})` },
          ]);
          expect(boundary.calls.some((call) => call.method === "account/read")).toBe(true);
          expect(JSON.stringify(boundary.calls)).not.toContain(profileAccess);
        }

        const start = readStart(boundary);
        expect(start).toMatchObject({
          command: pluginConfig.appServer.command,
          transport: "stdio",
          homeScope,
          env: {
            CODEX_HOME: path.join(root, homeScope === "user" ? "configured-home" : "codex-home"),
          },
        });
        expect(start.args).toEqual(expect.arrayContaining(pluginConfig.appServer.args));
        expect(start.args).not.toContain("stdio://");
        const logins = boundary.calls.filter((call) => call.method === "account/login/start");
        expect(logins).toHaveLength(homeScope === "user" ? 0 : 1);
        expect(boundary.inferenceAccounts).toEqual([
          homeScope === "user" ? nativeAccount : profileAccount,
        ]);
      });
    },
  );
});
