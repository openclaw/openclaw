import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { auditGatewayInstallPreservation } from "../daemon/service-audit-preservation.js";
import type { ServiceDefinitionDrift } from "../daemon/service-audit-types.js";
import { mergeServicePath } from "../daemon/service-path-policy.js";
import { buildGatewayInstallPlan } from "./daemon-install-helpers.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["node", "bun"] as const)(
  "regenerates a Linux service using its explicit %s runtime",
  async (runtime) => {
    const home = dirs.make("linux-runtime-service-");
    const entrypoint = path.join(home, "dist", "index.js");
    fs.mkdirSync(path.dirname(entrypoint));
    fs.writeFileSync(entrypoint, "");
    const active = "/opt/openclaw-selected/bin";
    const executable = active + "/" + runtime;
    const params = {
      runtime,
      runtimePath: executable,
      serviceCli: { executable, entrypoint },
      env: { HOME: home, OPENCLAW_STATE_DIR: home },
      config: {},
      platform: "linux" as const,
      port: 18789,
    };
    const fresh = await buildGatewayInstallPlan(params);
    const saved = "/opt/retired:/opt/tools:" + active + ":" + active;
    let installed = saved;
    for (let pass = 0; pass < 2; pass++) {
      const existingCommand = {
        programArguments: fresh.programArguments,
        environment: { PATH: installed },
      };
      const plan = await buildGatewayInstallPlan({
        ...params,
        existingCommand,
        existingEnvironment: existingCommand.environment,
      });
      const findings: ServiceDefinitionDrift[] = [];
      auditGatewayInstallPreservation(existingCommand, plan, "linux", findings);
      expect(findings).toEqual([]);
      const entries = plan.environment.PATH!.split(":");
      expect(entries[0]).toBe(active);
      expect(entries.filter((e) => [active, "/opt/retired", "/opt/tools"].includes(e))).toEqual([
        active,
        "/opt/retired",
        "/opt/tools",
      ]);
      if (pass > 0) {
        expect(plan.environment.PATH).toBe(installed);
      }
      installed = plan.environment.PATH!;
    }
  },
);

it("collapses known runtime aliases without reordering custom entries", () => {
  const root = dirs.make(
    "linux-runtime-alias-",
    process.platform === "linux" ? "/var/tmp" : undefined,
  );
  fs.mkdirSync(path.join(root, "bin"));
  fs.symlinkSync(path.join(root, "bin"), path.join(root, "current"), "junction");
  const posixRoot = "/" + path.relative(path.parse(root).root, root).split(path.sep).join("/");
  const active = posixRoot + "/current";
  const alias = posixRoot + "/bin";
  const saved = "/opt/custom:" + alias + ":" + active;
  const executable = active + "/node";
  const environment = {
    PATH: mergeServicePath(
      alias + ":" + active + ":/opt/custom",
      saved,
      undefined,
      "linux",
      executable,
    ),
  };
  const native = process.platform === "linux";
  expect(environment.PATH).toBe([active, "/opt/custom", ...(native ? [] : [alias])].join(":"));
  const programArguments = [executable, "/opt/openclaw/dist/index.js", "gateway"];
  const command = { programArguments, environment: { PATH: saved } };
  for (const [replacement, accepted] of [
    [alias + ":/opt/custom", native],
    ["/opt/custom:" + alias, false],
    [active, false],
  ] as const) {
    const findings: ServiceDefinitionDrift[] = [];
    auditGatewayInstallPreservation(
      command,
      { programArguments, environment: { PATH: replacement } },
      "linux",
      findings,
    );
    expect(findings.some((item) => item.key === "Environment.PATH")).toBe(!accepted);
  }
});

it("adds a runtime absent from a Linux PATH without requiring an executable for legacy callers", () => {
  expect(mergeServicePath("", undefined, undefined, "linux", "/opt/bun/bin/bun")).toBe(
    "/opt/bun/bin",
  );
  expect(mergeServicePath("/usr/bin", undefined, undefined, "linux", "/opt/node//bin/node")).toBe(
    "/opt/node/bin:/usr/bin",
  );
  expect(mergeServicePath("/usr/bin", undefined, undefined, "linux")).toBe("/usr/bin");
});

it.skipIf(process.platform !== "linux")(
  "prioritizes a runtime under HOME without admitting unrelated working-directory paths",
  () => {
    const home = "/home/service-path-fixture";
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
    const tmp = vi.spyOn(os, "tmpdir").mockReturnValue("/tmp/service-path-fixture");
    try {
      const dir = home + "/.nvm/versions/node/v24/bin";
      expect(
        mergeServicePath(
          "/usr/bin",
          home + "/other-tools",
          undefined,
          "linux",
          dir + "/node",
          home,
        ),
      ).toBe(dir + ":/usr/bin");
    } finally {
      cwd.mockRestore();
      tmp.mockRestore();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "keeps the standard runtime bin below the installer cwd",
  () => {
    const safeBin = dirs.make("standard-runtime-bin-");
    const stat = fs.statSync;
    const metadata = vi
      .spyOn(fs, "statSync")
      .mockImplementation((target, options) =>
        stat(target === "/usr/local/bin" ? safeBin : target, options),
      );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue("/usr/local");
    try {
      expect(
        mergeServicePath(
          "/usr/bin:/usr/local/bin",
          undefined,
          undefined,
          "linux",
          "/usr/local/bin/node",
        ),
      ).toBe("/usr/local/bin:/usr/bin");
    } finally {
      cwd.mockRestore();
      metadata.mockRestore();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "uses the same directory as the executable through a symlink followed by ..",
  () => {
    const root = dirs.make("linux-runtime-parent-", "/var/tmp");
    fs.mkdirSync(path.join(root, "version/lib"), { recursive: true });
    fs.mkdirSync(path.join(root, "version/bin"));
    fs.symlinkSync(path.join(root, "version/lib"), path.join(root, "current"));
    const executable = root + "/current/../bin/node";
    const result = mergeServicePath(
      "/usr/bin",
      root + "/version/bin",
      undefined,
      "linux",
      executable,
    )!;
    expect(fs.realpathSync.native(result.split(":")[0]!)).toBe(root + "/version/bin");
    expect(result.split(":")).toHaveLength(2);
  },
);

it.each([
  ["/usr/bin", "/usr/bin:/bin:/opt/tools"],
  ["/bin", "/bin:/opt/tools:/usr/bin:/usr/bin"],
])("retains both standard search paths when selecting %s/node", (dir, expected) => {
  const installed = "/bin:/opt/tools:/usr/bin:/usr/bin";
  expect(mergeServicePath("/usr/bin:/bin", installed, undefined, "linux", dir + "/node")).toBe(
    expected,
  );
});

it.each(process.platform === "linux" ? ["delimiter", "writable", "temporary"] : ["delimiter"])(
  "keeps the service executable without adding a %s runtime directory to child PATH",
  async (kind) => {
    const home = dirs.make("linux-service-path-");
    const dir =
      kind === "delimiter"
        ? "/opt/release:blue/bin"
        : kind === "writable"
          ? dirs.make("linux-runtime-mode-", "/var/tmp")
          : home;
    if (kind === "writable") {
      fs.chmodSync(dir, 0o777);
    }
    const entrypoint = path.join(home, "dist", "index.js");
    fs.mkdirSync(path.dirname(entrypoint));
    fs.writeFileSync(entrypoint, "");
    const executable = dir + "/node";
    const custom = "/opt/retained-tools";
    const saved = kind === "delimiter" ? custom : dir + ":" + custom;
    const plan = await buildGatewayInstallPlan({
      existingEnvironment: { PATH: saved },
      runtime: "node",
      runtimePath: executable,
      serviceCli: { executable, entrypoint },
      env: { HOME: home, OPENCLAW_STATE_DIR: home },
      config: {},
      platform: "linux",
      port: 18789,
    });
    expect(plan.programArguments[0]).toBe(executable);
    const parts = plan.environment.PATH!.split(":");
    expect(parts).toContain("/usr/bin");
    const command = { programArguments: plan.programArguments, environment: { PATH: saved } };
    for (const keepCustom of [true, false]) {
      const findings: ServiceDefinitionDrift[] = [];
      const PATH = parts.filter((part) => keepCustom || part !== custom).join(":");
      auditGatewayInstallPreservation(
        command,
        { ...plan, environment: { PATH } },
        "linux",
        findings,
      );
      expect(findings.some((finding) => finding.key === "Environment.PATH")).toBe(!keepCustom);
    }
    for (const part of dir.split(":")) {
      expect(parts).not.toContain(part);
    }
  },
);
