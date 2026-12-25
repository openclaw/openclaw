import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { measureGatewayCpuUsage, readGatewayCpuUsage } from "../lib/gateway-bench-profile.ts";
import type { mcpReceipts } from "./live-run-heap-mcp-fixture.mjs";

const channel = "heap-rig-retention";
let sequence = 0;

export type LiveRunHeapMode = "timing" | "retained" | "allocation";

function observe(child: ChildProcess, mode: LiveRunHeapMode, action: "start" | "sample") {
  return new Promise<unknown>((resolve, reject) => {
    const id = ++sequence;
    const finish = () => {
      clearTimeout(timer);
      child.off("message", receive);
    };
    const receive = (message: unknown) => {
      if (!isRecord(message) || message.channel !== channel || message.id !== id) {
        return;
      }
      finish();
      if (typeof message.error === "string") {
        reject(new Error(message.error));
      } else {
        resolve(message.observation);
      }
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error("Live-run heap observation timed out"));
    }, 120_000);
    child.on("message", receive);
    child.send({ channel, id, action, mode }, (error) => {
      if (error) {
        finish();
        reject(error);
      }
    });
  });
}

export async function startLiveRunHeapProbe(params: {
  child: ChildProcess;
  mode: LiveRunHeapMode;
  round: number;
  runs: number;
  output: string;
  mcpReceipts: () => ReturnType<typeof mcpReceipts>;
}) {
  const { child, mode, round, runs } = params;
  const idle = await observe(child, mode, round === 0 ? "start" : "sample");
  const before = await readGatewayCpuUsage(child);
  const initialMcp = params.mcpReceipts();
  const arrived = new Set<number>();
  const bytes = new Map<string, string>();
  const barrier = Promise.withResolvers<void>();
  let startCpu: ReturnType<typeof measureGatewayCpuUsage> | undefined;
  let startAllocation: unknown;
  return {
    async beforePrimaryRelease() {
      startCpu = measureGatewayCpuUsage(before, await readGatewayCpuUsage(child));
      if (mode === "allocation") {
        startAllocation = await observe(child, mode, "sample");
      }
    },
    recordRequest(phase: "start" | "followup", index: number, body: unknown) {
      if (isRecord(body)) {
        const digest = createHash("sha256")
          .update(JSON.stringify([body.instructions, body.tools]))
          .digest("hex");
        bytes.set(`${phase}:${index}`, digest);
      }
    },
    async holdFollowup(index: number) {
      if (!arrived.has(index)) {
        arrived.add(index);
        if (arrived.size === runs) {
          try {
            const mcp = params.mcpReceipts();
            if (
              bytes.size !== 2 * runs ||
              mcp.servers.some(
                (server, serverIndex) =>
                  server.called - initialMcp.servers[serverIndex]!.called !== runs,
              )
            ) {
              throw new Error(
                `Expected both provider requests and both MCP tool calls for each of ${runs} runs`,
              );
            }
            const cpu = measureGatewayCpuUsage(before, await readGatewayCpuUsage(child));
            const live = await observe(child, mode, "sample");
            const receipt = {
              runs,
              round,
              idle,
              live,
              startCpu,
              startAllocation,
              cpu,
              mcp,
              bytes: [...bytes.entries()].toSorted(([left], [right]) => left.localeCompare(right)),
            };
            appendFileSync(
              join(params.output, "live-run-heap.jsonl"),
              JSON.stringify(receipt) + "\n",
            );
            barrier.resolve();
          } catch (error) {
            barrier.reject(error);
          }
        }
      }
      await barrier.promise;
    },
  };
}
