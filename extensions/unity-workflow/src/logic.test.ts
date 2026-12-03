import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  emptyState,
  immediateBlockReason,
  LOOP_LIMIT,
  noteFailure,
  observeFailure,
  repeatBlockReason,
  spawnBlockReason,
  type AdvanceFacts,
} from "./logic.ts";

function facts(overrides: Partial<AdvanceFacts> = {}): AdvanceFacts {
  return {
    projectExists: true,
    editorVersion: "6000.6.7f1",
    expectedEditorVersion: "6000.6.7f1",
    gitOk: true,
    sceneExists: true,
    scriptExists: true,
    compilationFailed: false,
    compileErrors: [],
    testsPassed: 1,
    testsFailed: 0,
    screenshotExists: true,
    screenshotNewerThanScene: true,
    playModeInvokesOnClick: false,
    headSha: "abc123",
    worktreeDirty: false,
    exeExists: true,
    dataExists: true,
    exeSize: 10,
    exeNewerThanCommit: true,
    exeSha256: "hash",
    buildResult: "Succeeded",
    buildId: "build-1",
    beforeExists: true,
    afterExists: true,
    screenshotsDiffer: true,
    screenshotsNewerThanExe: true,
    ...overrides,
  };
}

test("a missing executable cannot verify a build", () => {
  const state = { ...emptyState("D:\\game"), stage: "COMMITTED" as const, commitSha: "abc123" };
  const result = advance(
    state,
    { stage: "BUILD_VERIFIED" },
    facts({ exeExists: false, exeSize: 0, dataExists: false }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.state.buildVerified, false);
  assert.match(result.reason, /exe/);
});

test("the fifth identical compiler error blocks the next repeat", () => {
  let state = emptyState("D:\\game");
  const failure = observeFailure(
    "exec",
    "error CS0246 Assets\\Tests\\PlayMode\\CookieClickerPlayModeTests.cs UnityTest",
    "unity command build run",
  );
  assert.equal(failure?.file, "Assets/Tests/PlayMode/CookieClickerPlayModeTests.cs");
  const doubled = observeFailure("exec", "error CS0117 Assets\\\\Editor\\\\Setup.cs", "unity");
  assert.equal(doubled?.file, "Assets/Editor/Setup.cs");
  let blocked = false;
  for (let i = 0; i < LOOP_LIMIT; i += 1) {
    const noted = noteFailure(state, failure, 10);
    state = noted.state;
    blocked = noted.blocked;
  }
  assert.equal(blocked, true);
  assert.equal(state.stage, "BLOCKED");
  assert.match(
    repeatBlockReason(state, "unity_build_windows", "unity command build run") ?? "",
    /Blocked CS0246/,
  );
});

test("spawn without agentId is rejected and QA waits for a verified build", () => {
  assert.match(spawnBlockReason(undefined, "IMPLEMENTED") ?? "", /agentId/);
  assert.match(spawnBlockReason("qa", "COMPILED") ?? "", /BUILD_VERIFIED/);
  assert.equal(spawnBlockReason("qa", "BUILD_VERIFIED"), null);
  assert.equal(spawnBlockReason("developer", "IMPLEMENTED"), null);
  assert.match(spawnBlockReason("developer", "IMPLEMENTED", true) ?? "", /already bound/);
});

test("inline eval, batchmode, and raw project creation are blocked immediately", () => {
  assert.match(
    immediateBlockReason("unity command script eval 'Setup();'") ?? "",
    /unity_execute_script/,
  );
  assert.equal(
    immediateBlockReason("unity command script eval --file .openclaw/eval/run.cs"),
    null,
  );
  assert.match(immediateBlockReason("unity -batchmode -projectPath D:\\game") ?? "", /-batchmode/);
  assert.match(
    immediateBlockReason("unity projects create Game --output-dir D:\\Projects") ?? "",
    /unity_create_project/,
  );
});

test("onClick.Invoke does not verify the editor stage", () => {
  let state = emptyState("D:\\game");
  for (const stage of ["PROJECT_READY", "IMPLEMENTED", "COMPILED"] as const) {
    const stepped = advance(state, { stage, scenePath: "a", scriptPath: "b" }, facts());
    assert.equal(stepped.ok, true, stepped.reason);
    state = stepped.state;
  }
  const result = advance(
    state,
    { stage: "EDITOR_VERIFIED", screenshotPath: "Logs\\shot.png" },
    facts({ playModeInvokesOnClick: true }),
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /onClick\.Invoke/);
});

test("QA failure returns to implementation and a later build wakes QA", () => {
  const built = {
    ...emptyState("D:\\game"),
    stage: "BUILD_VERIFIED" as const,
    commitSha: "abc123",
    exeSha256: "hash",
    buildVerified: true,
  };
  const failed = advance(
    built,
    { stage: "QA_PASSED", passed: false, defect: "score stayed 0" },
    facts(),
  );
  assert.equal(failed.ok, true);
  assert.equal(failed.state.stage, "IMPLEMENTED");
  assert.equal(failed.state.buildVerified, false);
  assert.equal(failed.wake, "developer");
  let state = failed.state;
  for (const stage of ["COMPILED", "EDITOR_VERIFIED", "COMMITTED"] as const) {
    const stepped = advance(state, { stage }, facts());
    assert.equal(stepped.ok, true, stepped.reason);
    state = stepped.state;
  }
  const rebuilt = advance(state, { stage: "BUILD_VERIFIED" }, facts());
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.wake, "qa");
});
