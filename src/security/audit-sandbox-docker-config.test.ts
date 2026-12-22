import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { getBlockedNetworkModeReason } from "../agents/sandbox/network-mode.js";
import type { OpenClawConfig } from "../config/config.js";
import type { SandboxDockerSettings } from "../config/types.sandbox.js";
import { withEnv, withEnvAsync } from "../test-utils/env.js";
import {
  collectSandboxDangerousConfigFindings,
  collectSandboxDockerNoopFindings,
} from "./audit-extra.sync.js";

const image = { image: "ghcr.io/example/sandbox:latest" };
const finding = (suffix: string, extra = {}) =>
  expect.objectContaining({ checkId: `sandbox.${suffix}`, ...extra });
function sandboxConfig(docker: SandboxDockerSettings, mode: "all" | "off" = "all"): OpenClawConfig {
  return { agents: { defaults: { sandbox: { mode, docker } } } };
}
function collect(cfg: OpenClawConfig) {
  return [...collectSandboxDockerNoopFindings(cfg), ...collectSandboxDangerousConfigFindings(cfg)];
}

describe("security audit sandbox docker config", () => {
  afterEach(() => vi.restoreAllMocks());

  it("evaluates sandbox docker config findings", async () => {
    const isolatedHome = path.join(os.tmpdir(), "openclaw-security-audit-home");
    vi.spyOn(os, "homedir").mockReturnValue(isolatedHome);
    await withEnvAsync({ HOME: isolatedHome, USERPROFILE: isolatedHome }, async () => {
      expect(collect(sandboxConfig(image, "off"))).toContainEqual(
        finding("docker_config_mode_off"),
      );
      const enabled = sandboxConfig(image, "off");
      enabled.agents = { ...enabled.agents, entries: { ops: { sandbox: { mode: "all" } } } };
      expect(collect(enabled)).not.toContainEqual(finding("docker_config_mode_off"));

      const cases: Array<[SandboxDockerSettings, string[]]> = [
        [
          {
            binds: ["/etc/passwd:/mnt/passwd:ro", "/run:/run"],
            network: "host",
            seccompProfile: "unconfined",
            apparmorProfile: "unconfined",
          },
          ["bind_mount", "network_mode", "seccomp_profile", "apparmor_profile"],
        ],
        [
          { binds: [path.join(isolatedHome, ".docker", "config.json") + ":/mnt/docker:ro"] },
          ["bind_mount"],
        ],
        [{ network: "container:peer" }, ["network_mode"]],
      ];
      for (const [docker, suffixes] of cases) {
        const findings = collect(sandboxConfig(docker));
        for (const suffix of suffixes) {
          expect(findings).toContainEqual(finding(`dangerous_${suffix}`, { severity: "critical" }));
        }
      }
      expect(
        collect(sandboxConfig({ binds: ["D:/data/openclaw/src:/src:ro"] })),
      ).not.toContainEqual(finding("bind_mount_non_absolute"));
    });
  });

  it("warns about refused binds using each agent's effective workspace and flags", () => {
    const workspace = path.join(os.tmpdir(), "openclaw-audit-bind-workspace");
    const binds = ["/srv/shared/reference:/reference:ro", `${workspace}/data:/workspace/data:ro`];
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { workspace, sandbox: { mode: "all", workspaceAccess: "rw", docker: { binds } } },
        entries: {
          main: { workspace },
          allowed: {
            sandbox: {
              docker: {
                dangerouslyAllowExternalBindSources: true,
                dangerouslyAllowReservedContainerTargets: true,
              },
            },
          },
        },
      },
    };
    const findings = collect(cfg).filter(({ checkId }) => checkId === "sandbox.refused_bind_mount");
    expect(findings).toEqual([
      finding("refused_bind_mount", {
        severity: "warn",
        detail: expect.stringContaining(
          "agents.defaults.sandbox.docker.dangerouslyAllowExternalBindSources",
        ),
      }),
      finding("refused_bind_mount", {
        severity: "warn",
        detail: expect.stringContaining(
          "agents.defaults.sandbox.docker.dangerouslyAllowReservedContainerTargets",
        ),
      }),
    ]);
  });

  it("warns about the Podman init bind conflict only for the affected backend", () => {
    const workspace = path.join(os.tmpdir(), "openclaw-audit-bind-workspace");
    const bind = `${workspace}/runtime:/run:ro`;
    const findings = collect({
      agents: {
        defaults: { sandbox: { mode: "all", workspaceAccess: "rw", docker: { binds: [bind] } } },
        entries: { pod: { workspace, sandbox: { backend: "Podman" } }, docker: { workspace } },
      },
    }).filter(({ checkId }) => checkId === "sandbox.refused_bind_mount");

    expect(findings).toEqual([
      finding("refused_bind_mount", {
        detail: expect.stringMatching(/Agent "pod".*\/run\/podman-init/u),
      }),
    ]);
  });

  it("reports canonical agent paths for docker sandbox findings", () => {
    const config: OpenClawConfig = {
      agents: {
        entries: {
          ops: {
            sandbox: { mode: "off", docker: { ...image, binds: ["/etc/passwd:/mnt/passwd:ro"] } },
          },
        },
      },
    };
    const findings = collect(config);
    for (const [suffix, field] of [
      ["docker_config_mode_off", ""],
      ["dangerous_bind_mount", ".binds"],
    ] as const) {
      expect(findings).toContainEqual(
        finding(suffix, {
          detail: expect.stringContaining(`agents.entries.ops.sandbox.docker${field}`),
        }),
      );
    }
  });

  it.runIf(process.platform !== "win32")(
    "reports blocked root binds, not the root-home workspace",
    () => {
      const workspace = "/root/.openclaw/workspace";
      const bind = `${workspace}/data:/data:ro`;
      const configPath = `${workspace}/private-fixture/config.json`;
      withEnv(
        {
          HOME: "/root",
          OPENCLAW_HOME: undefined,
          OPENCLAW_STATE_DIR: undefined,
          OPENCLAW_CONFIG_PATH: configPath,
        },
        () => {
          const dangerousBinds = (root: string, binds: string[]) =>
            collect({
              agents: {
                defaults: {
                  workspace: root,
                  sandbox: { mode: "all", workspaceAccess: "rw", docker: { binds } },
                },
              },
            }).filter(({ checkId }) => checkId === "sandbox.dangerous_bind_mount");
          expect(
            dangerousBinds(workspace, [
              bind,
              "/root/.ssh:/ssh:ro",
              `${workspace}/private-fixture:/private:ro`,
            ]),
          ).toEqual([
            finding("dangerous_bind_mount", {
              severity: "critical",
              detail: expect.stringContaining("/root/.ssh:/ssh:ro"),
            }),
            finding("dangerous_bind_mount", {
              severity: "critical",
              detail: expect.stringContaining(`covers blocked path "${configPath}"`),
            }),
          ]);
          expect(dangerousBinds("/root/other-workspace", [bind])).toEqual([
            finding("dangerous_bind_mount", {
              severity: "critical",
              detail: expect.stringContaining(bind),
            }),
          ]);
        },
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "audits inherited root-home binds against active workspaces and protects nested state",
    () => {
      const workspace = "/root/active-workspace";
      const state = `${workspace}/state-fixture`;
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { sandbox: { mode: "all", docker: { binds: [`${state}:/data:ro`] } } },
          entries: {
            active: { workspace },
            inactive: { workspace: "/root/inactive-workspace", sandbox: { mode: "off" } },
          },
        },
      };
      withEnv({ HOME: "/root", OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: undefined }, () => {
        expect(collect(cfg)).not.toContainEqual(finding("dangerous_bind_mount"));
      });
      withEnv({ HOME: "/root", OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: state }, () => {
        expect(collect(cfg)).toContainEqual(
          finding("dangerous_bind_mount", {
            severity: "critical",
            detail: expect.stringContaining(`targets blocked path "${state}"`),
          }),
        );
      });
    },
  );
});

it.each([
  "slirp4netns:allow_host_loopback=true",
  "pasta:--map-gw",
  "pasta:--map-host-loopback=10.0.2.2",
  "pasta:-T,8080",
])("reports Podman host access through %s, including inherited settings", (network) => {
  const docker = { network, dangerouslyAllowContainerNamespaceJoin: true };
  for (const cfg of [
    {
      agents: {
        defaults: { sandbox: { backend: "podman", docker, dangerous_network_mode: true } },
      },
    },
    {
      agents: {
        defaults: { sandbox: { backend: "podman" } },
        entries: { ops: { sandbox: { docker } } },
      },
    },
    {
      agents: {
        defaults: { sandbox: { docker } },
        entries: { ops: { sandbox: { backend: "Podman" } } },
      },
    },
  ]) {
    const findings = collectSandboxDangerousConfigFindings(cfg);
    expect(findings).toContainEqual(
      finding("dangerous_network_mode", {
        severity: "critical",
        detail: expect.stringContaining(network),
      }),
    );
    expect(
      findings.find((entry) => entry.checkId === "sandbox.dangerous_network_mode")?.remediation,
    ).not.toContain("dangerouslyAllowContainerNamespaceJoin");
  }
  expect(collect(sandboxConfig(docker))).not.toContainEqual(finding("dangerous_network_mode"));
});

it("directs shared Podman network remediation to effective defaults", () => {
  const sandbox = { docker: { network: "pasta:--map-gw" }, dangerous_network_mode: false };
  const cfg: OpenClawConfig = {
    agents: {
      defaults: { sandbox },
      entries: {
        ops: {
          sandbox: {
            backend: "podman",
            scope: "shared",
            docker: { network: "none" },
            dangerous_network_mode: true,
          },
        },
      },
    },
  };
  const networkFinding = collectSandboxDangerousConfigFindings(cfg).find(
    (entry) => entry.checkId === "sandbox.dangerous_network_mode",
  );
  expect(networkFinding?.remediation).toContain("agents.defaults.sandbox.docker.network");
  expect(networkFinding?.remediation).toContain(
    "agents.defaults.sandbox.dangerous_network_mode=true",
  );
  expect(networkFinding?.remediation).not.toContain("agents.entries.ops");
  sandbox.dangerous_network_mode = true;
  const resolved = resolveSandboxConfigForAgent(cfg, "ops");
  expect(
    getBlockedNetworkModeReason({
      network: resolved.docker.network,
      backend: resolved.backend,
      allowDangerousNetworkMode: resolved.dangerous_network_mode,
    }),
  ).toBeNull();
  expect(collectSandboxDangerousConfigFindings(cfg)).toContainEqual(
    finding("dangerous_network_mode", { severity: "critical" }),
  );
  sandbox.docker.network = "none";
  expect(collectSandboxDangerousConfigFindings(cfg)).not.toContainEqual(
    finding("dangerous_network_mode"),
  );
});

it("audits effective Podman networks without flagging safe or Docker overrides", () => {
  const unsafe = { network: "slirp4netns:allow_host_loopback=true" };
  const safe = { network: "none" };
  for (const cfg of [
    {
      agents: {
        defaults: { sandbox: { docker: unsafe } },
        entries: { ops: { sandbox: { backend: "podman", docker: safe } } },
      },
    },
    {
      agents: {
        defaults: { sandbox: { backend: "podman" } },
        entries: { ops: { sandbox: { backend: "docker", docker: unsafe } } },
      },
    },
    {
      agents: {
        defaults: { sandbox: { backend: "podman", scope: "shared" as const, docker: safe } },
        entries: { ops: { sandbox: { docker: unsafe } } },
      },
    },
  ]) {
    expect(collectSandboxDangerousConfigFindings(cfg)).not.toContainEqual(
      finding("dangerous_network_mode"),
    );
  }
});
