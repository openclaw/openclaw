import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createChangedNodeTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import { withEnv } from "../../src/test-utils/env.js";
import { selectedFiles } from "./ci-changed-node-test-plan.test-support.js";

describe.each([
  { name: "canonical", target: "test/scripts/pr-main-refresh.test.ts", cap: undefined },
  { name: "direct", target: "test/scripts/pr-worktree-provision.test.ts", cap: undefined },
  { name: "capped direct", target: "test/scripts/pr-worktree-provision.test.ts", cap: 1 },
])("$name tooling prices", ({ target, cap }) => {
  it.each([
    { name: "scaled fallback", hosted: undefined, seconds: 218 },
    { name: "hosted measurement", hosted: 170, seconds: 170 },
  ])("retains $name through changed-row bounding", ({ hosted, seconds }) => {
    const targets = cap === undefined ? [target] : [target, "src/config/io.load-async.test.ts"];
    // The dedicated build owns the fixed boundary only for a build-affecting input.
    const changedPaths = cap === undefined ? [target] : [target, "src/config/paths.ts"];
    const timings = vi
      .spyOn(testTimings, "readToolingFileTimings")
      .mockImplementation((profile): Readonly<Record<string, number>> => {
        if (profile === "blacksmith") {
          return { [target]: 136 };
        }
        return hosted === undefined ? {} : { [target]: hosted };
      });
    try {
      const rows = expectDefined(
        withEnv({ OPENCLAW_CI_TEST_RUNTIME_POLICY: "node" }, () =>
          createChangedNodeTestShards(changedPaths, {
            selectedTestTargets: targets,
            runnerBackend: "github",
            compactNodeJobCap: cap,
            dedicatedBuildArtifacts: true,
          }),
        ),
        "changed tooling plan",
      );
      const owner = expectDefined(
        rows.find((row) => selectedFiles([row]).includes(target)),
        "selected tooling owner",
      );
      expect(
        selectedFiles(rows)
          .filter((file) => targets.includes(file))
          .toSorted(),
      ).toEqual(targets.toSorted());
      expect(owner.predictedTestSeconds ?? owner.predictedSeconds).toBe(
        seconds + (cap === undefined ? 0 : 20),
      );
      if (cap !== undefined) {
        expect(rows).toHaveLength(cap);
      }
    } finally {
      timings.mockRestore();
    }
  });
});

it.each(["blacksmith", "github"])(
  "retains the unmeasured %s direct-target default",
  (runnerBackend) => {
    const target = "test/scripts/pr-worktree-provision.test.ts";
    const timings = vi.spyOn(testTimings, "readToolingFileTimings").mockReturnValue({});
    try {
      const rows = expectDefined(
        createChangedNodeTestShards([target], {
          selectedTestTargets: [target],
          runnerBackend,
          dedicatedBuildArtifacts: true,
        }),
        "unmeasured direct target",
      );
      const owner = expectDefined(
        rows.find((row) => selectedFiles([row]).includes(target)),
        "unmeasured direct owner",
      );
      expect(owner.predictedSeconds).toBe(20);
    } finally {
      timings.mockRestore();
    }
  },
);
