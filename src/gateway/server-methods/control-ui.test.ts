import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import * as githubReadIdentity from "../../agents/github-read-identity.js";
import * as githubIdentity from "../../agents/github-tool-identity.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.js";
import { setActiveDegradedSecretOwners } from "../../secrets/runtime-degraded-state.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as checkDetails from "../control-ui-session-pr-check-details.js";
import { createControlUiSessionPullRequestSubscriptions } from "../control-ui-session-pr-subscriptions.js";
import {
  createTestControlUiSessionPrSubscriptions,
  createTestSessionPrReadSource,
} from "../control-ui-session-pr-subscriptions.test-support.js";
import * as oauthLifecycle from "../github-oauth-lifecycle.js";
import { gitHubPublicApi, githubApiToken } from "../github-public-api.js";
import { createControlUiRequestOptions } from "./control-ui-request.test-support.js";
import { controlUiHandlers } from "./control-ui.js";
import { identifiedClient } from "./sessions-sharing.test-support.js";
import type { GatewayClient, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

const requestOptions = createControlUiRequestOptions(() => ({
  agents: { entries: { main: {} } },
  gateway: { controlUi: { github: { token: "preview-service-token" } } },
}));

type RequestExtras = Parameters<typeof requestOptions>[2] &
  Pick<Partial<GatewayRequestHandlerOptions>, "signal" | "hasCurrentClientAuthority">;
function fixture(method: string) {
  const handler = expectDefined(controlUiHandlers[`controlUi.${method}`], method);
  const respond = vi.fn<RespondFn>();
  return {
    respond,
    send: (params: Record<string, unknown>, extra?: RequestExtras) =>
      handler({
        ...requestOptions(params, respond, extra),
        signal: extra?.signal,
        hasCurrentClientAuthority: extra?.hasCurrentClientAuthority,
      }),
  };
}

function runtime(getRuntimeConfig: () => OpenClawConfig) {
  return { context: { getRuntimeConfig } };
}

function githubTarget(number: number, repo = "openclaw", owner = "openclaw") {
  return { kind: "issue", number, owner, repo };
}

function configuredGitHub(token: string): OpenClawConfig {
  return { agents: { entries: { main: {} } }, gateway: { controlUi: { github: { token } } } };
}

const json = (value: unknown) => new Response(JSON.stringify(value));
const previewUnavailable =
  "The configured web app GitHub credential is unavailable. Check gateway.controlUi.github.token and its host binding, then retry.";
const degradedPreview = {
  ownerKind: "capability" as const,
  ownerId: "control-ui-github",
  state: "unavailable" as const,
  paths: ["gateway.controlUi.github.token"],
  refKeys: [],
  reason: "secret reference was not found",
};

function expectReply(respond: RespondFn, payload: unknown) {
  expect(respond).toHaveBeenCalledWith(true, payload, undefined);
}

function expectError(respond: RespondFn, error: unknown) {
  expect(respond).toHaveBeenCalledWith(false, undefined, error);
}

function expectUnavailable(respond: RespondFn) {
  expectError(respond, expect.objectContaining({ code: "UNAVAILABLE" }));
}

function issueFields(title: string, extra: Record<string, unknown> = {}) {
  return {
    created_at: "2026-09-01T08:00:00Z",
    updated_at: "2026-09-01T09:00:00Z",
    state: "open",
    title,
    user: { login: "octocat" },
    ...extra,
  };
}

function mockGitHubFetch(issue: Record<string, unknown>, repository: Record<string, unknown>) {
  const fetchMock = vi.fn<typeof fetch>(async (input) =>
    json(
      (input instanceof Request ? input.url : input.toString()).includes("/issues/")
        ? issue
        : repository,
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.restoreAllMocks());

describe("controlUi.githubPreview", () => {
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    setActiveDegradedSecretOwners([]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(["invalid", null, 1])(
    "rejects invalid detail section %j before upstream access",
    async (section) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      vi.stubGlobal("fetch", fetch);
      const { respond, send } = fixture("githubDetail");
      await send({ kind: "issue", owner: "octocat", repo: "repo", number: 1, section });
      expectError(respond, {
        code: "INVALID_REQUEST",
        message: "invalid controlUi.githubDetail params",
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(["revoked", "copied", "aborted", "aborted-after-preparation"] as const)(
    "rejects %s requests before GitHub",
    async (state) => {
      const client = { ...identifiedClient("preview-reader"), connId: "preview-connection" };
      const controller = new AbortController();
      if (state === "aborted") {
        controller.abort();
      }
      const loadPreview = vi.spyOn(gitHubPublicApi, "loadControlUiGitHubPreview");
      const { respond, send } = fixture("githubPreview");
      const pending = send(githubTarget(1, "repo", "octocat"), {
        client: state === "copied" ? { ...client } : client,
        context: {
          getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
          getClientConnIds: (filter: (current: GatewayClient) => boolean) =>
            new Set(filter(client) ? [client.connId] : []),
        },
        signal: controller.signal,
        ...(state === "revoked" ? { hasCurrentClientAuthority: () => false } : {}),
      });
      if (state === "aborted-after-preparation") {
        controller.abort();
      }
      await pending;
      expect(loadPreview).not.toHaveBeenCalled();
      expectError(respond, {
        code: "UNAVAILABLE",
        message: "GitHub request is no longer active. Try again.",
        retryable: false,
      });
    },
  );

  it.each([
    { mode: "managed", method: "controlUi.githubPreview" },
    { mode: "managed", method: "controlUi.githubDetail" },
    { mode: "service", method: "controlUi.githubDetail" },
    { mode: "anonymous", method: "controlUi.githubPreview" },
  ])("reads $method as $mode", async ({ mode, method }) => {
    vi.stubEnv("GH_TOKEN", mode === "service" ? "different-ambient-token" : "");
    vi.stubEnv("GITHUB_TOKEN", "");
    const assertSelected = vi.fn();
    const identity = {
      token: "selected-agent-github-token",
      selection: {
        source: "agent-override" as const,
        profileId: `ghp_${"a".repeat(32)}`,
        accountId: 101,
      },
      cacheScope: "selected-agent-preview",
      assertSelected,
      revalidate: vi.fn().mockResolvedValue(undefined),
      start: async <T>(start: () => T): Promise<Awaited<T>> => {
        assertSelected();
        return await start();
      },
    };
    const prepare = vi.spyOn(githubIdentity, "prepareGitHubReadIdentity");
    if (mode === "managed") {
      prepare.mockResolvedValue(identity);
    } else {
      prepare.mockRejectedValue(new githubIdentity.GitHubIdentityError("rate_limited"));
    }
    const cfg: OpenClawConfig =
      mode === "anonymous"
        ? { agents: { entries: { main: {} } } }
        : configuredGitHub(
            mode === "managed" ? "old-preview-service-token" : "configured-reader-token",
          );
    if (mode === "managed") {
      cfg.agents = {
        entries: {
          main: {},
          alternate: { tools: { github: { profileId: identity.selection.profileId } } },
        },
      };
    }
    if (mode !== "anonymous") {
      setRuntimeConfigSnapshot(cfg);
    }
    const title =
      mode === "managed" ? "Use the selected GitHub identity" : "Public metadata without a login";
    const anonymousResponse = json(issueFields(title));
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (mode === "anonymous") {
        return anonymousResponse;
      }
      const url = input instanceof Request ? input.url : input.toString();
      const issue = mode === "managed" ? url.endsWith("/issues/88120") : url.includes("/issues/");
      return json(
        issue
          ? issueFields(mode === "service" ? "Authenticated reader" : title, {
              ...(mode === "managed"
                ? { repository_url: "https://api.github.com/repos/openclaw/openclaw" }
                : {}),
              body: mode === "managed" ? "Authenticated reader body" : "Reader body",
              comments: 0,
            })
          : { id: mode === "managed" ? 123 : 124, private: false, visibility: "public" },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { respond, send } = fixture(method.replace("controlUi.", ""));
    await send(
      {
        kind: "issue",
        number: mode === "managed" ? 88120 : mode === "service" ? 1 : 88121,
        owner: mode === "service" ? "octocat" : "openclaw",
        repo: mode === "service" ? "reader-auth" : "openclaw",
        agentId: mode === "managed" ? "alternate" : "main",
      },
      runtime(() => cfg),
    );
    expectReply(
      respond,
      expect.objectContaining(mode === "service" ? { body: "Reader body" } : { title }),
    );
    if (mode === "anonymous") {
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has("Authorization")).toBe(false);
      expect(prepare).not.toHaveBeenCalled();
    } else {
      expect(
        fetchMock.mock.calls.every(
          ([, options]) =>
            new Headers(options?.headers).get("Authorization") ===
            `Bearer ${mode === "managed" ? identity.token : "configured-reader-token"}`,
        ),
      ).toBe(true);
      if (mode === "managed") {
        expect(prepare).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: "alternate", config: cfg }),
        );
        expect(identity.revalidate).toHaveBeenCalled();
      } else {
        expect(prepare).not.toHaveBeenCalled();
      }
    }

    fetchMock.mockClear().mockImplementation(async () => new Response("{}", { status: 403 }));
    const denied = fixture("githubPreview");
    await denied.send(
      { ...githubTarget(91982), agentId: mode === "managed" ? "alternate" : "main", refresh: true },
      runtime(() => cfg),
    );
    const attempts = fetchMock.mock.calls.map(([, init]) =>
      new Headers(init?.headers).has("authorization"),
    );
    expect(attempts).toEqual(mode === "service" ? [true, false] : [mode === "managed"]);
    expectError(denied.respond, {
      code: "UNAVAILABLE",
      message: expect.stringContaining("HTTP 403"),
      retryable: false,
      ...(mode === "managed" ? { details: { reason: "github-identity" } } : {}),
    });
  });

  it("logs where a slow detail read waited", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
    try {
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        });
      const profileId = `ghp_${"b".repeat(32)}`;
      const identity = {
        token: "slow-detail-token",
        selection: { source: "agent-override" as const, profileId, accountId: 102 },
        cacheScope: "slow-detail",
        assertSelected: vi.fn(),
        revalidate: vi.fn(() => sleep(200)),
        start: async <T>(start: () => T): Promise<Awaited<T>> => await start(),
      };
      vi.spyOn(oauthLifecycle, "requestCurrentGitHubOAuthRefresh").mockImplementation(() =>
        sleep(300),
      );
      vi.spyOn(githubIdentity, "prepareGitHubReadIdentity").mockImplementation(async (params) => {
        await params.refresh();
        return identity;
      });
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {}, slow: { tools: { github: { profileId } } } } },
      };
      setRuntimeConfigSnapshot(cfg);
      const fetchMock = mockGitHubFetch(issueFields("Slow detail", { body: "", comments: 0 }), {
        id: 125,
        private: false,
        visibility: "public",
      });
      const info = vi.fn();
      const { respond, send } = fixture("githubDetail");
      const pending = send(
        { kind: "issue", number: 88122, owner: "openclaw", repo: "openclaw", agentId: "slow" },
        { context: { getRuntimeConfig: () => cfg, logGateway: { info } } },
      );
      await vi.runAllTimersAsync();
      await pending;
      expectReply(respond, expect.objectContaining({ title: "Slow detail" }));
      const checks = identity.revalidate.mock.calls.length;
      expect(checks).toBe(fetchMock.mock.calls.length + 1);
      expect(info).toHaveBeenCalledWith("Slow GitHub detail handler", {
        identityMs: 300,
        oauthCheckMs: 300,
        loadMs: checks * 200,
        tokenReadMs: checks * 200,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { mode: "cli", method: "controlUi.githubPreview" },
    { mode: "cli", method: "controlUi.githubDetail" },
    { mode: "cli-rejected", method: "controlUi.githubDetail" },
    { mode: "signed-out", method: "controlUi.githubPreview" },
    { mode: "environment", method: "controlUi.githubPreview" },
  ])("reads $method with the shared GitHub CLI account ($mode)", async ({ mode, method }) => {
    vi.stubEnv("GH_TOKEN", mode === "environment" ? "ambient-reader-token" : "");
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.spyOn(githubReadIdentity, "readNativeGitHubConfiguration").mockReturnValue(
      mode === "signed-out" ? "unconfigured" : "configured",
    );
    const assertSelected = vi.fn();
    const prepare = vi.spyOn(githubIdentity, "prepareGitHubReadIdentity").mockResolvedValue({
      token: "detected-cli-token",
      selection: { source: "system-detected", accountId: 102 },
      cacheScope: `detected-cli-${mode}-${method}`,
      assertSelected,
      revalidate: vi.fn().mockResolvedValue(undefined),
      start: async <T>(start: () => T): Promise<Awaited<T>> => {
        assertSelected();
        return await start();
      },
    });
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const title = "Public item";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      if (mode === "cli-rejected" && authorization) {
        return new Response("{}", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" },
        });
      }
      const url = input instanceof Request ? input.url : input.toString();
      return json(
        url.includes("/issues/")
          ? issueFields(title, {
              repository_url: "https://api.github.com/repos/openclaw/openclaw",
              body: "Reader body",
              comments: 0,
            })
          : { id: 125, private: false, visibility: "public" },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { respond, send } = fixture(method.replace("controlUi.", ""));
    const number = { cli: 88130, "cli-rejected": 88131, "signed-out": 88132, environment: 88133 };
    await send(
      {
        kind: "issue",
        number: number[mode as keyof typeof number],
        owner: "openclaw",
        repo: "openclaw",
        agentId: "main",
      },
      runtime(() => cfg),
    );
    expectReply(respond, expect.objectContaining({ title }));
    const authorizations = fetchMock.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("Authorization"),
    );
    if (mode === "cli") {
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ agentId: "main" }));
      expect(authorizations.every((value) => value === "Bearer detected-cli-token")).toBe(true);
    } else if (mode === "cli-rejected") {
      expect(authorizations).toContain("Bearer detected-cli-token");
      expect(authorizations.at(-1)).toBeNull();
    } else {
      expect(prepare).not.toHaveBeenCalled();
      expect(
        authorizations.every((value) =>
          mode === "environment" ? value === "Bearer ambient-reader-token" : value === null,
        ),
      ).toBe(true);
    }
  });

  it.each(["controlUi.githubPreview", "controlUi.githubDetail"])(
    "routes public %s with Enterprise selected",
    async (method) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        gateway: {
          github: { host: "ghe.example.test", apiBaseUrl: "https://ghe.example.test/api/v3" },
          controlUi: {
            github: { host: "ghe.example.test", token: "synthetic-enterprise-service" },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const fetchMock = mockGitHubFetch(
        issueFields("Public issue", {
          repository_url: "https://api.github.com/repos/openclaw/public-routing",
          body: "Public body",
          comments: 0,
        }),
        { id: 125, private: false, visibility: "public" },
      );
      const { respond, send } = fixture(method.replace("controlUi.", ""));
      await send(
        githubTarget(88121, "public-routing"),
        runtime(() => cfg),
      );
      expectReply(respond, expect.objectContaining({ title: "Public issue" }));
      expect(fetchMock).toHaveBeenCalled();
      for (const [url, options] of fetchMock.mock.calls) {
        expect(url).toMatch(/^https:\/\/api.github.com\//);
        expect(new Headers(options?.headers).get("Authorization")).toBeNull();
      }
    },
  );

  it("revalidates cached preview credentials", async () => {
    const cfg = configuredGitHub("configured-preview-token");
    setRuntimeConfigSnapshot(cfg);
    const fetchMock = mockGitHubFetch(
      issueFields("Cached preview", {
        repository_url: "https://api.github.com/repos/openclaw/configured-degraded",
      }),
      { private: false, visibility: "public" },
    );
    const { respond, send } = fixture("githubPreview");
    const target = githubTarget(70014, "configured-degraded");
    await send(
      target,
      runtime(() => cfg),
    );
    expectReply(respond, expect.objectContaining({ title: "Cached preview" }));
    setActiveDegradedSecretOwners([
      {
        ...degradedPreview,
        degradationState: "cold",
        refKeys: ["store:default:PREVIEW_TOKEN"],
      },
    ]);
    expect(githubApiToken({ GH_TOKEN: "ambient" }, {})).toBe("ambient");
    respond.mockClear();
    await send(
      target,
      runtime(() => cfg),
    );
    expectError(respond, {
      code: "UNAVAILABLE",
      message: previewUnavailable,
      details: { reason: "github-identity" },
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(["agent", "system"])(
    "rechecks %s fallback identity before delivery",
    async (selection) => {
      const preview = { title: "Keep hover previews compact" };
      let cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      const started = createDeferred();
      const pending = createDeferred<typeof preview>();
      vi.spyOn(gitHubPublicApi, "loadControlUiGitHubPreview").mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      const { respond, send } = fixture("githubPreview");
      const request = send(
        githubTarget(99815),
        runtime(() => cfg),
      );
      await started.promise;
      const tools = { github: { profileId: `ghp_${"c".repeat(32)}` } };
      if (selection === "agent") {
        cfg = { agents: { entries: { main: { tools } } } };
      } else if (selection === "system") {
        cfg = { ...cfg, tools };
      }
      pending.resolve(preview);
      await request;

      expectError(respond, {
        code: "UNAVAILABLE",
        message: new githubIdentity.GitHubIdentityError("changed").message,
        details: { reason: "github-identity" },
        retryable: false,
      });
    },
  );

  it.each([
    { name: "explicit refresh", owner: "openclaw", refresh: true, valid: true },
    { name: "malformed refresh", owner: "openclaw", refresh: "true", valid: false },
    { name: "malformed owner", owner: "openclaw/evil", refresh: undefined, valid: false },
  ])("validates $name", async ({ owner, refresh, valid }) => {
    const target = githubTarget(99817, "openclaw", owner);
    const preview = { title: "Refreshed preview" };
    const loadPreview = vi
      .spyOn(gitHubPublicApi, "loadControlUiGitHubPreview")
      .mockResolvedValue(preview);
    const { respond, send } = fixture("githubPreview");
    await send({ ...target, ...(refresh !== undefined ? { refresh } : {}) });
    if (valid) {
      expect(loadPreview).toHaveBeenCalledExactlyOnceWith(
        target,
        undefined,
        undefined,
        true,
        undefined,
      );
      expectReply(respond, preview);
    } else {
      expect(loadPreview).not.toHaveBeenCalled();
      expectError(respond, {
        code: "INVALID_REQUEST",
        message: "invalid controlUi.githubPreview params",
      });
    }
  });

  it("keeps ambiguous GitHub App verification failures quiet", async () => {
    vi.spyOn(githubIdentity, "prepareGitHubReadIdentity").mockRejectedValue(
      new githubIdentity.GitHubIdentityError("unverified"),
    );
    const { respond, send } = fixture("githubPreview");
    await send(
      githubTarget(91999),
      runtime(() => ({
        tools: {
          github: {
            kind: "app-installation",
            profileId: `ghp_${"b".repeat(32)}`,
            app: {
              appId: 10,
              installationId: 20,
              accountId: 30,
              repositories: [{ id: 40, fullName: "example/repository" }],
              permissions: { contents: "read" },
              privateKey: "synthetic",
              keyVersion: "synthetic-v1",
            },
          },
        },
      })),
    );
    expectError(respond, {
      code: "UNAVAILABLE",
      message: new githubIdentity.GitHubIdentityError("unverified").message,
      retryable: false,
    });
  });

  it.each([
    ...(["unavailable", "unverified", "rate_limited"] as const).map((reason) => ({
      failure: `managed identity ${reason}`,
      identityFix: reason !== "rate_limited",
      managed: true,
      error: new githubIdentity.GitHubIdentityError(reason),
      message:
        reason === "unavailable"
          ? "The selected GitHub credential is unavailable; reconnect the agent's GitHub identity in Settings."
          : new githubIdentity.GitHubIdentityError(reason).message,
      retryable: false,
    })),
    {
      failure: "GitHub quota",
      identityFix: false,
      managed: false,
      error: new gitHubPublicApi.ControlUiGitHubError(429, "rate limited"),
      message: "GitHub API rate limit exceeded (HTTP 429). Wait and retry.",
      retryable: true,
    },
  ])("preserves the $failure diagnostic", async (scenario) => {
    const { managed, error, message, retryable, identityFix } = scenario;
    const loadPreview = vi.spyOn(gitHubPublicApi, "loadControlUiGitHubPreview");
    if (managed) {
      vi.spyOn(githubIdentity, "prepareGitHubReadIdentity").mockRejectedValue(error);
    } else {
      loadPreview.mockRejectedValue(error);
    }
    const { respond, send } = fixture("githubPreview");
    await send(
      {
        ...githubTarget(managed ? 88125 : 99816),
        kind: managed ? "issue" : "pull",
        ...(managed ? { agentId: "main" } : {}),
      },
      managed
        ? runtime(() => ({
            ...configuredGitHub("existing-preview-service-token"),
            tools: { github: { profileId: `ghp_${"b".repeat(32)}` } },
          }))
        : {},
    );
    if (managed) {
      expect(loadPreview).not.toHaveBeenCalled();
    }
    expectError(respond, {
      code: "UNAVAILABLE",
      message,
      retryable,
      ...(identityFix ? { details: { reason: "github-identity" } } : {}),
    });
  });
});

describe("controlUi.sessionPullRequests.subscribe", () => {
  it("acknowledges pending preparation and preserves refresh through a sidebar replacement", async () => {
    const held = createDeferred();
    const scheduler = createTestGatewayScheduler();
    const broadcastToConnIds = vi.fn();
    const readSource = createTestSessionPrReadSource();
    const load = vi.fn(async ({ refresh }: { refresh?: boolean }) => ({
      pullRequests: [],
      rateLimited: refresh === true,
    }));
    const subscriptions = createTestControlUiSessionPrSubscriptions({
      scheduler,
      broadcastToConnIds,
      prepareRead: async (_connId, session) => {
        await held.promise;
        return async () => ({
          identity: session.sessionKey,
          params: { sessionKey: session.sessionKey, agentId: "main" },
          taskReceiptsOnly: session.taskReceiptsOnly,
          readSource,
          source: null,
        });
      },
      load,
    });
    const { respond, send } = fixture("sessionPullRequests.subscribe");
    const request = send(
      { sessionKeys: ["agent:main:main"], refreshSessionKeys: ["agent:main:main"] },
      {
        client: { connId: "conn-control-ui" },
        context: { controlUiSessionPullRequests: subscriptions },
      },
    );
    try {
      await Promise.resolve();
      expectReply(respond, { subscribed: true });
      expect(broadcastToConnIds).not.toHaveBeenCalled();
      await send(
        { sessionKeys: ["agent:main:main"], passiveSessionKeys: ["agent:main:sidebar"] },
        {
          client: { connId: "conn-control-ui" },
          context: { controlUiSessionPullRequests: subscriptions },
        },
      );
      expect(respond).toHaveBeenCalledTimes(2);
      held.resolve();
      await request;
      await subscriptions.pollNow();
      expect(load).toHaveBeenCalledTimes(2);
      expect(broadcastToConnIds).toHaveBeenCalledWith(
        "controlUi.sessionPullRequests.changed",
        {
          sessions: {
            "agent:main:main": { pullRequests: [], rateLimited: true, status: "rate-limited" },
          },
        },
        new Set(["conn-control-ui"]),
        { sessionKeys: ["agent:main:main"], agentId: "main" },
      );
      expect(broadcastToConnIds).toHaveBeenCalledWith(
        "controlUi.sessionPullRequests.changed",
        {
          sessions: {
            "agent:main:sidebar": { pullRequests: [], rateLimited: false, status: "ready" },
          },
        },
        new Set(["conn-control-ui"]),
        { sessionKeys: ["agent:main:sidebar"], agentId: "main" },
      );
    } finally {
      held.resolve();
      await request;
      await subscriptions.stop();
      await scheduler.stop();
    }
  });

  it("reports subscription preparation failures without rejecting the request", async () => {
    const warn = vi.fn();
    const scheduler = createTestGatewayScheduler();
    const subscriptions = createControlUiSessionPullRequestSubscriptions({
      scheduler,
      broadcastToConnIds: vi.fn(),
      prepareRead: async () => {
        throw new Error("session reader unavailable");
      },
    });
    try {
      const { respond, send } = fixture("sessionPullRequests.subscribe");
      await send(
        { sessionKeys: ["agent:main:main"] },
        {
          client: { connId: "conn-control-ui" },
          context: {
            controlUiSessionPullRequests: subscriptions,
            logGateway: { warn },
          },
        },
      );
      expectReply(respond, { subscribed: true });
    } finally {
      await subscriptions.stop();
      await scheduler.stop();
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("session reader unavailable"));
  });

  it.each([
    {
      sessionKeys: [" agent:main:main ", "agent:main:main", "agent:work:main"],
      expected: ["agent:main:main", "agent:work:main"],
      subscribed: true,
      valid: true,
    },
    { sessionKeys: [], expected: [], subscribed: false, valid: true },
    { sessionKeys: [" "], expected: [], subscribed: false, valid: false },
  ])(
    "validates subscriptions: $sessionKeys",
    async ({ sessionKeys, expected, subscribed, valid }) => {
      const { promise: hydration, resolve: finishHydration } = createDeferred();
      const replace = valid ? vi.fn(() => hydration) : vi.fn();
      const { respond, send } = fixture("sessionPullRequests.subscribe");
      const request = send(
        { sessionKeys },
        {
          client: { connId: "conn-control-ui" },
          context: { controlUiSessionPullRequests: { replace } },
        },
      );
      if (!valid) {
        await request;
        expect(replace).not.toHaveBeenCalled();
        expectError(respond, {
          code: "INVALID_REQUEST",
          message: "invalid controlUi.sessionPullRequests.subscribe params",
        });
        return;
      }
      await Promise.resolve();
      expect(replace).toHaveBeenCalledWith("conn-control-ui", expected, undefined, undefined);
      expectReply(respond, { subscribed });
      finishHydration();
      await request;
    },
  );
});

describe("controlUi.sessionPullRequests.checks", () => {
  const params = {
    sessionKey: "agent:main:ci-details",
    owner: "openclaw",
    repo: "openclaw",
    number: 103469,
    headSha: "a".repeat(40),
  };
  const result = {
    owner: params.owner,
    repo: params.repo,
    number: params.number,
    headSha: params.headSha,
    checks: [],
    status: "ready" as const,
    rateLimited: false,
  };

  it.each([
    { ...params, headSha: "main" },
    { ...params, owner: "../other" },
    { ...params, number: -1 },
    { ...params, url: "https://github.com/other/repo" },
    { ...params, sessionKey: "" },
  ])("rejects malformed check params: %j", async (input) => {
    const load = vi
      .spyOn(checkDetails, "loadControlUiSessionPullRequestChecks")
      .mockResolvedValue(result);
    const { respond, send } = fixture("sessionPullRequests.checks");
    await send(input);
    expect(load).not.toHaveBeenCalled();
    expectError(respond, expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it.each(["missing session", "unavailable projection", "incognito", "draft"] as const)(
    "denies %s sessions before GitHub loading",
    async (mode) => {
      await withOpenClawTestState({ label: "ci-details-unavailable" }, async () => {
        setRuntimeConfigSnapshot({});
        const unprojected = mode === "unavailable projection";
        if (mode !== "missing session") {
          await replaceSessionEntry(
            { agentId: "main", sessionKey: params.sessionKey },
            {
              sessionId: unprojected ? "unprojected-ci" : "hidden-ci",
              updatedAt: 1,
              createdActor: {
                type: "human",
                source: "profile",
                id: unprojected ? "viewer" : "owner",
              },
              ...(unprojected
                ? { visibility: "shared" as const }
                : mode === "incognito"
                  ? { incognito: true }
                  : { visibility: "draft" as const }),
            },
          );
        }
        const load = vi
          .spyOn(checkDetails, "loadControlUiSessionPullRequestChecks")
          .mockResolvedValue(result);
        const { respond, send } = fixture("sessionPullRequests.checks");
        await send(
          params,
          mode !== "missing session"
            ? { client: { ...identifiedClient("viewer"), connId: "viewer" } }
            : {},
        );
        expect(load).not.toHaveBeenCalled();
        expectUnavailable(respond);
      });
    },
  );

  it("rechecks session generation before delivery", async () => {
    await withOpenClawTestState({ label: "ci-details-generation" }, async () => {
      setRuntimeConfigSnapshot({});
      const session = {
        agentId: "main",
        sessionKey: params.sessionKey,
        sessionId: "ci-generation-one",
      };
      await replaceSessionEntry(session, {
        sessionId: session.sessionId,
        updatedAt: 1,
        spawnedCwd: "/synthetic/ci",
      });
      const deferred = createDeferred<typeof result>();
      const started = createDeferred();
      const load = vi
        .spyOn(checkDetails, "loadControlUiSessionPullRequestChecks")
        .mockImplementation(async () => {
          started.resolve();
          return deferred.promise;
        });
      const { respond, send } = fixture("sessionPullRequests.checks");
      const request = send(params);
      await started.promise;
      expect(load).toHaveBeenCalledWith(
        expect.objectContaining({ ...params, agentId: "main" }),
        expect.objectContaining({
          assertCurrent: expect.any(Function),
          sessionScope: expect.stringContaining("ci-generation-one"),
        }),
      );
      await replaceSessionEntry(session, {
        sessionId: "ci-generation-two",
        updatedAt: 2,
        spawnedCwd: "/synthetic/ci",
      });
      deferred.resolve(result);
      await request;
      expectError(
        respond,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: "Session changed; reopen CI details",
        }),
      );
    });
  });

  it.each(["before", "during"] as const)("enforces roles %s loading", async (when) => {
    await withOpenClawTestState({ label: "ci-details-missing-client-roles" }, async () => {
      let cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      const enableRoles = () => {
        cfg = {
          ...cfg,
          gateway: {
            roles: {
              default: "denied",
              definitions: { denied: { agents: [], scopes: [], sessions: { others: "none" } } },
            },
          },
        };
        setRuntimeConfigSnapshot(cfg);
      };
      setRuntimeConfigSnapshot(cfg);
      await replaceSessionEntry(
        { agentId: "main", sessionKey: params.sessionKey },
        { sessionId: "role-bound-ci", updatedAt: 1, spawnedCwd: "/synthetic/ci" },
      );
      if (when === "before") {
        enableRoles();
      }
      const load = vi
        .spyOn(checkDetails, "loadControlUiSessionPullRequestChecks")
        .mockImplementation(async () => {
          enableRoles();
          return result;
        });
      const { respond, send } = fixture("sessionPullRequests.checks");
      await send(
        params,
        runtime(() => cfg),
      );
      expect(load).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
      expectUnavailable(respond);
    });
  });

  it("pins qualified global session ownership", async () => {
    await withOpenClawTestState({ label: "ci-details-global" }, async () => {
      const cfg: OpenClawConfig = {
        session: { scope: "global" },
        agents: { entries: { main: {}, research: {} } },
      };
      setRuntimeConfigSnapshot(cfg);
      await replaceSessionEntry(
        { agentId: "research", sessionKey: "global" },
        { sessionId: "research-ci", updatedAt: 1 },
      );
      const load = vi
        .spyOn(checkDetails, "loadControlUiSessionPullRequestChecks")
        .mockResolvedValue(result);
      const { respond, send } = fixture("sessionPullRequests.checks");
      await send(
        { ...params, sessionKey: "agent:research:main" },
        runtime(() => cfg),
      );
      expect(load).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "research" }),
        expect.objectContaining({ sessionScope: expect.stringContaining("research-ci") }),
      );
      expectReply(respond, result);
    });
  });
});

describe("controlUi.linkPreview", () => {
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllGlobals();
  });

  it.each([
    { url: "http://127.0.0.1/private" },
    { url: "https://public.example", token: "not-forwarded" },
    {},
  ])("rejects malformed or private targets %j", async (params) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const { respond, send } = fixture("linkPreview");
    await send(params);
    expectError(respond, expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["authority", "config", "principal"] as const)(
    "rechecks %s during fetch",
    async (change) => {
      let cfg: OpenClawConfig = { gateway: { port: 19010 } };
      setRuntimeConfigSnapshot(cfg);
      let current = true;
      const client = { ...identifiedClient("preview-reader"), connId: "preview-connection" };
      const started = createDeferred();
      const gate = createDeferred<Response>();
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
        if ((input instanceof Request ? input.url : input.toString()).endsWith("/favicon.ico")) {
          return new Response(null, { status: 404 });
        }
        started.resolve();
        return gate.promise;
      });
      vi.stubGlobal("fetch", fetch);
      const { respond, send } = fixture("linkPreview");
      const pending = send(
        { url: `https://rpc-preview.example/retired-${change}` },
        {
          client,
          context: { getRuntimeConfig: () => cfg },
          hasCurrentClientAuthority: () => current,
        },
      );
      await started.promise;
      if (change === "authority") {
        current = false;
      } else if (change === "config") {
        cfg = { gateway: { port: 19011 } };
        setRuntimeConfigSnapshot(cfg);
      } else {
        client.authenticatedUserId = "another-reader";
      }
      gate.resolve(
        new Response("<head><title>Retired preview</title></head>", {
          headers: { "content-type": "text/html" },
        }),
      );
      await pending;
      expectReply(respond, {});
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])("honors automatic fetching: %s", async (enabled) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    if (enabled) {
      fetch.mockImplementation(async (input) =>
        (input instanceof Request ? input.url : input.toString()).endsWith("/favicon.ico")
          ? new Response(null, { status: 404 })
          : new Response('<head><meta property="og:title" content="Handler preview"></head>', {
              headers: { "content-type": "text/html" },
            }),
      );
    }
    vi.stubGlobal("fetch", fetch);
    const { respond, send } = fixture("linkPreview");
    await send(
      { url: enabled ? "https://rpc-preview.example/page" : "https://disabled.example/page" },
      enabled
        ? {}
        : runtime(() => ({
            gateway: { controlUi: { automaticallyFetchFavicons: false } },
          })),
    );
    expectReply(respond, enabled ? { title: "Handler preview" } : {});
    if (enabled) {
      expect(fetch).toHaveBeenCalledTimes(2);
    } else {
      expect(fetch).not.toHaveBeenCalled();
    }
  });
});
