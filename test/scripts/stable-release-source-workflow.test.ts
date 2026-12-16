import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const child = parse(
  readFileSync(".github/workflows/stable-release-source-compatibility.yml", "utf8"),
);
const parent = parse(readFileSync(".github/workflows/full-release-validation.yml", "utf8"));

describe("stable client compatibility release wiring", () => {
  it.each(["ios", "android"])(
    "admits independent candidate and qualification roots for stable %s clients",
    (platform) => {
      const native = parse(readFileSync(`.github/workflows/${platform}-release-e2e.yml`, "utf8"));
      for (const input of ["client_sha", "client_release_tag"]) {
        expect(native.on.workflow_dispatch.inputs[input]).toMatchObject({
          type: "string",
          default: "",
        });
      }
      expect(native.jobs.qualify["cache-mode"]).toBe("none");
      const steps = native.jobs.qualify.steps;
      const admission = steps[0].run.slice(steps[0].run.indexOf('if [[ -n "$CLIENT_SHA"'));
      expect(child.jobs[platform].needs).toBe("select");
      expect(child.jobs[platform].with.client_sha).toBe("${{ needs.select.outputs.sha }}");
      for (const [client, tag, target, status] of [
        ["", "", "b", 0],
        ["c", "v2026.11.5", "b", 0],
        ["c", "v2026.11.5", "a", 0],
        ["", "", "a", 1],
        ["", "v2026.11.5", "b", 1],
        ["c", "", "b", 1],
      ] as const) {
        const result = spawnSync("bash", ["-eu", "-c", admission], {
          env: {
            ...process.env,
            CLIENT_SHA: client.repeat(40),
            CLIENT_RELEASE_TAG: tag,
            TARGET_SHA: target.repeat(40),
            GITHUB_SHA: "b".repeat(40),
          },
        });
        expect(result.status).toBe(status);
      }
      const preflight = steps.findIndex((step: { id?: string }) => step.id === "stable-client");
      const dependencies = steps.findIndex(
        (step: { name?: string }) => step.name === "Prepare candidate Gateway toolchain",
      );
      expect(steps[preflight].run).toBe("node scripts/stable-release-source.mjs --verify-client");
      expect(preflight).toBeLessThan(dependencies);
      const identity = steps.findIndex(
        (step: { name?: string }) => step.name === "Verify checked-out stable client",
      );
      expect(identity).toBeGreaterThan(dependencies);
      expect(identity).toBeLessThan(
        steps.findIndex((step: { name?: string }) =>
          step.name?.endsWith("and prepare stable client dependencies"),
        ),
      );
      expect(dependencies).toBeLessThan(
        steps.findIndex(
          (step: { name?: string }) => step.name === "Checkout independent candidate Gateway",
        ),
      );
      if (platform === "ios") {
        const capabilitySetup = steps.findIndex(
          (step: { name?: string }) => step.name === "Prepare capability Node environment",
        );
        expect(capabilitySetup).toBeGreaterThan(
          steps.findIndex(
            (step: { name?: string }) =>
              step.name === "Verify target and require target-owned harness",
          ),
        );
        expect(capabilitySetup).toBeLessThan(
          steps.findIndex(
            (step: { name?: string }) => step.name === "Checkout independent candidate Gateway",
          ),
        );
        expect(steps[capabilitySetup].with["cache-mode"]).toBe("off");
      }
      expect(
        steps.find(
          (step: { name?: string }) => step.name === "Checkout independent candidate Gateway",
        ).with.ref,
      ).toBe("${{ inputs.target_sha }}");
      expect(
        steps.find(
          (step: { name?: string }) => step.name === "Checkout frozen stable client source",
        ).with,
      ).toMatchObject({
        ref: "refs/tags/${{ inputs.client_release_tag }}",
        "fetch-tags": false,
        path: ".openclaw/tmp/stable-client",
        "persist-credentials": false,
      });
      expect(
        steps.find((step: { name?: string }) => step.name === "Prepare stable Gateway selection")
          .if,
      ).toBe(
        platform === "ios"
          ? "inputs.client_sha == '' && inputs.capability_fidelity != true"
          : "inputs.client_sha == ''",
      );
      const nativeRun = steps.find((step: { name?: string }) =>
        platform === "ios"
          ? step.name === "Run native qualification"
          : step.name?.startsWith("Qualify "),
      ).run;
      expect(JSON.stringify(steps)).not.toContain("pnpm --dir .openclaw/tmp/candidate-gateway");
      expect(nativeRun).toContain("--client-root");
      expect(nativeRun).toContain("--client-sha");
      expect(nativeRun).toContain("--client-release-tag");
      expect(nativeRun).toContain('--harness-sha "$GITHUB_SHA"');
      expect(nativeRun).toContain(
        '--candidate-root "$GITHUB_WORKSPACE/.openclaw/tmp/candidate-gateway"',
      );
    },
  );

  it.each([
    "success,success,success",
    "success,skipped,success",
    "failure,success,success",
    "success,success,cancelled",
    "success,success",
  ])("requires three successful predecessors: %s", (results) => {
    expect(child.jobs.verify.needs).toEqual(["select", "ios", "android"]);
    expect(child.jobs.verify.if).toBe("always()");
    const result = spawnSync("bash", ["-eu", "-c", child.jobs.verify.steps[0].run], {
      env: { ...process.env, RESULTS: results },
    });
    expect(result.status).toBe(results === "success,success,success" ? 0 : 1);
    expect(child.jobs.seal_release_child_evidence.needs).toEqual([
      "select",
      "ios",
      "android",
      "verify",
    ]);
    expect(child.jobs.seal_release_child_evidence.with.role).toBe("stableClientCompatibility");
  });

  it("dispatches the exact candidate using the existing independent-child owner", () => {
    const job = parent.jobs.stable_client_compatibility;
    expect(job.if).toContain('fromJSON(\'["all","ci"]\')');
    expect(job.if).not.toContain("npm-beta-v1");
    const step = job.steps.find((entry: { id?: string }) => entry.id === "dispatch");
    expect(step.env.TARGET_SHA).toBe("${{ needs.resolve_target.outputs.sha }}");
    const branch = step.run.match(/stable-client\)\n([\s\S]*?)\s+;;/)?.[1];
    expect(branch).toBeTruthy();
    const result = spawnSync(
      "bash",
      ["-eu", "-c", 'dispatch_child() { printf "%s\\n" "$@"; };\n' + branch],
      {
        env: {
          ...process.env,
          TARGET_SHA: "a".repeat(40),
          GITHUB_RUN_ID: "12",
          GITHUB_RUN_ATTEMPT: "1",
        },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "stable-release-source-compatibility.yml",
      "Stable Release Source Compatibility full-release-validation-12-1-stable-client",
      "-f",
      "target_sha=" + "a".repeat(40),
      "-f",
      "dispatch_id=full-release-validation-12-1-stable-client",
    ]);
    expect(parent.jobs.release_execution_plan.needs).toContain("stable_client_compatibility");
    const planStep = parent.jobs.release_execution_plan.steps.find(
      (entry: { id?: string }) => entry.id === "plan_inputs",
    );
    expect(planStep.env.STABLE_CLIENT_RUN_ID).toBe(
      "${{ needs.stable_client_compatibility.outputs.run_id }}",
    );
    expect(planStep.run).toContain("stableClientCompatibility: {result: $stableClientResult");
  });
});
