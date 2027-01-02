import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { expect } from "vitest";
import { parse } from "yaml";
import { createCommandTest } from "../helpers/command-fixture.js";
import { requireNodeTool } from "../helpers/node-toolchain.js";

const test = createCommandTest();
const workflowPath = ".github/workflows/openclaw-live-and-e2e-checks-reusable.yml";
const fixturePath = fileURLToPath(
  new URL("./fixtures/openshell-workflow-lifecycle.ts", import.meta.url),
);
const namespace = "openshell-e2e-123-2";

type LifecycleReport = {
  shellStatus: number;
  calls: { command: string; args: string[] }[];
  terminated: string[];
  emergency: string[];
  reapedDescendants: number;
  fixtureRoot: string;
  containers: string[];
  networks: string[];
};

test.skipIf(process.platform !== "linux").for([
  { scenario: "controller-failure", exit: 1 },
  { scenario: "success", exit: 0, retained: false, descendant: false, suite: true },
  { scenario: "leader-failure", exit: 42, retained: false, descendant: true, suite: false },
  { scenario: "cancel", exit: 143, retained: false, descendant: false, suite: true },
  { scenario: "docker-query-failure", exit: 1, retained: true, descendant: false, suite: true },
  { scenario: "docker-mutation-failure", exit: 42, retained: true, descendant: true, suite: false },
])(
  "settles the OpenShell workflow's owned resources on $scenario",
  async (scenario, { command }) => {
    const steps = parse(readFileSync(workflowPath, "utf8")).jobs.validate_special_e2e
      .steps as Array<{
      name?: string;
      run?: string;
    }>;
    const run = expectDefined(
      steps.find((step) => step.name === "Run ${{ matrix.label }}")?.run,
      "OpenShell workflow run step",
    );
    const root = command.createTempDir("openclaw-openshell-lifecycle-");
    const script = join(root, "run.sh");
    const controllerFailure = scenario.scenario === "controller-failure";
    const suite = controllerFailure ? "docker network rm unknown" : "fixture-suite";
    writeFileSync(script, run.replaceAll("${{ matrix.command }}", suite));
    const result = await command.run(
      requireNodeTool("node"),
      [fixturePath, root, script, scenario.scenario],
      { env: { PATH: process.env.PATH }, maxBuffer: 64 * 1024 },
    );

    expect(result.error, result.stderr).toBeUndefined();
    if (controllerFailure) {
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Unexpected fixture network removal");
      expect(existsSync(join(root, "lifecycle.json"))).toBe(false);
      const runner = join(root, "runner");
      const gatewayLog = `${namespace}.raw.log`;
      expect(readdirSync(runner)).toEqual([gatewayLog]);
      expect(readFileSync(join(runner, gatewayLog), "utf8")).toBe("");
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(root, "lifecycle.json"), "utf8"),
    ) as LifecycleReport;
    expect(report.shellStatus, result.stderr).toBe(scenario.exit);
    expect(report.emergency).toEqual([]);
    expect(report.reapedDescendants).toBe(scenario.descendant ? 1 : 0);
    expect(report.terminated).toContain("gateway");
    expect(
      report.calls.filter((call) => call.command === "openshell" && call.args.at(-1) === "whoami"),
    ).toHaveLength(1);
    expect(report.calls.some((call) => call.command === "fixture-suite")).toBe(scenario.suite);
    if (scenario.descendant) {
      expect(report.terminated).toContain("descendant");
      expect(report.calls.some((call) => call.args.slice(-2).join(" ") === "sandbox list")).toBe(
        false,
      );
    }
    if (scenario.scenario === "cancel") {
      expect(report.terminated).toContain("suite");
    }
    expect(report.fixtureRoot).toMatch(/^.+\/runner\/openshell-e2e\.[A-Za-z0-9]{6}$/u);
    expect(existsSync(report.fixtureRoot)).toBe(scenario.retained);
    expect(report.containers).toEqual(
      scenario.scenario === "docker-query-failure"
        ? ["aa11", "bb22", "cc33", "dd44", "ee55", "ff66"]
        : ["cc33", "dd44", "ff66"],
    );
    expect(report.networks).toEqual(
      scenario.retained
        ? ["another-network", namespace, `${namespace}-other`]
        : ["another-network", `${namespace}-other`],
    );
    if (scenario.scenario === "docker-query-failure") {
      expect(
        report.calls.filter((call) => call.command === "docker").map((call) => call.args[0]),
      ).toEqual(["ps"]);
    }
  },
);
