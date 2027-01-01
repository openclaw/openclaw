import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { bindSessionExec, withPluginExecCall } from "./plugin-session-exec.js";

function setup(scopes: string[]) {
  const owner = {};
  const authority = createAdmittedRunOperatorAuthority({
    profileId: "test",
    canonicalIdentity: null,
    scopes,
    grant: {
      owner: false,
      automations: "none",
      skillAuthoring: false,
      questionReplace: false,
      commands: "none",
    },
  });
  const execute = vi.fn(async () => ({ content: [], details: { status: "completed" } }));
  const resolve = () => ({
    name: "exec",
    label: "Exec",
    description: "Exec",
    parameters: Type.Object({}),
    execute,
  });
  const run = bindSessionExec({ owner, authority, resolve, signals: [], assertCurrent: vi.fn() });
  return { owner, execute, run };
}
it("denies reads, stale calls, cross-factory calls and aborted invocations", async () => {
  const args = { argv: ["crabbox", "version"] };
  const read = setup(["operator.read"]);
  await expect(withPluginExecCall(read.owner, undefined, () => read.run(args))).rejects.toThrow(
    /unavailable/,
  );
  expect(read.execute).not.toHaveBeenCalled();
  const write = setup(["operator.write"]);
  await expect(write.run(args)).rejects.toThrow(/active/);
  await expect(withPluginExecCall({}, undefined, () => write.run(args))).rejects.toThrow(/active/);
  await expect(
    withPluginExecCall(write.owner, AbortSignal.abort(), () => write.run(args)),
  ).rejects.toThrow();
  expect(write.execute).not.toHaveBeenCalled();
});
it.skipIf(process.platform === "win32")(
  "delegates once to the admitted exec without overriding cwd, env or policy",
  async () => {
    const { owner, execute, run } = setup(["operator.write"]);
    const args = { argv: ["crabbox", "run", "a b", "$HOME"] };
    await withPluginExecCall(owner, undefined, async () => {
      await run(args);
      await expect(run(args)).rejects.toThrow(/active/);
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      { command: "'crabbox' 'run' 'a b' '$HOME'", awaitResults: true, timeoutSeconds: undefined },
      expect.any(AbortSignal),
    );
  },
);
