import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeCoordinatorUrl } from "./coordinator-auth.js";
import {
  createConsoleRunner,
  parseCrabboxYamlBroker,
  planCoordinatorRequest,
  previewCoordinator,
  resolveCoordinatorAuth,
  runCoordinator,
  type CoordinatorAuth,
  type PinnedTransport,
} from "./coordinator.js";
import { planCommand } from "./plan.js";
import { makeConsole } from "./runtime.js";
import { consoleSettings } from "./settings.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Crabbox coordinator HTTPS client", () => {
  it("validates coordinator URLs and rejects insecure or credential-bearing URLs", () => {
    expect(normalizeCoordinatorUrl("https://broker.example.com/")).toBe(
      "https://broker.example.com",
    );
    expect(normalizeCoordinatorUrl("http://127.0.0.1:8787/api/")).toBe("http://127.0.0.1:8787/api");
    expect(() => normalizeCoordinatorUrl("http://broker.example.com")).toThrow(/https/i);
    expect(() => normalizeCoordinatorUrl("https://user:pass@broker.example.com")).toThrow(
      /credentials/i,
    );
    expect(() => normalizeCoordinatorUrl("https://broker.example.com/?a=1")).toThrow(/query/i);
  });

  it("parses broker credentials from Crabbox CLI YAML config including BOM and rejects unsafe scalars", () => {
    const yaml = [
      "\uFEFFprovider: aws",
      "broker:",
      '  url: "https://coord.example.com/"',
      "  token: 'cbxu_demo_value' # inline comment",
      "  mode: managed",
      "  provider: aws",
      "aws:",
      "  sshCIDRs:",
      "    - 10.0.0.0/8",
    ].join("\n");
    expect(parseCrabboxYamlBroker(yaml)).toEqual({
      defaultProvider: "aws",
      url: "https://coord.example.com/",
      token: "cbxu_demo_value",
      mode: "managed",
      brokerProvider: "aws",
    });
    expect(
      parseCrabboxYamlBroker("broker:\n  url: https://coord.example.com\n  token: *alias\n"),
    ).toEqual({ unreadable: true });
    expect(
      parseCrabboxYamlBroker(
        "broker: {url: https://flow.example.com, token: flow_tok, mode: registered}\n",
      ),
    ).toEqual({
      url: "https://flow.example.com",
      token: "flow_tok",
      mode: "registered",
    });
  });

  it("reuses layered CLI config creds, enforces source-binding and Cloudflare Access fallback, and prefers explicit coordinator config", () => {
    const home = makeTempDir("cbx-home-");
    const workspace = makeTempDir("cbx-ws-");
    const cfgDir = path.join(home, ".config", "crabbox");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, "config.yaml"),
      "provider: aws\nbroker:\n  url: https://cli.example.com\n  token: cli_tok\n  mode: managed\n  provider: aws\n",
    );
    const fromCli = resolveCoordinatorAuth(
      consoleSettings({ mode: "observe", workspace }),
      { HOME: home },
      "linux",
    );
    expect(fromCli).toEqual({
      url: "https://cli.example.com",
      token: "cli_tok",
      source: "cli-config",
      mode: "managed",
      brokerProvider: "aws",
      defaultProvider: "aws",
    });

    fs.writeFileSync(
      path.join(workspace, ".crabbox.yaml"),
      "provider: proxmox\nbroker:\n  mode: registered\n",
    );
    const layered = resolveCoordinatorAuth(
      consoleSettings({ mode: "observe", workspace }),
      { HOME: home },
      "linux",
    );
    expect(layered).toEqual({
      url: "https://cli.example.com",
      token: "cli_tok",
      source: "cli-config",
      mode: "registered",
      brokerProvider: "aws",
      defaultProvider: "proxmox",
    });
    expect(
      planCoordinatorRequest(planCommand({ action: "status", id: "lease-1" }), layered!),
    ).toBeUndefined();

    fs.writeFileSync(
      path.join(workspace, ".crabbox.yaml"),
      "broker: {url: https://flow.example.com, token: flow_tok}\n",
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toMatchObject({
      url: "https://flow.example.com",
      token: "flow_tok",
      source: "cli-config",
      mode: "managed",
    });

    fs.writeFileSync(path.join(workspace, ".crabbox.yaml"), "broker: [\n");
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toBeUndefined();

    fs.writeFileSync(
      path.join(workspace, ".crabbox.yaml"),
      "coordinator: https://new.example.com\ncoordinatorToken: new_tok\n",
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toMatchObject({
      url: "https://new.example.com",
      token: "new_tok",
      source: "cli-config",
      mode: "managed",
    });

    fs.writeFileSync(
      path.join(workspace, ".crabbox.yaml"),
      "coordinator: https://new.example.com\n",
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toBeUndefined();

    fs.writeFileSync(
      path.join(workspace, ".crabbox.yaml"),
      "broker:\n  url: https://other.example.com\n",
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toBeUndefined();

    fs.writeFileSync(
      path.join(workspace, ".crabbox.yaml"),
      'broker:\n  url: https://bad.example.com\n  token: "bad\\ntoken"\n',
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toBeUndefined();

    fs.rmSync(path.join(workspace, ".crabbox.yaml"));
    fs.writeFileSync(
      path.join(cfgDir, "config.yaml"),
      "provider: aws\nbroker:\n  url: https://cli.example.com\n  token: cli_tok\n  access:\n    clientId: id-1\n    clientSecret: sec-1\n",
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home },
        "linux",
      ),
    ).toBeUndefined();

    fs.writeFileSync(
      path.join(cfgDir, "config.yaml"),
      "provider: aws\nbroker:\n  url: https://cli.example.com\n  token: cli_tok\n",
    );
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace }),
        { HOME: home, CF_ACCESS_CLIENT_ID: "id-1" },
        "linux",
      ),
    ).toBeUndefined();
    expect(
      resolveCoordinatorAuth(
        consoleSettings({
          mode: "observe",
          workspace,
          passEnv: ["CRABBOX_COORDINATOR", "CRABBOX_COORDINATOR_TOKEN"],
        }),
        {
          HOME: home,
          CRABBOX_COORDINATOR: "https://env.example.com",
          CRABBOX_COORDINATOR_TOKEN: "env_tok",
        },
        "linux",
      ),
    ).toBeUndefined();
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace, passEnv: ["CRABBOX_PROVIDER"] }),
        { HOME: home, CRABBOX_PROVIDER: "proxmox" },
        "linux",
      ),
    ).toBeUndefined();
    expect(
      resolveCoordinatorAuth(
        consoleSettings({ mode: "observe", workspace, passEnv: ["CRABBOX_MACHINE0_KEY"] }),
        { HOME: home, CRABBOX_MACHINE0_KEY: "m0_key" },
        "linux",
      ),
    ).toMatchObject({ url: "https://cli.example.com", token: "cli_tok" });

    const explicit = resolveCoordinatorAuth(
      consoleSettings({
        mode: "observe",
        workspace,
        coordinator: {
          url: "https://override.example.com/",
          token: "override_tok",
          mode: "registered",
        },
      }),
      { HOME: home },
      "linux",
    );
    expect(explicit).toMatchObject({
      url: "https://override.example.com",
      token: "override_tok",
      source: "config",
      mode: "registered",
    });
  });

  it("maps brokered control-plane commands and leaves list, direct providers, status without id, extend, and path traversal on CLI", () => {
    const auth: CoordinatorAuth = {
      url: "https://coord.example.com",
      token: "tok",
      source: "cli-config",
      mode: "managed",
      brokerProvider: "aws",
      defaultProvider: "aws",
    };

    expect(planCoordinatorRequest(planCommand({ action: "list" }), auth)).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "list", provider: "aws" }), auth),
    ).toBeUndefined();
    expect(planCoordinatorRequest(planCommand({ action: "whoami" }), auth)).toEqual({
      method: "GET",
      path: "/v1/whoami",
    });
    expect(planCoordinatorRequest(planCommand({ action: "history", limit: 10 }), auth)).toEqual({
      method: "GET",
      path: "/v1/runs?limit=10",
    });
    expect(
      planCoordinatorRequest(planCommand({ action: "history", id: "cbx_abcdef123456" }), auth),
    ).toEqual({
      method: "GET",
      path: "/v1/runs?leaseID=cbx_abcdef123456",
    });
    expect(
      planCoordinatorRequest(planCommand({ action: "events", runId: "cbx_abcdef123456" }), auth),
    ).toEqual({
      method: "GET",
      path: "/v1/leases/cbx_abcdef123456/events",
    });
    expect(
      planCoordinatorRequest(planCommand({ action: "events", runId: "run_123" }), auth),
    ).toEqual({
      method: "GET",
      path: "/v1/runs/run_123/events",
    });
    expect(
      planCoordinatorRequest(planCommand({ action: "checkpoint list" }), auth),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "checkpoint inspect", args: ["cp-1"] }), auth),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "checkpoint delete", id: "cp-1" }), auth),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(
        { ...planCommand({ action: "status", id: "lease-1" }), argv: ["status", "--json"] },
        auth,
      ),
    ).toBeUndefined();
    expect(planCoordinatorRequest(planCommand({ action: "status", id: "lease-1" }), auth)).toEqual({
      method: "GET",
      path: "/v1/leases/lease-1",
    });
    expect(planCoordinatorRequest(planCommand({ action: "inspect", id: "lease-1" }), auth)).toEqual(
      {
        method: "GET",
        path: "/v1/leases/lease-1?providerMetadata=authoritative",
      },
    );
    expect(
      planCoordinatorRequest(planCommand({ action: "extend", id: "lease-1", by: "30m" }), auth),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(
        planCommand({ action: "heartbeat", id: "lease-1", idleTimeout: "30m" }),
        auth,
      ),
    ).toEqual({
      method: "POST",
      path: "/v1/leases/lease-1/heartbeat",
      body: { idleTimeoutSeconds: 1800, expectedProvider: "aws" },
    });
    expect(
      planCoordinatorRequest(planCommand({ action: "stop", id: "lease-1" }), auth),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "stop", id: "lease-1" }), auth, {
        allowDirectRelease: true,
      }),
    ).toEqual({
      method: "POST",
      path: "/v1/leases/lease-1/release",
      body: { delete: true, expectedProvider: "aws" },
    });
    expect(planCoordinatorRequest(planCommand({ action: "whoami" }), auth)).toEqual({
      method: "GET",
      path: "/v1/whoami",
    });
    expect(
      planCoordinatorRequest(
        {
          ...planCommand({ action: "usage", scope: "org" }),
          argv: ["usage", "--json", "--scope", "org", "--org", "openclaw"],
        },
        auth,
      ),
    ).toEqual({
      method: "GET",
      path: "/v1/usage?scope=org&org=openclaw",
    });
    expect(
      planCoordinatorRequest(
        {
          ...planCommand({ action: "unshare", id: "lease-1" }),
          argv: ["unshare", "--json", "--id", "lease-1", "--org"],
        },
        auth,
      ),
    ).toEqual({
      method: "DELETE",
      path: "/v1/leases/lease-1/share",
      body: { org: true },
    });
    expect(
      planCoordinatorRequest(
        planCommand({ action: "status", id: "lease-1", provider: "proxmox" }),
        auth,
      ),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(
        planCommand({ action: "status", id: "lease-1", provider: "machine0" }),
        auth,
      ),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "status", id: "lease-1" }), {
        ...auth,
        brokerProvider: "aws",
        defaultProvider: "proxmox",
      }),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(
        {
          ...planCommand({ action: "inspect", id: "lease-1" }),
          argv: ["inspect", "--json", ".."],
        },
        auth,
      ),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "exec", id: "lease-1", command: ["ls"] }), auth),
    ).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "heartbeat", id: "lease-1" }), {
        ...auth,
        mode: "registered",
      }),
    ).toBeUndefined();
    expect(planCoordinatorRequest(planCommand({ action: "doctor" }), auth)).toBeUndefined();
    expect(
      planCoordinatorRequest(planCommand({ action: "doctor" }), auth, { allowHealthDoctor: true }),
    ).toEqual({ method: "GET", path: "/v1/health" });
  });

  it("refuses 3xx redirects with null exit code, cancels oversized streams, scrubs tokens, and redacts Daytona and secret-backed sshUser", async () => {
    const workspace = makeTempDir("cbx-ws-");
    const cfg = consoleSettings({
      mode: "observe",
      workspace,
      maxOutputKiB: 16,
      coordinator: { url: "https://coord.example.com", token: "secret-bearer-token" },
    });
    const auth = resolveCoordinatorAuth(cfg)!;
    const spec = planCommand({ action: "status", id: "lease-1" });
    const req = planCoordinatorRequest(spec, auth)!;

    const redirectFetch = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "https://evil.test" } }),
    );
    const redirected = await runCoordinator(
      cfg,
      spec,
      auth,
      req,
      new AbortController().signal,
      undefined,
      redirectFetch as typeof fetch,
    );
    expect(redirected.ok).toBe(false);
    expect(redirected.code).toBeNull();
    expect(redirected.stderr).toMatch(/redirect/i);

    let cancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10 * 1024).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });
    const hugeFetch = vi.fn(async () => new Response(hugeStream, { status: 200 }));
    const bounded = await runCoordinator(
      cfg,
      spec,
      auth,
      req,
      new AbortController().signal,
      undefined,
      hugeFetch as typeof fetch,
    );
    expect(bounded.ok).toBe(true);
    expect(bounded.droppedBytes).toBeGreaterThan(0);
    expect(cancelled).toBe(true);

    let capturedInit: RequestInit | undefined;
    const okFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedInit = init;
      return new Response(
        JSON.stringify({
          lease: {
            id: "lease-1",
            state: "active",
            provider: "daytona",
            sshUser: "dtn_live_secret_user_token",
          },
          other: { id: "lease-2", state: "active", provider: "aws", sshUser: "ubuntu" },
          secretTarget: {
            id: "lease-3",
            provider: "aws",
            authSecret: true,
            sshUser: "ephemeral-user",
          },
          leaked: "secret-bearer-token",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const ok = await runCoordinator(
      cfg,
      spec,
      auth,
      req,
      new AbortController().signal,
      undefined,
      okFetch as typeof fetch,
    );
    expect(ok.ok).toBe(true);
    expect(ok.state).toBe("succeeded");
    expect(capturedInit?.redirect).toBe("manual");
    const headers = capturedInit?.headers as Record<string, string> | undefined;
    expect(headers?.Authorization).toBe("Bearer secret-bearer-token");
    expect(ok.stdout).not.toContain("secret-bearer-token");
    expect(ok.stdout).not.toContain("dtn_live_secret_user_token");
    expect(ok.stdout).not.toContain("ephemeral-user");
    expect(ok.stdout).toContain("[redacted]");
    const body = JSON.parse(ok.stdout) as {
      lease: { sshUser: string };
      other: { sshUser: string };
      secretTarget: { sshUser: string };
    };
    expect(body.lease.sshUser).toBe("<token>");
    expect(body.other.sshUser).toBe("ubuntu");
    expect(body.secretTarget.sshUser).toBe("<token>");

    const truncatedFetch = vi.fn(
      async () =>
        new Response('{"provider":"daytona","sshUser":"truncated-daytona-secret","tail":', {
          status: 200,
        }),
    );
    const truncated = await runCoordinator(
      cfg,
      spec,
      auth,
      req,
      new AbortController().signal,
      undefined,
      truncatedFetch as typeof fetch,
    );
    expect(truncated.ok).toBe(true);
    expect(truncated.stdout).not.toContain("truncated-daytona-secret");
    expect(truncated.stdout).toContain('"sshUser":"<token>"');
  });

  it("refuses execution when transport or URL changes after approval and never spawns CLI in coordinator mode", async () => {
    const workspace = makeTempDir("cbx-ws-");
    const cfg = consoleSettings({
      mode: "review",
      workspace,
      transport: "coordinator",
      coordinator: { url: "https://coord.example.com", token: "tok" },
    });
    const spec = planCommand({ action: "heartbeat", id: "lease-1", idleTimeout: "30m" });
    let activeUrl = "https://coord.example.com";
    const cli = vi.fn();
    const runner = createConsoleRunner({
      cli: cli as unknown as NonNullable<Parameters<typeof createConsoleRunner>[0]>["cli"],
      resolveAuth: () => ({
        url: activeUrl,
        token: "tok",
        source: "cli-config",
        mode: "managed",
      }),
      fetchImpl: vi.fn(async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    const pinned: PinnedTransport = {
      kind: "coordinator",
      url: "https://coord.example.com/v1/leases/lease-1/heartbeat",
      method: "POST",
      path: "/v1/leases/lease-1/heartbeat",
      body: { idleTimeoutSeconds: 1800 },
      source: "cli-config",
      auth: {
        url: "https://coord.example.com",
        token: "tok",
        source: "cli-config",
        mode: "managed",
      },
    };
    activeUrl = "https://other.example.com";
    const mismatch = await runner(cfg, spec, new AbortController().signal, undefined, pinned);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.stderr).toMatch(/no longer matches/i);

    const execSpec = planCommand({ action: "exec", id: "lease-1", command: ["ls"] });
    const pinnedCli: PinnedTransport = {
      kind: "cli",
      binary: "crabbox",
      argv: execSpec.argv,
    };
    const blockedPinnedCli = await runner(
      cfg,
      execSpec,
      new AbortController().signal,
      undefined,
      pinnedCli,
    );
    expect(blockedPinnedCli.ok).toBe(false);
    expect(blockedPinnedCli.stderr).toMatch(/cannot run over coordinator HTTPS/i);
    expect(cli).not.toHaveBeenCalled();

    const unsupported = await runner(cfg, execSpec, new AbortController().signal);
    expect(unsupported.ok).toBe(false);
    expect(unsupported.code).toBeNull();
    expect(unsupported.stderr).toMatch(/cannot run over coordinator HTTPS/i);
    expect(cli).not.toHaveBeenCalled();

    const consoleRuntime = makeConsole(cfg);
    await expect(
      consoleRuntime.approval(
        {
          toolName: "crabbox_run",
          toolCallId: "call-exec",
          sessionKey: "agent:main:dashboard:one",
          sessionId: "one",
        },
        { action: "exec", id: "lease-1", command: ["ls"] },
      ),
    ).rejects.toThrow(/cannot run over coordinator HTTPS/i);
    consoleRuntime.close();
  });

  it("includes request body and omits coordinator tokens in preview and approval descriptions", async () => {
    const workspace = makeTempDir("cbx-ws-");
    const cfg = consoleSettings({
      mode: "review",
      workspace,
      coordinator: { url: "https://coord.example.com", token: "super-secret-coord-tok" },
    });
    const spec = planCommand({ action: "heartbeat", id: "lease-1", idleTimeout: "30m" });
    const preview = previewCoordinator(cfg, spec);
    expect(preview).toMatchObject({
      transport: "coordinator",
      method: "POST",
      url: "https://coord.example.com/v1/leases/lease-1/heartbeat",
      body: { idleTimeoutSeconds: 1800 },
      source: "config",
    });

    const consoleRuntime = makeConsole(cfg);
    const approval = await consoleRuntime.approval(
      {
        toolName: "crabbox_lease",
        toolCallId: "call-1",
        sessionKey: "agent:main:dashboard:one",
        sessionId: "one",
      },
      { action: "heartbeat", id: "lease-1", idleTimeout: "30m" },
    );
    expect(approval?.description).toContain(
      "https://coord.example.com/v1/leases/lease-1/heartbeat",
    );
    expect(approval?.description).toContain('"idleTimeoutSeconds":1800');
    expect(approval?.description).not.toContain("super-secret-coord-tok");
    consoleRuntime.close();
  });

  it("prefers an installed managed Crabbox binary over PATH when binary is unset", () => {
    const stateDir = makeTempDir("cbx-state-");
    const platform =
      process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    const exe = process.platform === "win32" ? "crabbox.exe" : "crabbox";
    const managed = path.join(stateDir, "tools", "crabbox", "0.85.1", `${platform}-${arch}`, exe);
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, "#!/bin/sh\necho 0.85.1\n", { mode: 0o755 });
    const prev = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    try {
      const cfg = consoleSettings({ mode: "observe" });
      expect(cfg.binary).toBe(managed);
    } finally {
      if (prev === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = prev;
      }
    }
  });
});
