import { expect, it } from "vitest";
import { appendOutput } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import {
  awaitExecsForYield,
  maybeNotifyOnExit,
  openExecYieldResume,
} from "./bash-tools.exec-notify.js";

async function wake(text: string, options: { file?: boolean; stopped?: boolean } = {}) {
  const chat = { agentId: "main", sessionKey: "agent:main:blank-tail" };
  using resume = openExecYieldResume(chat);
  const session = createProcessSessionFixture({ id: "blank-tail", backgrounded: true });
  Object.assign(session, chat);
  session.exitCode = 0;
  if (options.stopped) {
    session.exitReason = "manual-cancel";
  }
  await awaitExecsForYield([session]);
  session.notifyOnExitEmptySuccess = false;
  appendOutput(session, "stderr", text);
  appendOutput(session, "stdout", "\n".repeat(options.file ? 25000 : 2500));
  if (options.file) {
    session.outputFile = {
      path: "/fixture/output.log",
      bytes: session.totalOutputChars,
      limitReached: false,
      write() {},
      close: async () => true,
      remove: async () => {},
    };
  }
  await maybeNotifyOnExit(session, "completed", false);
  return resume.next();
}

it("keeps a result before a blank tail without waking silent or stopped jobs", async () => {
  expect(await wake("Invoice 1 missing")).toContain("Invoice 1 missing");
  expect(await wake("FIRST", { file: true })).toMatch(/Full output: .*output.log \(25005 bytes\)/);
  expect(await wake(" \t")).toBeUndefined();
  expect(await wake("stopped", { stopped: true })).toBeUndefined();
});
