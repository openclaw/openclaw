import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../index.js";
import { createLobsterTool } from "./lobster-tool.js";

afterEach(() => vi.unstubAllEnvs());

const requireRecord = createRequireRecord("record", "expected-label-record");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function resumeToken(details: unknown, field = "requiresInput") {
  const envelope = requireRecord(details, "Lobster envelope");
  const request = requireRecord(envelope[field], field);
  if (typeof request.resumeToken !== "string") {
    throw new Error("expected a resume token");
  }
  return request.resumeToken;
}

describe("lobster plugin tool", () => {
  let tool: ReturnType<typeof createLobsterTool>;
  let dir: string;
  beforeEach(() => {
    tool = createLobsterTool();
    dir = tempDirs.make("openclaw-lobster-tool-");
    vi.stubEnv("LOBSTER_STATE_DIR", dir);
  });
  const run = async (pipeline: string) =>
    (await tool.execute("run", { action: "run", pipeline })).details;
  const resume = async (
    token: string,
    decision: { responseJson?: string; approve?: boolean; cancel?: boolean },
  ) => (await tool.execute("resume", { action: "resume", token, ...decision })).details;
  const inputStep = (id: string, prompt: string, responseSchema: object, defaults?: object) => ({
    id,
    input: { prompt, responseSchema, ...(defaults ? { defaults } : {}) },
  });

  it("resumes real pipeline input, preserves invalid answers, and still handles approvals", async () => {
    const first = await run('ask --prompt "Review draft?" | approve --prompt "Publish?"');
    expect(first).toMatchObject({
      status: "needs_input",
      requiresInput: { type: "input_request", prompt: "Review draft?" },
    });
    const token = resumeToken(first);
    await expect(resume(token, { responseJson: '{"decision":123}' })).rejects.toThrow(
      /schema validation/,
    );
    const responseJson = '{"decision":"approve","feedback":"Looks good"}';
    const second = await resume(token, { responseJson });
    expect(second).toMatchObject({ status: "needs_approval" });
    const approved = await resume(resumeToken(second, "requiresApproval"), { approve: true });
    expect(approved).toMatchObject({
      status: "ok",
      output: [{ decision: "approve", feedback: "Looks good" }],
    });
    await expect(resume(token, { responseJson: '{"decision":"reject"}' })).rejects.toThrow(
      /not found/i,
    );
  });

  it("resumes real workflow files through successive questions without repeating preparation", async () => {
    const seed = path.join(dir, "seed.json");
    await fs.writeFile(seed, JSON.stringify({ draft: "original" }));
    const file = path.join(dir, "review.lobster");
    await fs.writeFile(
      file,
      JSON.stringify({
        steps: [
          { id: "prepare", pipeline: "state.get seed | state.set prepared" },
          inputStep("review", "Review?", { type: "object" }, { feedback: "" }),
          inputStep("confirm", "Which label?", { type: "string" }),
          { id: "finish", pipeline: "state.get prepared" },
        ],
      }),
    );
    const first = await run(file);
    expect(first).toMatchObject({
      status: "needs_input",
      requiresInput: { defaults: { feedback: "" }, subject: { draft: "original" } },
    });
    await fs.writeFile(seed, JSON.stringify({ draft: "changed" }));
    const second = await resume(resumeToken(first), { responseJson: '{"feedback":"Keep it"}' });
    expect(second).toMatchObject({
      status: "needs_input",
      requiresInput: { prompt: "Which label?" },
    });
    // A new tool instance proves continuation comes from saved state, not the runner's memory.
    const continued = createLobsterTool();
    expect(continued.parameters).toBe(tool.parameters);
    const finished = await continued.execute("finish", {
      action: "resume",
      token: resumeToken(second),
      responseJson: '"reviewed"',
    });
    expect(finished.details).toMatchObject({ status: "ok", output: [{ draft: "original" }] });
  });

  it("cancels a real input checkpoint without executing its remaining steps", async () => {
    const token = resumeToken(await run("ask | state.set should-not-exist"));
    await expect(
      tool.execute(
        "resume",
        { action: "resume", token, responseJson: '{"decision":"approve"}' },
        AbortSignal.abort(new Error("caller cancelled")),
      ),
    ).rejects.toThrow("caller cancelled");
    expect(await resume(token, { cancel: true })).toMatchObject({ status: "cancelled" });
    await expect(fs.stat(path.join(dir, "should-not-exist.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(resume(token, { responseJson: '{"decision":"approve"}' })).rejects.toThrow(
      /not found/i,
    );
  });

  it.each(["run", "resume"])(
    "stops real child processes when the caller aborts %s",
    async (action) => {
      const started = path.join(dir, "started");
      const script = path.join(dir, "wait.cjs");
      await fs.writeFile(
        script,
        `require("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000);`,
      );
      const pipeline = `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} | state.set after-abort`;
      const params =
        action === "resume"
          ? {
              action,
              token: resumeToken(await run(`ask | ${pipeline}`)),
              responseJson: '{"decision":"approve"}',
            }
          : { action, pipeline };
      const controller = new AbortController();
      const pending = tool
        .execute(action, { ...params, timeoutMs: 5000 }, controller.signal)
        .catch((error: unknown) => error);
      try {
        await vi.waitFor(async () => expect(await fs.readFile(started, "utf8")).toMatch(/^\d+$/));
        const pid = Number(await fs.readFile(started, "utf8"));
        controller.abort(new Error("caller cancelled"));
        expect(await pending).toMatchObject({ message: "caller cancelled" });
        expect(() => process.kill(pid, 0)).toThrow();
        await expect(fs.stat(path.join(dir, "after-abort.json"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        controller.abort();
        await pending;
      }
    },
    10_000,
  );

  it("registers ordinary execution without a task runtime and keeps sandbox gating", () => {
    const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
    plugin.register(createTestPluginApi({ registerTool }));
    const factory = registerTool.mock.calls[0]?.[0];
    if (typeof factory !== "function") {
      throw new Error("expected a registered Lobster tool factory");
    }
    expect(factory({ sandboxed: false })).toMatchObject({ name: "lobster" });
    expect(factory({ sandboxed: true })).toBeNull();
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["missing action", {}, /action required/],
    ["unknown action", { action: "explode" }, /Unknown action/],
    ["absolute cwd", { action: "run", cwd: "/tmp" }, /cwd must be a relative path/],
    ["escaping cwd", { action: "run", pipeline: "noop", cwd: "../../etc" }, /must stay within/],
  ])("rejects %s", async (_name, params, error) => {
    await expect(tool.execute("invalid", params)).rejects.toThrow(error);
  });
});
