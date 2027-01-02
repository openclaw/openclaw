import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type ToolCall = [name: string, input: Record<string, unknown>];
const rows = ["OWN", "OTHER", "LIMITED", "HAND"] as const;
const chatFor = (row: string) => `agent:main:dashboard:report-${row.toLowerCase()}`;
const jobFor = (row: string) => ({
  name: `JOB_${row}`,
  schedule: { kind: "every", everyMs: 86_400_000 },
  sessionTarget: "isolated",
  payload: {
    kind: "agentTurn",
    message: `CHECK_${row}`,
    ...(row === "LIMITED" ? { toolsAllow: ["sessions_send"] } : {}),
  },
  delivery: { mode: "none" },
});

it(
  "lets an automation's report remove that automation and no other",
  { timeout: 180_000 },
  async ({ signal }) => {
    await withInvitedGuestGateway(
      signal,
      async ({ sender, providerReplies }) => {
        const ids: Record<string, string> = {};
        const results = new Map<string, unknown[]>();
        const callsFor = (marker: string): ToolCall[] => {
          const [step, row = ""] = marker.split("_");
          if (step === "WATCH") {
            return [
              ["automations", { action: "plan", names: [`JOB_${row}`] }],
              ["automations", { action: "add", job: jobFor(row) }],
            ];
          }
          return step === "CHECK"
            ? [
                [
                  "sessions_send",
                  { sessionKey: chatFor(row), message: `REPORT_${row}`, timeoutSeconds: 0 },
                ],
              ]
            : [
                [
                  "automations",
                  {
                    action: "remove",
                    ...(row !== "OWN" && { jobId: ids[row === "OTHER" ? "OWN" : row] }),
                  },
                ],
              ];
        };
        const markers = rows.flatMap((row) => [`WATCH_${row}`, `CHECK_${row}`, `REPORT_${row}`]);
        providerReplies.reply = (body, response) => {
          const { input = [] } = JSON.parse(body) as {
            input?: { type?: string; role?: string; output?: unknown }[];
          };
          const markerIn = (entry: unknown) =>
            markers.find((marker) => JSON.stringify(entry).includes(marker));
          const at = input.findLastIndex((entry) => entry.role === "user" && markerIn(entry));
          const marker = markerIn(input[at] ?? "");
          const outputs = input
            .slice(at + 1)
            .flatMap(({ type, output }) => (type === "function_call_output" ? [output] : []));
          const next = marker && callsFor(marker)[outputs.length];
          if (marker) {
            results.set(marker, outputs);
          }
          if (next) {
            writeToolCall(response, ...next);
            return;
          }
          writeOpenAiResponsesText(response, {
            text: "Done.",
            messageId: randomUUID(),
            responseId: randomUUID(),
          });
        };
        const jobNames = async () => {
          const { jobs } = await sender.request<{ jobs: { id: string; name: string }[] }>(
            "cron.list",
            { includeDisabled: true },
          );
          for (const job of jobs) {
            ids[job.name.slice("JOB_".length)] = job.id;
          }
          return jobs.map(({ name }) => name).toSorted();
        };
        for (const row of rows) {
          await sender.request("sessions.create", { key: chatFor(row), agentId: "main" });
        }
        await sender.request("cron.add", {
          ...jobFor("HAND"),
          agentId: "main",
          enabled: true,
          wakeMode: "now",
          sessionKey: chatFor("HAND"),
        });
        for (const row of ["OWN", "OTHER", "LIMITED"]) {
          await sender.request("chat.send", {
            sessionKey: chatFor(row),
            message: `WATCH_${row}`,
            idempotencyKey: randomUUID(),
            deliver: false,
          });
        }
        await expect
          .poll(jobNames, { timeout: 60_000 })
          .toEqual(["JOB_HAND", "JOB_LIMITED", "JOB_OTHER", "JOB_OWN"]);

        for (const row of ["OTHER", "LIMITED", "HAND", "OWN"]) {
          await sender.request("cron.run", { id: ids[row], mode: "force" });
          await expect
            .poll(() => results.get(`REPORT_${row}`)?.length, { timeout: 60_000 })
            .toBe(1);
        }
        expect(String(results.get("REPORT_OTHER"))).toContain(
          "only for the automation that sent the message",
        );
        expect(String(results.get("REPORT_LIMITED"))).toContain("did not run automations");
        expect(String(results.get("REPORT_HAND"))).toContain(
          "Only this automation’s owner or an administrator can change it.",
        );
        expect(await jobNames()).toEqual(["JOB_HAND", "JOB_LIMITED", "JOB_OTHER"]);
        await expect
          .poll(
            async () =>
              JSON.stringify(
                await sender.request("chat.history", { sessionKey: chatFor("OWN"), limit: 20 }),
              ),
            { timeout: 30_000 },
          )
          .toContain('Automation \\"JOB_OWN\\" was deleted.');
      },
      {
        cronEnabled: true,
        tools: {
          allow: ["automations", "sessions_send"],
          codeMode: { enabled: false },
          toolSearch: false,
        },
      },
    );
  },
);
