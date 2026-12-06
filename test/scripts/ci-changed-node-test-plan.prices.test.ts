import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createChangedNodeTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import { withEnv } from "../../src/test-utils/env.js";
import { selectedFiles } from "./ci-changed-node-test-plan.test-support.js";

it.each([
  { name: "scaled fallback", hosted: undefined, seconds: 218 },
  { name: "direct hosted measurement", hosted: 170, seconds: 170 },
])("retains $name tooling file prices through changed-row bounding", ({ hosted, seconds }) => {
  const target = "test/scripts/pr-main-refresh.test.ts";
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
        createChangedNodeTestShards([target], {
          selectedTestTargets: [target],
          runnerBackend: "github",
          dedicatedBuildArtifacts: true,
        }),
      ),
      "changed tooling plan",
    );
    const owner = expectDefined(
      rows.find((row) => selectedFiles([row]).includes(target)),
      "selected tooling owner",
    );
    expect(selectedFiles(rows).filter((file) => file === target)).toEqual([target]);
    expect(owner.predictedTestSeconds).toBe(seconds);
  } finally {
    timings.mockRestore();
  }
});
