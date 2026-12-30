import type { ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

it.for([
  { roles: true, waits: true },
  { roles: true, waits: false },
  { roles: false, waits: true },
  { roles: false, waits: false },
])(
  "lets the owner create and edit an automation after a child finishes (roles: $roles, waits: $waits)",
  { timeout: 180_000 },
  async ({ roles, waits }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async ({ sender, alice, state, providerReplies }) => {
        const prompt = "Plan the garden with a helper.";
        const task = "Inspect the garden beds.";
        const finding = "GARDEN_BEDS_DRY";
        const childMayFinish = createDeferred();
        const finished = createDeferred();
        const outputs: string[] = [];
        let started = false;
        let planned = false;
        const text = (response: ServerResponse, value: string) =>
          writeOpenAiResponsesText(response, {
            text: value,
            messageId: `msg-${crypto.randomUUID()}`,
            responseId: `resp-${crypto.randomUUID()}`,
          });
        providerReplies.reply = (body, response) => {
          const { input, tools } = JSON.parse(body) as {
            input: Array<{ type?: string; output?: unknown }>;
            tools?: unknown[];
          };
          if (!tools?.length) {
            text(response, "Garden");
            return;
          }
          if (!body.includes(prompt)) {
            void childMayFinish.promise.then(() => text(response, finding));
            return;
          }
          if (!started) {
            started = true;
            writeToolCall(response, "sessions_spawn", {
              task,
              context: "isolated",
              runtime: "subagent",
              completionTarget: "parent",
              cleanup: "keep",
            });
            return;
          }
          if (!body.includes(finding)) {
            if (waits) {
              writeToolCall(response, "sessions_yield", {});
            } else {
              text(response, "The helper is working.");
            }
            childMayFinish.resolve();
            return;
          }
          const output = JSON.stringify(
            input.findLast((item) => item.type === "function_call_output")?.output ?? "",
          );
          if (body.includes("Water the garden twice.")) {
            outputs.push(output);
            text(response, "Done.");
            finished.resolve();
            return;
          }
          if (body.includes("Water the garden once.")) {
            outputs.push(output);
            const jobId = /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(output)?.[0];
            if (!jobId) {
              text(response, "Not saved.");
              finished.resolve();
              return;
            }
            writeToolCall(response, "automations", {
              action: "update",
              jobId,
              job: { payload: { kind: "agentTurn", message: "Water the garden twice." } },
            });
            return;
          }
          if (!planned) {
            planned = true;
            writeToolCall(response, "automations", { action: "plan", names: ["Garden"] });
            return;
          }
          writeToolCall(response, "automations", {
            action: "add",
            job: {
              name: "Garden",
              enabled: false,
              schedule: { kind: "every", everyMs: 3_600_000 },
              sessionTarget: "isolated",
              payload: { kind: "agentTurn", message: "Water the garden once." },
              delivery: { mode: "none" },
            },
          });
        };
        const session = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Garden" },
          { signal },
        );
        await sender.request(
          "chat.send",
          {
            agentId: "main",
            sessionKey: session.key,
            message: prompt,
            idempotencyKey: `garden-${roles}-${waits}`,
          },
          { signal },
        );
        await withinTest(finished.promise, signal);
        await expect
          .poll(
            async () => {
              const { sessions } = await sender.request<{
                sessions: Array<{ hasActiveRun?: boolean }>;
              }>("sessions.list", { agentId: "main" }, { signal });
              return sessions.some((row) => row.hasActiveRun);
            },
            { timeout: 30_000 },
          )
          .toBe(false);
        const database = openNodeSqliteDatabase(resolveOpenClawStateSqlitePath(state.env));
        try {
          const rows = database.prepare("SELECT job_json FROM cron_jobs").all();
          expect(rows, outputs.join("\n")).toHaveLength(1);
          const job = JSON.parse(String(rows[0]?.job_json));
          expect(job, outputs.join("\n")).toMatchObject({
            ownerProfileId: alice.id,
            payload: { message: "Water the garden twice." },
          });
          expect(job).not.toHaveProperty("scopeLimit");
        } finally {
          database.close();
        }
      },
      {
        cronEnabled: true,
        withoutRoles: !roles,
        tools: {
          profile: "minimal",
          alsoAllow: ["sessions_spawn", "sessions_yield", "automations"],
        },
      },
    );
  },
);
