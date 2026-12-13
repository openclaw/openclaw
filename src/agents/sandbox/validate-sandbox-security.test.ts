import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as boundaryPath from "../../infra/boundary-path.js";
import { withEnv } from "../../test-utils/env.js";
import { resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { resolveDefaultAgentWorkspaceDir } from "../workspace-default-path.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { buildSandboxCreateArgs } from "./container-allocation.js";
import { validateNetworkMode, validateSandboxSecurity } from "./validate-sandbox-security.js";

type SandboxSecurityConfig = Parameters<typeof validateSandboxSecurity>[0];

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("names the matching default and per-agent override in create-args refusals", () => {
  const [workspace, data] = directories("workspace", "workspace/data");
  const outside = "/srv/shared/reference:/reference:ro";
  const reserved = `${data}:/workspace/data:ro`;
  for (const [bind, setting] of [
    [outside, "dangerouslyAllowExternalBindSources"],
    [reserved, "dangerouslyAllowReservedContainerTargets"],
  ] as const) {
    const sandbox = { docker: { binds: [bind] } };
    for (const [source, agents] of [
      ["defaults", { defaults: { sandbox } }],
      ["entries.builder", { entries: { builder: { sandbox } } }],
      [
        "entries.builder",
        {
          defaults: { sandbox: { docker: { binds: sandbox.docker.binds, [setting]: true } } },
          entries: { builder: { sandbox: { docker: { [setting]: false } } } },
        },
      ],
    ] as const) {
      const cfg = resolveSandboxConfigForAgent({ agents }, "builder");
      expect(() =>
        buildSandboxCreateArgs({
          name: "sandbox-test",
          cfg: cfg.docker,
          scopeKey: "builder",
          bindSourceRoots: [workspace],
        }),
      ).toThrow(`agents.${source}.sandbox.docker.${setting}`);
    }
  }
});

function validateBindMounts(
  binds: string[] | undefined,
  options?: Omit<SandboxSecurityConfig, "binds">,
): void {
  validateSandboxSecurity({ ...options, binds });
}

function bindResult(bind: string, options?: Omit<SandboxSecurityConfig, "binds">) {
  return expect(() => validateBindMounts([bind], options));
}

function scopedBind(source: string, root: string, target = "/data:ro") {
  return bindResult(`${source}:${target}`, { allowedSourceRoots: [root] });
}

function expectAllowedBind(bind: string, options?: Omit<SandboxSecurityConfig, "binds">) {
  expect(validateBindMounts([bind], options)).toBeUndefined();
}

function directories(first: string, second: string) {
  const root = tempDirs.make("openclaw-bind-");
  const make = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return [make(first), make(second)] as const;
}

describe("credential binds", () => {
  it("blocks sensitive home credential paths", () => {
    withEnv({ HOME: "/home/tester" }, () => {
      for (const source of [
        "/home/tester/.aws/credentials",
        "/home/tester/.cargo/credentials.toml",
        "/home/tester/.config/gcloud",
        "/home/tester/.docker/config.json",
        "/home/tester/.gnupg/private-keys-v1.d",
        "/home/tester/.netrc",
        "/home/tester/.npm/_logs",
        "/home/tester/.ssh/config",
      ]) {
        bindResult(`${source}:/mnt/test:ro`).toThrow(/blocked path/);
      }
    });
  });

  it("still blocks OS-home credential paths when OPENCLAW_HOME points elsewhere", () => {
    withEnv({ HOME: "/home/tester", OPENCLAW_HOME: "/srv/openclaw-home" }, () => {
      bindResult("/home/tester/.gnupg/secring.gpg:/mnt/gnupg:ro").toThrow(
        'blocked path "/home/tester/.gnupg"',
      );
    });
  });

  it("blocks Windows USERPROFILE credential paths when HOME points elsewhere", () => {
    withEnv({ HOME: "D:\\Users\\shell-home", USERPROFILE: "C:\\Users\\tester" }, () => {
      bindResult("C:\\Users\\tester\\.docker\\config.json:/mnt/docker:ro").toThrow(
        'blocked path "C:/Users/tester/.docker"',
      );
    });
  });
});

describe.runIf(process.platform !== "win32")(
  "sandbox create args for a root-home workspace",
  () => {
    const workspace = "/root/.openclaw/workspace";
    const createArgs = (source: string, allowExternal = false, allowedRoots = [workspace]) =>
      buildSandboxCreateArgs({
        name: "root-workspace-test",
        scopeKey: "root-workspace-test",
        cfg: {
          ...resolveSandboxConfigForAgent().docker,
          binds: [`${source}:/data:ro`],
          dangerouslyAllowExternalBindSources: allowExternal,
        },
        bindSourceRoots: allowedRoots,
      });

    it("accepts a bind inside the workspace when /root is the Gateway home", () => {
      withEnv({ HOME: "/root", OPENCLAW_HOME: undefined }, () => {
        expect(() => createArgs(`${workspace}/data`)).not.toThrow();
      });
    });

    it("blocks /root workspace binds when the Gateway home is elsewhere", () => {
      withEnv({ HOME: "/home/bob", OPENCLAW_HOME: undefined }, () => {
        expect(() => createArgs(`${workspace}/data`)).toThrow('blocked path "/root"');
      });
    });

    it("keeps credentials and workspace parents blocked even with external binds enabled", () => {
      withEnv({ HOME: "/root", OPENCLAW_HOME: undefined }, () => {
        for (const source of ["/root/.ssh", "/root/.aws", "/root/.openclaw", "/root"]) {
          expect(() => createArgs(source, true)).toThrow('blocked path "/root"');
        }
        expect(() => createArgs("/root/.ssh")).toThrow(
          `Use a path inside an allowed workspace (${workspace}).`,
        );
        expect(() => createArgs(`${workspace}/data`, true, ["/srv/workspace"])).toThrow(
          'blocked path "/root"',
        );
      });
    });

    it.each([
      { name: "non-default agent", agentId: "ops", root: "/root/.openclaw/workspace-ops" },
      {
        name: "named profile",
        profile: "audit-fixture",
        root: "/root/.openclaw-audit-fixture/workspace",
      },
      {
        name: "custom state directory",
        state: "/root/fixture-state",
        root: "/root/fixture-state/workspace",
      },
      {
        name: "custom workspace",
        workspace: "/root/project-workspace",
        root: "/root/project-workspace",
      },
    ])(
      "accepts the resolved $name workspace",
      ({ agentId, profile, state, workspace: configuredWorkspace, root }) => {
        withEnv(
          {
            HOME: "/root",
            OPENCLAW_HOME: undefined,
            OPENCLAW_PROFILE: profile,
            OPENCLAW_STATE_DIR: state,
            OPENCLAW_CONFIG_PATH: undefined,
            OPENCLAW_WORKSPACE_DIR: undefined,
          },
          () => {
            const resolved =
              agentId || configuredWorkspace
                ? resolveAgentWorkspaceDir(
                    { agents: { entries: { main: { workspace: configuredWorkspace }, ops: {} } } },
                    agentId ?? "main",
                  )
                : resolveDefaultAgentWorkspaceDir();
            expect(resolved).toBe(root);
            expect(() => createArgs(`${root}/data`, false, [resolved])).not.toThrow();
          },
        );
      },
    );

    it.each([
      ["OPENCLAW_STATE_DIR", "state-fixture"],
      ["OPENCLAW_CONFIG_PATH", "config-fixture.json"],
    ])("denies a mount covering %s inside the workspace", (setting, leaf) => {
      const parent = `${workspace}/private-fixture`;
      const protectedPath = `${parent}/${leaf}`;
      withEnv(
        {
          HOME: "/root",
          OPENCLAW_HOME: undefined,
          OPENCLAW_STATE_DIR: undefined,
          OPENCLAW_CONFIG_PATH: undefined,
          [setting]: protectedPath,
        },
        () => {
          expect(() => createArgs(parent, true)).toThrow(`covers blocked path "${protectedPath}"`);
          expect(() => createArgs(protectedPath)).toThrow(
            `targets blocked path "${protectedPath}"`,
          );
          expect(() => createArgs(`${workspace}/data`)).not.toThrow();
        },
      );
    });

    it("does not admit Gateway-owned state directories named as workspaces", () => {
      const state = "/root/fixture-state";
      const owned = `${state}/agents`;
      withEnv({ HOME: "/root", OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: state }, () => {
        expect(() => createArgs(`${owned}/data`, true, [owned])).toThrow(`blocked path "${state}"`);
      });
    });

    it("does not admit a resolved credential directory inside a workspace", () => {
      const fixturePath = `${workspace}/credential-fixture`;
      const realResolve = boundaryPath.resolvePathViaExistingAncestorSync;
      const resolve = vi
        .spyOn(boundaryPath, "resolvePathViaExistingAncestorSync")
        .mockImplementation((candidate) =>
          candidate === "/root/.ssh" ? fixturePath : realResolve(candidate),
        );
      try {
        withEnv({ HOME: "/root", OPENCLAW_HOME: undefined }, () => {
          expect(() => createArgs(fixturePath)).toThrow(`blocked path "${fixturePath}"`);
        });
      } finally {
        resolve.mockRestore();
      }
    });

    it("names only workspace roots that the bind policy accepts", () => {
      const safe = "/root/project-workspace";
      const unsafe = "/root/protected-workspace";
      withEnv(
        {
          HOME: "/root",
          OPENCLAW_HOME: undefined,
          OPENCLAW_STATE_DIR: `${unsafe}/state`,
          OPENCLAW_CONFIG_PATH: undefined,
        },
        () => {
          expect(() =>
            createArgs("/root/elsewhere", true, [unsafe, "/root", "/etc", safe]),
          ).toThrow(`Use a path inside an allowed workspace (${safe}).`);
        },
      );
    });

    it("blocks a workspace source that resolves outside the workspace", () => {
      const source = `${workspace}/alias/data`;
      const realResolve = boundaryPath.resolvePathViaExistingAncestorSync;
      const resolve = vi
        .spyOn(boundaryPath, "resolvePathViaExistingAncestorSync")
        .mockImplementation((candidate) =>
          candidate === source ? "/srv/outside/data" : realResolve(candidate),
        );
      try {
        withEnv({ HOME: "/root", OPENCLAW_HOME: undefined }, () => {
          expect(() => createArgs(source, true)).toThrow('blocked path "/root"');
        });
      } finally {
        resolve.mockRestore();
      }
    });
  },
);

describe("validateBindMounts", () => {
  it.runIf(process.platform !== "win32")(
    "distinguishes literal backslash roots and symlink escapes",
    () => {
      const root = tempDirs.make("openclaw-literal-bind-");
      const literal = join(root, "a\\b");
      const slash = join(root, "a/b");
      mkdirSync(literal);
      mkdirSync(slash, { recursive: true });
      symlinkSync(slash, join(literal, "escape"));
      scopedBind(literal, literal).not.toThrow();
      for (const source of [slash, join(literal, "escape/missing")]) {
        scopedBind(source, literal).toThrow("outside allowed roots");
      }
    },
  );

  it.each([undefined, []])("allows absent binds: %s", (binds) => {
    expect(validateBindMounts(binds)).toBeUndefined();
  });

  it("blocks dangerous bind source paths", () => {
    for (const [bind, expected] of [
      ["/:/mnt/host", /covers blocked path "\/"/],
      ["/etc/passwd:/mnt/passwd:ro", /targets blocked path "\/etc"/],
      ["/proc:/proc:ro", /blocked path "\/proc"/],
      ["/var/run/docker.sock:/var/run/docker.sock", /docker\.sock/],
      ["/run/docker.sock:/run/docker.sock", /docker\.sock/],
      ["/run:/run", /blocked path/],
      ["/var/run:/var/run", /blocked path/],
      ["/home/user/../../etc/shadow:/mnt/shadow", /blocked path "\/etc"/],
      ["//etc//passwd:/mnt/passwd", /blocked path "\/etc"/],
    ] as const) {
      bindResult(bind).toThrow(expected);
    }
  });

  it("blocks allowed source roots that cover blocked descendants", () => {
    withEnv({ HOME: "/home/tester" }, () => {
      for (const [root, blockedPath] of [
        ["/var", "/var/run"],
        ["/home/tester", "/home/tester/.aws"],
      ] as const) {
        const bind = `${root}:/mnt:ro`;
        bindResult(bind, { allowedSourceRoots: [root] }).toThrow(
          `covers blocked path "${blockedPath}"`,
        );
      }
    });
  });

  it("compares Windows allowed roots case-insensitively", () => {
    expectAllowedBind("d:/DATA/OpenClaw/src:/src:ro", { allowedSourceRoots: ["D:/data/openclaw"] });
    scopedBind("D:/other/project", "d:/data/openclaw", "/src:ro").toThrow(/outside allowed roots/);
  });

  it("blocks credential binds through canonical home aliases", () => {
    if (process.platform === "win32") {
      return;
    }

    const [realHome, aliasParent] = directories("real-home", "alias-parent");
    const aliasHome = join(aliasParent, "home");
    mkdirSync(join(realHome, ".docker"));
    symlinkSync(realHome, aliasHome);
    withEnv({ HOME: aliasHome }, () => {
      const bind = `${join(realHome, ".docker", "config.json")}:/mnt/docker:ro`;
      bindResult(bind).toThrow(/credential paths/);
    });
  });

  it.each([
    ["/etc", "passwd", "blocked path"],
    [null, "not-yet-created", "outside allowed roots"],
    ["/var/run", "openclaw-not-created", "blocked path"],
  ] as const)("blocks symlink escape into %s/%s", (destination, leaf, error) => {
    if (process.platform === "win32") {
      return;
    }
    const [workspace, outside] = directories("workspace", "outside");
    const link = join(workspace, "escape");
    symlinkSync(destination ?? outside, link);
    scopedBind(join(link, leaf), workspace, "/mnt/data:ro").toThrow(error);
  });

  it.runIf(process.platform !== "win32")(
    "validates the exact spaced source and target instead of a trimmed sibling",
    () => {
      const [plain, spaced] = directories("allowed", "allowed ");
      scopedBind(spaced, spaced, "/workspace ").not.toThrow();
      scopedBind(spaced, plain, "/data").toThrow("outside allowed roots");
      bindResult(`${plain}:/workspace`).toThrow("reserved container path");
      bindResult(` ${plain}:/data`).toThrow("non-absolute");
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks spaced source symlinks against blocked and allowed roots",
    () => {
      const [allowed, outside] = directories("allowed", "outside");
      for (const [name, destination, error] of [
        ["blocked", "/etc", "blocked path"],
        ["external", outside, "outside allowed roots"],
      ] as const) {
        mkdirSync(join(allowed, name));
        symlinkSync(destination, join(allowed, `${name} `));
        scopedBind(join(allowed, `${name} `), allowed, "/data").toThrow(error);
      }
    },
  );

  it("rejects non-absolute source paths (relative or named volumes)", () => {
    for (const source of ["../etc/passwd:/mnt/passwd", "etc/passwd:/mnt/passwd", "myvol:/mnt"]) {
      expect(() => validateBindMounts([source]), source).toThrow(/non-absolute/);
    }
  });

  it("blocks reserved container target paths by default", () => {
    const projectRoot = tempDirs.make("openclaw-sbx-reserved-default-");
    expect(() =>
      validateBindMounts([`${projectRoot}:/workspace:rw`, `${projectRoot}:/agent/cache:rw`]),
    ).toThrow(/reserved container path/);
  });

  it.each([
    ["project rw", "ROOT/source:/source:rw", {}],
    ["non-sensitive parent", "/var/data:/data", {}],
    ["Windows forward slash", "D:/data/openclaw/src:/src:ro", {}],
    ["Windows backslash", "D:\\data\\openclaw\\output:/output:rw", {}],
    ["allowed root", "ROOT/cache:/data:ro", {}],
    [
      "outside-root override",
      "ROOT/../external:/data:ro",
      { dangerouslyAllowExternalBindSources: true },
    ],
    [
      "reserved-target override",
      "ROOT:/workspace:rw",
      { dangerouslyAllowReservedContainerTargets: true },
    ],
  ] as const)("accepts %s", (name, binds, options) => {
    const [root] = directories("allowed", "external");
    const allowedSourceRoots =
      name === "allowed root" || name === "outside-root override" ? [root] : undefined;
    expectAllowedBind(binds.replace("ROOT", root), { allowedSourceRoots, ...options });
  });
});

describe("validateNetworkMode", () => {
  it.each(["my-custom-network", undefined])("allows network %s", (mode) => {
    expect(validateNetworkMode(mode)).toBeUndefined();
  });
  it.each(["HOST", "CONTAINER:ABC123"])("blocks network %s", (mode) => {
    const suffix = mode.toLowerCase().startsWith("container:") ? " by default" : "";
    expect(() => validateNetworkMode(mode), mode).toThrow(
      `network mode "${mode}" is blocked${suffix}`,
    );
  });

  it("allows container namespace joins with explicit dangerous override", () => {
    expect(
      validateNetworkMode("container:abc123", { allowContainerNamespaceJoin: true }),
    ).toBeUndefined();
  });
});

describe("profile hardening", () => {
  it.each(["seccomp", "apparmor"] as const)("blocks unconfined %s profiles", (name) => {
    const profile = "Unconfined";
    const config = name === "seccomp" ? { seccompProfile: profile } : { apparmorProfile: profile };
    expect(() => validateSandboxSecurity(config)).toThrow(
      `${name} profile "${profile}" is blocked`,
    );
  });
});

describe("validateSandboxSecurity", () => {
  it("passes with safe config", () => {
    const projectRoot = tempDirs.make("openclaw-sbx-safe-config-");
    expect(
      validateSandboxSecurity({
        binds: [`${projectRoot}:/src:rw`],
        network: "none",
        seccompProfile: "/tmp/seccomp.json",
        apparmorProfile: "openclaw-sandbox",
      }),
    ).toBeUndefined();
  });
});
