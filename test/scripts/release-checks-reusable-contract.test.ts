import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("admits every secret passed by Release Checks to its local reusable workflows", () => {
  const caller = parse(readFileSync(".github/workflows/openclaw-release-checks.yml", "utf8"));
  for (const id of [
    "docker_e2e_release_checks",
    "live_repo_e2e_release_checks",
    "package_acceptance_release_checks",
  ]) {
    const job = caller.jobs[id];
    const callee = parse(readFileSync(job.uses, "utf8"));
    const declared = Object.keys(callee.on.workflow_call.secrets);
    expect(
      Object.keys(job.secrets).filter((secret) => !declared.includes(secret)),
      id,
    ).toEqual([]);
  }
});
