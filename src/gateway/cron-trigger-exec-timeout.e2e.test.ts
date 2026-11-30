import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { shellEscape } from "../shared/shell-quote.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.skipIf(process.platform === "win32")(
  "records whether a timed-out cron trigger was waiting for approval or running exec",
  { timeout: 150_000 },
  async () => {
    await withOpenClawTestState(
      kernelGatewayTestStateOptions("cron-exec-timeout"),
      async (state) => {
        const fixture = createChatFixture("cron-exec-timeout", {
          configure: (config) => ({
            ...config,
            agents: { ...config.agents, entries: { main: {} } },
            plugins: { slots: { memory: "none" } },
            cron: { enabled: false, triggers: { enabled: true } },
            tools: { exec: { host: "gateway", security: "allowlist", ask: "always" } },
          }),
        });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            const { hash } = await fixture.client.request<{ hash: string }>(
              "exec.approvals.get",
              {},
            );
            await fixture.client.request("exec.approvals.set", {
              baseHash: hash,
              file: {
                version: 1,
                defaults: { security: "allowlist", ask: "always", askFallback: "deny" },
                agents: {},
              },
            });
            async function run(decision?: "deny" | "allow-once") {
              const mark = state.path(`started-${decision ?? "pending"}`);
              const command = `touch ${shellEscape(mark)} && sleep 45`;
              const { id } = await fixture.client.request<{ id: string }>("cron.add", {
                name: `exec timeout ${decision ?? "pending"}`,
                agentId: "main",
                schedule: { kind: "every", everyMs: 86_400_000 },
                sessionTarget: "isolated",
                wakeMode: "now",
                delivery: { mode: "none" },
                payload: { kind: "agentTurn", message: "must not run", toolsAllow: ["exec"] },
                trigger: {
                  script: `const result = await exec(${JSON.stringify({ command, timeoutSeconds: 60 })}); return { fire: false, state: { status: result.status, output: result.aggregated } };`,
                },
              });
              expect(await fixture.client.request("cron.run", { id, mode: "force" })).toMatchObject(
                {
                  enqueued: true,
                },
              );
              const runs = async () =>
                (
                  await fixture.client.request<{
                    entries: { status: string; error?: string; errorReason?: string }[];
                  }>("cron.runs", { id, limit: 1 })
                ).entries;
              const approvalId = await vi.waitFor(
                async () => {
                  const pending = await fixture.client.request<
                    { id: string; request: { command?: string } }[]
                  >("exec.approval.list", {});
                  const approval = pending.find((entry) => entry.request.command === command);
                  if (!approval) {
                    const job = await fixture.client.request<{ state: { triggerState?: unknown } }>(
                      "cron.get",
                      { id },
                    );
                    throw new Error(
                      `Expected an exec approval; trigger state: ${JSON.stringify(job.state.triggerState)}; run history: ${JSON.stringify(await runs())}`,
                    );
                  }
                  return approval.id;
                },
                { timeout: 32_000, interval: 250 },
              );
              if (decision) {
                await fixture.client.request("exec.approval.resolve", { id: approvalId, decision });
              }
              if (decision === "allow-once") {
                await vi.waitFor(() => expect(existsSync(mark)).toBe(true), { timeout: 10_000 });
              }
              return await vi.waitFor(
                async () => {
                  const entries = await runs();
                  expect(entries).toHaveLength(1);
                  return { ...entries[0], processStarted: existsSync(mark) };
                },
                { timeout: 38_000, interval: 250 },
              );
            }
            const denied = await run("deny");
            const pending = await run();
            const running = await run("allow-once");
            expect(denied).toMatchObject({ status: "skipped", processStarted: false });
            expect([pending, running]).toMatchObject([
              {
                status: "error",
                errorReason: "timeout",
                error: expect.stringContaining("exec was waiting for approval"),
                processStarted: false,
              },
              {
                status: "error",
                errorReason: "timeout",
                error: expect.stringContaining("an exec command had already started"),
                processStarted: true,
              },
            ]);
            expect(fixture.requests).toEqual([]);
          },
          () => fixture.close(),
        );
      },
    );
  },
);
