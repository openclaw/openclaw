import { beforeEach, describe, expect, it, vi } from "vitest";
import { sandboxHandlers } from "./sandbox.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestOptions } from "./types.js";

const { readRegistry, readBrowserRegistry, removeSandboxContainer, removeSandboxBrowserContainer } =
  vi.hoisted(() => ({
    readRegistry: vi.fn(),
    readBrowserRegistry: vi.fn(),
    removeSandboxContainer: vi.fn(),
    removeSandboxBrowserContainer: vi.fn(),
  }));

// mock-isolation: Exercise sandbox.recreate RPC matching and dispatch without real containers.
vi.mock("../../agents/sandbox/registry.js", () => ({
  readRegistry,
  readBrowserRegistry,
}));
vi.mock("../../agents/sandbox/manage.js", () => ({
  removeSandboxContainer,
  removeSandboxBrowserContainer,
}));

function entry(containerName: string, sessionKey: string) {
  return {
    containerName,
    backendId: "ssh",
    sessionKey,
    createdAtMs: 1,
    lastUsedAtMs: 2,
    image: "ssh://sandbox",
  };
}

const runtimeConfig = { marker: "config" };

async function invoke(
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal; sessionMutationCommitGuard?: () => void },
) {
  const respond = vi.fn();
  const req = { type: "req", id: "req-1", method: "sandbox.recreate", params };
  const requestOptions = {
    req,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: { getRuntimeConfig: () => runtimeConfig },
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.sessionMutationCommitGuard
      ? { sessionMutationCommitGuard: options.sessionMutationCommitGuard }
      : {}),
  } as unknown as GatewayRequestOptions;
  const handlerOptions = bindGatewayRequestHandlerMutationAuthority(
    requestOptions,
    {
      ...requestOptions,
      params,
    } as unknown as GatewayRequestHandlerOptions,
    undefined,
  );
  await sandboxHandlers["sandbox.recreate"](handlerOptions);
  return respond;
}

describe("sandbox.recreate gateway method", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readRegistry.mockResolvedValue({ entries: [] });
    readBrowserRegistry.mockResolvedValue({ entries: [] });
    removeSandboxContainer.mockResolvedValue(undefined);
    removeSandboxBrowserContainer.mockResolvedValue(undefined);
  });

  it("filters registry entries by exact session key and removes the matching runtime", async () => {
    readRegistry.mockResolvedValue({
      entries: [
        entry("openclaw-ssh-agent-work", "agent:work"),
        entry("openclaw-ssh-agent-other", "agent:other"),
      ],
    });

    const respond = await invoke({ sessionKey: "agent:work" });

    expect(removeSandboxContainer).toHaveBeenCalledTimes(1);
    expect(removeSandboxContainer).toHaveBeenCalledWith("openclaw-ssh-agent-work", {
      config: runtimeConfig,
      assertCurrent: expect.any(Function),
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: true, matched: 1, removed: ["openclaw-ssh-agent-work"], errors: [] },
      undefined,
    );
  });

  it("matches agent-scoped child sessions without prefix collisions", async () => {
    readRegistry.mockResolvedValue({
      entries: [
        entry("agent-root", "agent:work"),
        entry("agent-child", "agent:work:workspace:deadbeef"),
        entry("agent-prefix-collision", "agent:worker"),
      ],
    });

    const respond = await invoke({ agent: "work" });

    expect(removeSandboxContainer.mock.calls).toEqual([
      ["agent-root", { config: runtimeConfig, assertCurrent: expect.any(Function) }],
      ["agent-child", { config: runtimeConfig, assertCurrent: expect.any(Function) }],
    ]);
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: true, matched: 2, removed: ["agent-root", "agent-child"], errors: [] },
      undefined,
    );
  });

  it("removes all runtimes when all=true", async () => {
    readRegistry.mockResolvedValue({
      entries: [entry("runtime-a", "agent:a"), entry("runtime-b", "agent:b")],
    });

    const respond = await invoke({ all: true });

    expect(removeSandboxContainer.mock.calls).toEqual([
      ["runtime-a", { config: runtimeConfig, assertCurrent: expect.any(Function) }],
      ["runtime-b", { config: runtimeConfig, assertCurrent: expect.any(Function) }],
    ]);
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: true, matched: 2, removed: ["runtime-a", "runtime-b"], errors: [] },
      undefined,
    );
  });

  it("is idempotent when no runtime matches", async () => {
    readRegistry.mockResolvedValue({ entries: [entry("other", "agent:other")] });

    const respond = await invoke({ sessionKey: "agent:missing" });

    expect(removeSandboxContainer).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: true, matched: 0, removed: [], errors: [] },
      undefined,
    );
  });

  it("reports per-runtime removal errors while continuing remaining removals", async () => {
    readRegistry.mockResolvedValue({
      entries: [entry("runtime-bad", "agent:work:1"), entry("runtime-ok", "agent:work:2")],
    });
    removeSandboxContainer
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce(undefined);

    const respond = await invoke({ agent: "work" });

    expect(removeSandboxContainer.mock.calls).toEqual([
      ["runtime-bad", { config: runtimeConfig, assertCurrent: expect.any(Function) }],
      ["runtime-ok", { config: runtimeConfig, assertCurrent: expect.any(Function) }],
    ]);
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        ok: false,
        matched: 2,
        removed: ["runtime-ok"],
        errors: [{ containerName: "runtime-bad", message: "backend unavailable" }],
      },
      undefined,
    );
  });

  it("removes browser registry entries only when browser mode is requested", async () => {
    readBrowserRegistry.mockResolvedValue({
      entries: [{ ...entry("browser-runtime", "agent:work"), image: "browser", cdpPort: 9222 }],
    });

    const respond = await invoke({ sessionKey: "agent:work", browser: true });

    expect(readRegistry).not.toHaveBeenCalled();
    expect(removeSandboxContainer).not.toHaveBeenCalled();
    expect(removeSandboxBrowserContainer).toHaveBeenCalledWith("browser-runtime", {
      assertCurrent: expect.any(Function),
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: true, matched: 1, removed: ["browser-runtime"], errors: [] },
      undefined,
    );
  });

  it("checks bound request mutation authority before starting any removal", async () => {
    readRegistry.mockResolvedValue({
      entries: [entry("runtime-1", "agent:work:1")],
    });
    const controller = new AbortController();
    controller.abort(new Error("operator access revoked"));

    await expect(invoke({ agent: "work" }, { signal: controller.signal })).rejects.toThrow(
      "operator access revoked",
    );

    expect(readRegistry).not.toHaveBeenCalled();
    expect(removeSandboxContainer).not.toHaveBeenCalled();
  });

  it("stops subsequent removals when bound request authority is revoked mid-teardown", async () => {
    readRegistry.mockResolvedValue({
      entries: [entry("runtime-1", "agent:work:1"), entry("runtime-2", "agent:work:2")],
    });
    let active = true;
    const commitGuard = () => {
      if (!active) {
        throw new Error("operator access revoked");
      }
    };
    removeSandboxContainer.mockImplementationOnce(async (_name, opts) => {
      opts?.assertCurrent?.();
      active = false;
    });

    await expect(
      invoke({ agent: "work" }, { sessionMutationCommitGuard: commitGuard }),
    ).rejects.toThrow("operator access revoked");

    expect(removeSandboxContainer).toHaveBeenCalledTimes(1);
    expect(removeSandboxContainer).toHaveBeenCalledWith("runtime-1", {
      config: runtimeConfig,
      assertCurrent: expect.any(Function),
    });
  });

  it("propagates authority revocation thrown inside a removal instead of reporting it as a per-runtime error", async () => {
    readRegistry.mockResolvedValue({
      entries: [entry("runtime-1", "agent:work:1"), entry("runtime-2", "agent:work:2")],
    });
    const controller = new AbortController();
    removeSandboxContainer.mockImplementationOnce(async (_name, opts) => {
      controller.abort(new Error("operator access revoked"));
      opts?.assertCurrent?.();
    });

    await expect(invoke({ agent: "work" }, { signal: controller.signal })).rejects.toThrow(
      "operator access revoked",
    );

    expect(removeSandboxContainer).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{}, "choose exactly one sandbox scope: sessionKey, agent, or all"],
    [{ all: false }, "choose exactly one sandbox scope: sessionKey, agent, or all"],
    [
      { sessionKey: "agent:work", all: true },
      "choose exactly one sandbox scope: sessionKey, agent, or all",
    ],
    [{ all: true, agent: "main" }, "choose exactly one sandbox scope: sessionKey, agent, or all"],
    [{ sessionKey: "   " }, "sessionKey must be a non-empty string"],
    [{ agent: 42 }, "agent must be a non-empty string"],
    [{ all: "yes" }, "all must be a boolean"],
    [{ all: true, browser: "yes" }, "browser must be a boolean"],
    [{ sessionKey: "agent:work", broswer: true }, "unknown sandbox.recreate parameter(s): broswer"],
    [{ all: true, extra: 1 }, "unknown sandbox.recreate parameter(s): extra"],
    [
      { sessionKey: "agent:work", extra: undefined },
      "unknown sandbox.recreate parameter(s): extra",
    ],
  ] as const)("rejects invalid params %j", async (params, message) => {
    const respond = await invoke(params as Record<string, unknown>);

    expect(readRegistry).not.toHaveBeenCalled();
    expect(readBrowserRegistry).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message,
      }),
    );
  });
});
