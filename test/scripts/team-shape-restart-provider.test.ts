import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { startRestartStressProvider } from "../../scripts/perf/team-shape-restart-provider.ts";
import { buildGatewayRestartResumeText } from "../../src/gateway/session-restart-resume-prompt.ts";
import { shellEscape } from "../../src/shared/shell-quote.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

vi.mock("node:timers/promises", { spy: true });

const temporary = useAutoCleanupTempDirTracker(afterEach);
const executeFile = promisify(execFile);

it("rejects unsupported provider targets and pins the Responses upstream", async () => {
  const upstream = vi.fn<typeof fetch>().mockImplementation(async () => new Response("synthetic"));
  vi.stubGlobal("fetch", upstream);
  const provider = await startRestartStressProvider({
    dry: false,
    model: "approved-stress-model",
    onActivity() {},
    onSustainedRateLimit() {},
  });
  const address = new URL(provider.baseUrl);
  const post = (target: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          hostname: address.hostname,
          port: address.port,
          path: target,
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer synthetic" },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ model: "stress-primary", input: "INPUT_test" }));
    });
  try {
    expect(await post("/unexpected-provider-target")).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    expect(await post("/v1/responses")).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/responses");
    const body = upstream.mock.calls[0]?.[1]?.body;
    expect(typeof body).toBe("string");
    if (typeof body !== "string") {
      throw new Error("Expected a JSON request body");
    }
    expect(JSON.parse(body)).toMatchObject({
      model: "approved-stress-model",
    });
  } finally {
    await provider.close();
    vi.unstubAllGlobals();
  }
});

it.skipIf(process.platform === "win32")(
  "keeps dry restart effects and completions with the task that requested them",
  async () => {
    const root = temporary.make("restart-stress-provider-");
    const fileA = path.join(root, "managed-0.effects");
    const fileB = path.join(root, "managed 1's.effects");
    await writeFile(fileA, "EFFECT_managed-0-suffix\n");
    await writeFile(fileB, "");
    const user = (text: string) => ({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    });
    const task = (id: string, file: string) =>
      user(
        `INPUT_${id}\nEFFECT_PATH=${file}\nAppend EFFECT_${id} to that file once. Finish with exactly DONE_${id} alone on the final line of your final answer.`,
      );
    const taskA = task("managed-0", fileA);
    const taskB = task("managed-1", fileB);
    const steer = user(
      "INPUT_managed-steer\nContinue your current work; also include DONE_managed-steer in your final answer.",
    );
    const provider = await startRestartStressProvider({
      dry: true,
      model: "stress-mock",
      onActivity() {},
      onSustainedRateLimit() {},
    });
    const post = async (input: unknown[], previous?: string) => {
      const response = await fetch(`${provider.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "stress-primary",
          stream: true,
          tools: [{ type: "function", name: "exec" }],
          input,
          previous_response_id: previous,
        }),
      });
      expect(response.status).toBe(200);
      const completed = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => asRecord(JSON.parse(line.slice("data: ".length))))
        .find((event) => event.type === "response.completed");
      const result = asRecord(completed?.response);
      if (
        typeof result.id !== "string" ||
        !Array.isArray(result.output) ||
        result.output.length !== 1
      ) {
        throw new Error("Expected a completed Responses item");
      }
      return { id: result.id, item: asRecord(result.output[0]) };
    };
    const runEffect = async (item: Record<string, unknown>, id: string, file: string) => {
      expect(item).toMatchObject({ type: "function_call", name: "exec" });
      if (typeof item.arguments !== "string") {
        throw new Error("Expected serialized exec arguments");
      }
      const args = asRecord(JSON.parse(item.arguments));
      const quoted = shellEscape(file);
      const allowed = `if ! grep -Fxq -- 'EFFECT_${id}' ${quoted} 2>/dev/null; then printf '%s\\n' 'EFFECT_${id}' >> ${quoted}; fi; sleep 12`;
      expect(args.command).toBe(allowed);
      await executeFile("/bin/sh", ["-c", `sleep() { :; }\n${allowed}`], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
      });
      return {
        type: "function_call_output",
        call_id: item.call_id,
        output: "The command completed.",
      };
    };
    const done = (...ids: string[]) => ({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: ids.map((id) => `DONE_${id}`).join("\n") }],
    });
    vi.mocked(delay).mockResolvedValue(undefined);
    try {
      const a = await post([taskA]);
      const outputA = await runEffect(a.item, "managed-0", fileA);
      const b = await post([taskA, a.item, taskB, outputA]);
      const outputB = await runEffect(b.item, "managed-1", fileB);
      expect(await readFile(fileA, "utf8")).toBe("EFFECT_managed-0-suffix\nEFFECT_managed-0\n");
      expect(await readFile(fileB, "utf8")).toBe("EFFECT_managed-1\n");

      expect((await post([outputB], b.id)).item).toMatchObject(done("managed-1"));
      const recovery = user(buildGatewayRestartResumeText());
      const pending = [taskA, a.item, outputA, taskB, b.item];
      await runEffect((await post([...pending, outputB, recovery])).item, "managed-1", fileB);
      expect(await readFile(fileB, "utf8")).toBe("EFFECT_managed-1\n");
      expect(
        (await post([...pending, outputB, user("OpenClaw runtime context: current time")])).item,
      ).toMatchObject(done("managed-1"));

      const steered = done("managed-steer", "managed-0");
      expect((await post([taskA, a.item, outputA, steer])).item).toMatchObject(steered);
      expect((await post([outputA, steer], a.id)).item).toMatchObject(steered);
      const interrupted = await post([steer], a.id);
      const resumed = await runEffect(interrupted.item, "managed-0", fileA);
      expect((await post([resumed], interrupted.id)).item).toMatchObject(steered);
      expect(await readFile(fileA, "utf8")).toBe("EFFECT_managed-0-suffix\nEFFECT_managed-0\n");

      const finalA = (await post([outputA], a.id)).item;
      expect((await post([taskA, a.item, outputA, finalA, steer])).item).toMatchObject(
        done("managed-steer"),
      );

      const queued = user(
        "INPUT_managed-queued\nReply DONE_managed-queued after completing the existing task.",
      );
      expect((await post([queued], a.id)).item).toMatchObject(done("managed-queued"));
    } finally {
      vi.mocked(delay).mockRestore();
      await provider.close();
    }
  },
);
