import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { countSessionIdentityPins, main } from "../../scripts/check-session-identity-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => vi.stubEnv("GITHUB_ACTIONS", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("distinguishes ID presence and type checks from identity comparisons", () => {
  const cases: [string, number][] = [
    ["target.sessionId !== undefined", 0],
    ["undefined !== target.sessionId", 0],
    ["target.sessionId === null", 0],
    ["null === target.sessionId", 0],
    ['typeof entry.sessionId === "string"', 0],
    ['typeof origin.runId !== "string"', 0],
    ["typeof target.generation === 'number'", 0],
    ['typeof target.sessionId === "string" && previous.sessionId === target.sessionId', 2],
    ['typeof target.sessionId === "identity"', 1],
    ['typeof expectedSessionId === "string"', 1],
    ["target.sessionId !== undefined && previous.sessionId === target.sessionId", 2],
    ["target.sessionId === undefinedId", 1],
    ["target.sessionId === value.undefined", 1],
    ["value.undefined === target.sessionId", 1],
    ["target.sessionId === undefined.sessionId", 2],
    ["expectedSessionId !== undefined", 1],
    ["generation !== undefined && generation !== captured", 1],
    ['throw new Error("session was replaced")', 1],
    ["currentIdentity.sessionKey !== withdrawalScope.sessionKey", 1],
    ["getRpcSourceIdentity(entry).agentId === agentId", 1],
    ["key === identity?.sessionKey", 1],
    ["identity.sessionKey === undefined", 0],
    ["entry.sessionKey === target.sessionKey", 0],
  ];
  for (const [source, expected] of cases) {
    expect(countSessionIdentityPins(source), source).toBe(expected);
  }
});

it.each([
  {
    kind: "retrospective QA evidence",
    excludedFile: "extensions/qa-lab/src/runtime-tool-search-evidence.ts",
    adjacentFile: "extensions/qa-lab/src/runtime-tool-fixture.ts",
    id: "runId",
  },
  {
    kind: "Node inspector protocol sessions",
    excludedFile: "src/logging/diagnostic-heap-snapshot.ts",
    adjacentFile: "src/logging/diagnostic-profile.ts",
    id: "sessionId",
  },
])("excludes $kind while checking adjacent runtime code", ({ excludedFile, adjacentFile, id }) => {
  const root = tempDirs.make("openclaw-session-evidence-");
  const { write } = fixtureFiles(root);
  const comparison = `export const matches = event.${id} === target.${id};\n`;
  write(excludedFile, "export {};\n");
  write(adjacentFile, "export {};\n");
  write("config/session-identity-allowlist.txt", "");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  write(excludedFile, comparison);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);
  write(adjacentFile, comparison);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${adjacentFile}: 2 > 0`));
});

it("distinguishes the updater rollback trial from chat session identity", () => {
  const path = "src/update/cli.ts";
  const rollback = 'if (!rollback && trial?.runId === runId && trial.phase === "rolled-back") {';
  expect(countSessionIdentityPins(rollback, path)).toBe(0);
  expect(countSessionIdentityPins(rollback, "src/agents/cli.ts")).toBe(2);
  expect(countSessionIdentityPins("session.runId === runId", path)).toBe(2);
});

it("exempts only the Claude SDK task receipt comparisons in their parser", () => {
  const root = tempDirs.make("openclaw-sdk-task-identity-");
  const { write } = fixtureFiles(root);
  const parser = "src/agents/cli-output-records.ts";
  const adjacent = "src/agents/cli-output-stream.ts";
  const external =
    "const sameRun = !runId || !task?.runId || runId === task.runId;\n? receipt.runId === originRunId\n";
  write(parser, "export {};\n");
  write(adjacent, "export {};\n");
  write("config/session-identity-allowlist.txt", "");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  git("init");
  git("add", ".");
  git("commit", "-m", "fixture");
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  write(parser, external);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);
  git("add", ".");
  expect(main(root, ["--base", "HEAD", "--staged"])).toBe(0);
  git("commit", "-m", "external protocol comparisons");
  expect(main(root, ["--base", "HEAD"])).toBe(0);
  write(parser, external + "entry.sessionId === previous.sessionId;\n");
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${parser}: 2 > 0`));
  write(parser, external + "activeRun.runId === task.runId;\n");
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${parser}: 2 > 0`));
  write(parser, external);
  write(adjacent, external);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${adjacent}: 4 > 0`));
});

it("accepts a presence guard without allowing additional identity comparisons", () => {
  const root = tempDirs.make("openclaw-session-identity-");
  const { write } = fixtureFiles(root);
  const sourcePath = "src/feature/example.ts";
  const comparison = "previous.sessionId === target.sessionId";
  write(sourcePath, "export const matches = " + comparison + ";\n");
  write("config/session-identity-allowlist.txt", sourcePath + "\t2\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  write(
    sourcePath,
    "export const matches = target.sessionId !== undefined && " + comparison + ";\n",
  );
  const result = main(root, ["--base", "HEAD"]);
  expect(result, JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();
  write(
    sourcePath,
    "export const matches = target.sessionId !== undefined && " +
      comparison +
      " && target.sessionId !== other;\n",
  );
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining("src/feature/example.ts: 3 > 2"));
});

it("accepts only the bounded Stage B addition, then keeps the file shrink-only", () => {
  const root = tempDirs.make("openclaw-session-stage-b-allowance-");
  const { write } = fixtureFiles(root);
  const approved = "src/agents/command/attempt-execution.continue-work.ts";
  const unapproved = "src/feature/unapproved.ts";
  const baseline = "config/session-identity-allowlist.txt";
  const comparison = "const same = current.originRunId === expected.originRunId;\n";
  write(approved, "export {};\n");
  write(unapproved, "export {};\n");
  write(baseline, "# initial baseline\n");
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  write(approved, comparison);
  write(baseline, `${approved}\t2\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);

  write(approved, comparison.repeat(2));
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${approved}: 4 > 2`));

  errors.mockClear();
  write(baseline, `${approved}\t4\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${approved}: 4 > 2`));

  errors.mockClear();
  write(approved, comparison);
  write(unapproved, comparison);
  write(baseline, `${approved}\t2\n${unapproved}\t2\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${unapproved}: 2 > 0`));
});

it.each([30, 10])("funds the capped custody transfer from %s actual base pins", (baseCount) => {
  const root = tempDirs.make("openclaw-session-transfer-");
  const { write } = fixtureFiles(root);
  const caller = "src/agents/subagents/registry/subagent-registry-requester-yield.ts";
  const owner = "src/agents/subagents/registry/subagent-requester-turn-custody.ts";
  const unrelated = "src/feature/unrelated.ts";
  const baseline = "config/session-identity-allowlist.txt";
  const comparison = "entry.requesterTurnRunId === runId;\n";
  write(caller, comparison.repeat(baseCount / 2));
  write(owner, "export {};\n");
  write(unrelated, "export {};\n");
  write(baseline, `${caller}\t30\n`);
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  write(caller, comparison.repeat(5));
  write(owner, comparison);
  write(baseline, `${caller}\t10\n${owner}\t2\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(
    baseCount === 30 ? 0 : 1,
  );
  if (baseCount === 30) {
    expect(errors).not.toHaveBeenCalled();
  } else {
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));
  }

  errors.mockClear();
  write(caller, comparison.repeat(15));
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));
  write(caller, comparison.repeat(5));

  errors.mockClear();
  write(owner, comparison.repeat(2));
  write(baseline, `${caller}\t10\n${owner}\t4\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(
    expect.stringContaining(`${owner}: 4 > ${baseCount === 30 ? 2 : 0}`),
  );

  write(owner, comparison);
  for (const callerCount of [28, 30]) {
    errors.mockClear();
    write(caller, comparison.repeat(callerCount / 2));
    write(baseline, `${caller}\t${callerCount}\n${owner}\t2\n`);
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));
  }

  write(caller, comparison.repeat(5));
  errors.mockClear();
  write(unrelated, comparison);
  write(baseline, `${caller}\t10\n${owner}\t2\n${unrelated}\t2\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${unrelated}: 2 > 0`));
});

it("funds transfers only from pins removed at verified rename destinations", () => {
  const root = tempDirs.make("openclaw-session-transfer-rename-");
  const { write } = fixtureFiles(root);
  const caller = "src/feature/old-reader.ts";
  const renamed = "src/feature/new-reader.ts";
  const unchanged = "src/feature/other-reader.ts";
  const owner = "src/agents/subagents/registry/subagent-requester-turn-custody.ts";
  const baseline = "config/session-identity-allowlist.txt";
  const comparison = "entry.requesterTurnRunId === runId;\n";
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  write(caller, comparison.repeat(5));
  write(unchanged, comparison.repeat(3));
  write(owner, "export {};\n");
  write(baseline, `${caller}\t10\n${unchanged}\t6\n`);
  git("init");
  git("add", ".");
  git("commit", "-m", "fixture");
  git("mv", caller, renamed);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  write(baseline, `${renamed}\t10\n${unchanged}\t6\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();

  write(owner, comparison);
  write(baseline, `${renamed}\t10\n${unchanged}\t2\n${owner}\t2\n`);
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${owner}: 2 > 0`));

  errors.mockClear();
  write(renamed, comparison.repeat(3));
  write(baseline, `${renamed}\t6\n${unchanged}\t6\n${owner}\t2\n`);
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);
  expect(errors).not.toHaveBeenCalled();
});
