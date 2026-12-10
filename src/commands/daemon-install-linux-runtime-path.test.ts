import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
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
  const root = dirs.make("linux-runtime-alias-");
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
  expect(mergeServicePath("/usr/bin", undefined, undefined, "linux", "/opt/node/bin/node")).toBe(
    "/opt/node/bin:/usr/bin",
  );
  expect(mergeServicePath("/usr/bin", undefined, undefined, "linux")).toBe("/usr/bin");
});

it("keeps /bin in a child's PATH even if the Linux host merges it with /usr/bin", () => {
  const installed = "/bin:/opt/tools:/usr/bin:/usr/bin";
  expect(mergeServicePath("/usr/bin:/bin", installed, undefined, "linux", "/usr/bin/node")).toBe(
    "/usr/bin:/bin:/opt/tools",
  );
});
