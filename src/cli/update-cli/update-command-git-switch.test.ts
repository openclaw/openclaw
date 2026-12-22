import "./update-command-execution.test-support.js";
import { expect, it } from "vitest";
import { executeGitSwitchUpdate, executeMutableUpdate } from "./update-command-execution.js";

const { bindExecutionGuards, executionParams, mocks, successfulUpdate } =
  await import("./update-command-execution.test-support.js");

async function gitParams() {
  const params = await bindExecutionGuards(executionParams("git"));
  if (params.updateInstallKind !== "git") {
    throw new Error("Expected a Git target");
  }
  return params;
}

it("keeps ordinary Git installs out of the package-to-dev continuation", async () => {
  const params = await gitParams();
  await expect(executeGitSwitchUpdate(params)).rejects.toMatchObject({
    reason: "installation-mismatch",
  });
  expect(mocks.runGitUpdate).not.toHaveBeenCalled();
  expect(mocks.prepareMutableUpdate).not.toHaveBeenCalled();
  expect(mocks.serviceStopped).toBe(false);
});

it("allows an admitted package-to-dev switch and preserves the old Git export", async () => {
  mocks.runGitUpdate.mockResolvedValue({ ...successfulUpdate, mode: "git" });
  const params = await gitParams();
  await executeGitSwitchUpdate({
    ...params,
    installKind: "package",
    switchToGit: true,
    channel: "dev",
  });
  expect(mocks.runGitUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ switchToGit: true, channel: "dev" }),
  );
  await executeMutableUpdate(await gitParams());
  expect(mocks.runGitUpdate).toHaveBeenCalledWith(expect.objectContaining({ switchToGit: false }));
});
