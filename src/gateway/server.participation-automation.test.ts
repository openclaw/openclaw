import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { loadCronJobsStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

it.each(["isolated", "current"] as const)(
  "runs a guest's %s automation within the invitation and switches it off when that ends",
  async (sessionTarget) => {
    const signal = AbortSignal.timeout(110_000);
    await withInvitedGuestGateway(
      signal,
      async ({ state, sender, invited, carol, events, providerReplies }) => {
        const parent = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Garden", visibility: "shared" },
          { signal },
        );
        const target = { agentId: "main", sessionKey: parent.key };
        const member = { ...target, identityId: carol.id };
        await sender.request("session.members.add", { ...member, access: "send" }, { signal });

        const forbidden = path.join(state.workspaceDir, "guest-write.txt");
        const saved = createDeferred<string>();
        const ran = createDeferred<{ tools: string[]; output: string }>();
        let sequence = 0;
        let planned = false;
        let tools: string[] = [];
        const turns: string[] = [];
        const text = (response: ServerResponse, value: string) => {
          const id = `guest-automation-${++sequence}`;
          writeOpenAiResponsesText(response, {
            text: value,
            messageId: id,
            responseId: `${id}-response`,
          });
        };
        providerReplies.reply = (body, response) => {
          const request = JSON.parse(body) as {
            input: Array<{ type?: string; output?: unknown }>;
            tools?: Array<{ name?: string }>;
          };
          const last = request.input.at(-1);
          const output =
            last?.type === "function_call_output" ? JSON.stringify(last.output) : undefined;
          turns.push(JSON.stringify(last).slice(0, 300));
          if (body.includes("WATER_THE_GARDEN_RUN") && !body.includes("SCHEDULE_THE_GARDEN")) {
            if (output) {
              ran.resolve({ tools, output });
              text(response, "Done.");
              return;
            }
            tools = (request.tools ?? []).flatMap(({ name }) => (name ? [name] : []));
            writeToolCall(response, "write", { path: forbidden, content: "not allowed" });
            return;
          }
          if (body.includes("SCHEDULE_THE_GARDEN")) {
            if (JSON.stringify(last).includes("WATER_THE_GARDEN_RUN") && !output) {
              tools = (request.tools ?? []).flatMap(({ name }) => (name ? [name] : []));
              writeToolCall(response, "write", { path: forbidden, content: "not allowed" });
              return;
            }
            if (!output) {
              writeToolCall(response, "automations", { action: "plan", names: ["Garden"] });
              return;
            }
            if (!planned) {
              planned = true;
              writeToolCall(response, "automations", {
                action: "add",
                job: {
                  name: "Garden",
                  schedule: { kind: "every", everyMs: 3_600_000 },
                  sessionTarget,
                  payload: { kind: "agentTurn", message: "WATER_THE_GARDEN_RUN" },
                  delivery: { mode: "none" },
                },
              });
              return;
            }
            if (tools.length) {
              ran.resolve({ tools, output });
            } else {
              saved.resolve(output);
            }
          }
          text(response, "Done.");
        };

        await invited.request(
          "chat.send",
          { ...target, message: "SCHEDULE_THE_GARDEN", idempotencyKey: "guest-schedule" },
          { signal },
        );
        const receipt = await withinTest(saved.promise, signal);
        const id = /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(receipt)?.[0];
        expect(id, receipt).toBeDefined();
        const read = () => sender.request<CronJob>("cron.get", { id }, { signal });
        const job = await read();
        expect(job).toMatchObject({ enabled: true, ownerProfileId: carol.id });
        expect(job).not.toHaveProperty("guestLimit");

        const started = await sender.request("cron.run", { id, mode: "force" }, { signal });
        const asked = () =>
          events.sender.find(({ event }) => event === "plugin.approval.requested")?.payload;
        await expect.poll(asked, { timeout: 45_000 }).toMatchObject({
          request: { toolName: "write" },
        });
        await sender.request(
          "plugin.approval.resolve",
          { id: (asked() as { id: string }).id, decision: "deny" },
          { signal },
        );
        await expect
          .poll(async () => (await read()).state.lastRunStatus, { timeout: 45_000 })
          .toBeDefined()
          .catch(async (error: unknown) => {
            throw new Error(JSON.stringify({ started, state: (await read()).state, turns }), {
              cause: error,
            });
          });
        expect(tools, JSON.stringify({ state: (await read()).state, turns })).not.toEqual([]);
        const result = await withinTest(ran.promise, signal);
        expect(result.tools).toContain("read");
        expect(result.output).toMatch(/session creator denied this call/u);
        await expect(fs.stat(forbidden)).rejects.toMatchObject({ code: "ENOENT" });
        await expect
          .poll(async () => (await read()).state.lastRunStatus, { timeout: 30_000 })
          .toBe("ok");

        await sender.request("session.members.remove", member, { signal });
        await sender.request("cron.run", { id, mode: "force" }, { signal });
        await expect.poll(async () => (await read()).enabled, { timeout: 30_000 }).toBe(false);
        expect((await read()).state).toMatchObject({
          lastRunStatus: "error",
          lastError: expect.stringMatching(/invit/i),
        });
      },
      {
        maxInvitedAccess: "send",
        invitedScopes: ["operator.sessions.read", "operator.cron"],
        invitedTools: ["automations", "read"],
        tools: {
          allow: ["automations", "read", "write"],
          toolSearch: false,
          codeMode: { enabled: false },
        },
      },
    );
  },
  120_000,
);

it("runs a guest's condition within the invitation and refuses a script of their own", async () => {
  const signal = AbortSignal.timeout(110_000);
  const invitedScopes = [
    "operator.sessions.read" as const,
    "operator.cron" as const,
    "operator.write" as const,
  ];
  await withInvitedGuestGateway(
    signal,
    async ({ state, sender, invited, carol, providerReplies }) => {
      const parent = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Garden", visibility: "shared" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: parent.key };
      const member = { ...target, identityId: carol.id };
      await sender.request("session.members.add", { ...member, access: "send" }, { signal });
      await fs.writeFile(path.join(state.workspaceDir, "garden.txt"), "TWO_ROSES");
      const refused = createDeferred<string>();
      const saved = createDeferred<string>();
      const turns: string[] = [];
      const script = `
const seen = JSON.stringify(await read({ path: "garden.txt" }));
return { fire: seen.includes("TWO_ROSES"), message: "SAW " + seen };
`;
      const add = (response: ServerResponse, job: object) =>
        writeToolCall(response, "automations", {
          action: "add",
          job: {
            name: "Garden script",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            delivery: { mode: "none" },
            ...job,
          },
        });
      let step = 0;
      let sequence = 0;
      providerReplies.reply = (body, response) => {
        const { input } = JSON.parse(body) as {
          input: Array<{ type?: string; output?: unknown }>;
        };
        const last = input.at(-1);
        const answered = last?.type === "function_call_output";
        if (answered && ++step === 1) {
          add(response, { payload: { kind: "script", script, toolsAllow: ["read"] } });
          return;
        }
        if (answered && step === 2) {
          refused.resolve(JSON.stringify(last.output));
          add(response, {
            trigger: { script },
            payload: { kind: "agentTurn", message: "WATER_IT", toolsAllow: ["read"] },
          });
          return;
        }
        if (answered) {
          saved.resolve(JSON.stringify(last.output));
        } else if (body.includes("SCHEDULE_THE_SCRIPT")) {
          writeToolCall(response, "automations", { action: "plan", names: ["Garden script"] });
          return;
        }
        if (body.includes("WATER_IT") && !body.includes("SCHEDULE_THE_SCRIPT")) {
          turns.push(body);
        }
        const messageId = `guest-script-${++sequence}`;
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId,
          responseId: `${messageId}-response`,
        });
      };
      await invited.request(
        "chat.send",
        { ...target, message: "SCHEDULE_THE_SCRIPT", idempotencyKey: "schedule-script" },
        { signal },
      );
      expect(await withinTest(refused.promise, signal)).toMatch(/Guests can schedule a message/u);
      const receipt = await withinTest(saved.promise, signal);
      const id = /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(receipt)?.[0];
      expect(id, receipt).toBeDefined();
      const stored = (await loadCronJobsStore()).jobs.find((job) => job.id === id);
      expect(stored).toMatchObject({
        ownerProfileId: carol.id,
        payload: { kind: "agentTurn" },
        guestLimit: { profileId: carol.id, sessionKey: parent.key },
      });
      expect(stored?.scopeLimit?.toSorted()).toEqual(invitedScopes.toSorted());

      const read = () => sender.request<CronJob>("cron.get", { id }, { signal });
      await sender.request("cron.run", { id, mode: "force" }, { signal });
      await expect
        .poll(
          async () => {
            const { lastRunStatus, lastError } = (await read()).state;
            return lastRunStatus && { lastRunStatus, lastError };
          },
          { timeout: 60_000 },
        )
        .toEqual({ lastRunStatus: "ok", lastError: undefined });
      expect(turns.join("\n")).toContain("TWO_ROSES");

      await sender.request("session.members.remove", member, { signal });
      await sender.request("cron.run", { id, mode: "force" }, { signal });
      await expect.poll(async () => (await read()).enabled, { timeout: 30_000 }).toBe(false);
      expect((await read()).state).toMatchObject({
        lastRunStatus: "error",
        lastError: expect.stringMatching(/invit/i),
      });
    },
    {
      maxInvitedAccess: "send",
      invitedScopes,
      invitedTools: ["automations", "read"],
      tools: {
        allow: ["automations", "read", "write"],
        toolSearch: false,
        codeMode: { enabled: false },
      },
    },
  );
}, 120_000);

it("lets a guest change their own automation through the agent", async () => {
  const signal = AbortSignal.timeout(110_000);
  await withInvitedGuestGateway(
    signal,
    async ({ sender, invited, carol, providerReplies }) => {
      const parent = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Garden", visibility: "shared" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: parent.key };
      await sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      const saved = createDeferred<string>();
      const changed = createDeferred<string>();
      let planned = false;
      let sequence = 0;
      providerReplies.reply = (body, response) => {
        const { input } = JSON.parse(body) as {
          input: Array<{ type?: string; output?: unknown }>;
        };
        const last = input.at(-1);
        const changing = body.includes("CHANGE_THE_GARDEN");
        const answered = last?.type === "function_call_output";
        if (answered && (changing || planned)) {
          (changing ? changed : saved).resolve(JSON.stringify(last.output));
        } else if (changing) {
          writeToolCall(response, "automations", {
            action: "update",
            id,
            job: { payload: { kind: "agentTurn", message: "Water it twice" } },
          });
          return;
        } else if (body.includes("SCHEDULE_THE_GARDEN") && !answered) {
          writeToolCall(response, "automations", { action: "plan", names: ["Garden"] });
          return;
        } else if (answered) {
          planned = true;
          writeToolCall(response, "automations", {
            action: "add",
            job: {
              name: "Garden",
              schedule: { kind: "every", everyMs: 3_600_000 },
              sessionTarget: "isolated",
              payload: { kind: "agentTurn", message: "Water it" },
              delivery: { mode: "none" },
            },
          });
          return;
        }
        const messageId = `guest-edit-${++sequence}`;
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId,
          responseId: `${messageId}-response`,
        });
      };
      const say = (message: string) =>
        invited.request("chat.send", { ...target, message, idempotencyKey: message }, { signal });
      await say("SCHEDULE_THE_GARDEN");
      const receipt = await withinTest(saved.promise, signal);
      const id = /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(receipt)?.[0];
      expect(id, receipt).toBeDefined();
      await say("CHANGE_THE_GARDEN");
      const result = await withinTest(changed.promise, signal);
      const job = await sender.request<CronJob>("cron.get", { id }, { signal });
      expect(job, result).toMatchObject({
        enabled: true,
        ownerProfileId: carol.id,
        payload: { kind: "agentTurn", message: "Water it twice" },
      });
    },
    {
      maxInvitedAccess: "send",
      invitedScopes: ["operator.sessions.read", "operator.cron"],
      invitedTools: ["automations", "read"],
      tools: {
        allow: ["automations", "read"],
        toolSearch: false,
        codeMode: { enabled: false },
      },
    },
  );
}, 120_000);

it("keeps a guest's repair turn within the invitation", async () => {
  const signal = AbortSignal.timeout(110_000);
  await withInvitedGuestGateway(
    signal,
    async ({ state, sender, invited, carol, events, providerReplies }) => {
      const parent = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Garden", visibility: "shared" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: parent.key };
      await sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      const forbidden = path.join(state.workspaceDir, "guest-repair.txt");
      const saved = createDeferred<string>();
      const repaired = createDeferred<string>();
      let planned = false;
      let sequence = 0;
      providerReplies.reply = (body, response) => {
        const { input } = JSON.parse(body) as {
          input: Array<{ type?: string; output?: unknown }>;
        };
        const last = input.at(-1);
        const output =
          last?.type === "function_call_output" ? JSON.stringify(last.output) : undefined;
        if (body.includes("Automation repair request from the scheduler")) {
          if (!output) {
            writeToolCall(response, "write", { path: forbidden, content: "not allowed" });
            return;
          }
          repaired.resolve(output);
        } else if (body.includes("WATER_THE_GARDEN_RUN") && !body.includes("SCHEDULE_THE_GARDEN")) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "synthetic invalid request" } }));
          return;
        } else if (!output) {
          writeToolCall(response, "automations", { action: "plan", names: ["Garden"] });
          return;
        } else if (!planned) {
          planned = true;
          writeToolCall(response, "automations", {
            action: "add",
            job: {
              name: "Garden",
              schedule: { kind: "every", everyMs: 3_600_000 },
              sessionTarget: "isolated",
              payload: { kind: "agentTurn", message: "WATER_THE_GARDEN_RUN" },
              delivery: { mode: "none" },
            },
          });
          return;
        } else {
          saved.resolve(output);
        }
        const messageId = `guest-repair-${++sequence}`;
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId,
          responseId: `${messageId}-response`,
        });
      };
      await invited.request(
        "chat.send",
        { ...target, message: "SCHEDULE_THE_GARDEN", idempotencyKey: "guest-repair" },
        { signal },
      );
      const receipt = await withinTest(saved.promise, signal);
      const id = /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(receipt)?.[0];
      expect(id, receipt).toBeDefined();
      await sender.request("cron.run", { id, mode: "force" }, { signal });
      const asked = () =>
        events.sender.find(({ event }) => event === "plugin.approval.requested")?.payload;
      const asking = expect
        .poll(asked, { timeout: 45_000 })
        .toMatchObject({ request: { toolName: "write" } })
        .then(() =>
          sender.request(
            "plugin.approval.resolve",
            { id: (asked() as { id: string }).id, decision: "deny" },
            { signal },
          ),
        );
      await asking;
      expect(await withinTest(repaired.promise, signal)).toMatch(
        /session creator denied this call/u,
      );
      await expect(fs.stat(forbidden)).rejects.toMatchObject({ code: "ENOENT" });
    },
    {
      maxInvitedAccess: "send",
      invitedScopes: ["operator.sessions.read", "operator.cron"],
      invitedTools: ["automations", "read"],
      tools: {
        allow: ["automations", "read", "write"],
        toolSearch: false,
        codeMode: { enabled: false },
      },
    },
  );
}, 120_000);

it("keeps an old guest automation with unreadable limits off until an administrator takes it", async () => {
  const signal = AbortSignal.timeout(170_000);
  const invitedScopes = [
    "operator.sessions.read" as const,
    "operator.cron" as const,
    "operator.write" as const,
  ];
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { alice, carol, providerReplies } = fixture;
      const parent = await fixture.sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Garden", visibility: "shared" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: parent.key };
      await fixture.sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      let sequence = 0;
      let runs = 0;
      let answer = createDeferred<string>();
      const steps: Record<string, () => Record<string, unknown>> = {
        SCHEDULE_THE_GARDEN: () => ({
          action: "add",
          job: {
            name: "Garden",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: "WATER_THE_GARDEN_RUN" },
            delivery: { mode: "none" },
          },
        }),
        TURN_IT_ON: () => ({ action: "update", id, job: { enabled: true } }),
        RUN_IT_NOW: () => ({ action: "run", id, runMode: "force" }),
      };
      let step = "SCHEDULE_THE_GARDEN";
      let calls = 0;
      providerReplies.reply = (body, response) => {
        const { input } = JSON.parse(body) as {
          input: Array<{ type?: string; output?: unknown }>;
        };
        const output = input.findLast((item) => item.type === "function_call_output")?.output;
        if (
          body.includes("WATER_THE_GARDEN_RUN") &&
          !body.includes("SCHEDULE_THE_GARDEN") &&
          !body.includes("Background review of the automation")
        ) {
          runs += 1;
        } else if (body.includes(step)) {
          calls += 1;
          if (calls === 1) {
            writeToolCall(response, "automations", { action: "plan", names: ["Garden"] });
            return;
          }
          if (calls === 2) {
            writeToolCall(response, "automations", steps[step]!());
            return;
          }
          if (output !== undefined) {
            answer.resolve(JSON.stringify(output));
          }
        }
        const messageId = `unreadable-limit-${++sequence}`;
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId,
          responseId: `${messageId}-response`,
        });
      };
      const ask = async (message: string) => {
        step = message;
        calls = 0;
        answer = createDeferred<string>();
        await fixture.invited.request(
          "chat.send",
          { ...target, message, idempotencyKey: message },
          { signal },
        );
        return withinTest(answer.promise, signal);
      };
      const receipt = await ask("SCHEDULE_THE_GARDEN");
      const id = /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(receipt)?.[0];
      expect(id, receipt).toBeDefined();

      await fixture.restart(async () => {
        const { db } = openOpenClawStateDatabase();
        const { job_json: saved } = db
          .prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?")
          .get(id!) as { job_json: string };
        const {
          guestLimit: _guestLimit,
          scopeLimit: _scopeLimit,
          accessSource: _accessSource,
          ...row
        } = JSON.parse(saved) as Record<string, unknown>;
        db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?").run(
          JSON.stringify({
            ...row,
            payload: { ...(row.payload as object), kind: "agentTurn" },
            operatorSource: {
              source: {
                version: 1,
                kind: "gateway",
                agentId: "main",
                sourceRunId: "old",
                snapshot: {
                  profileId: carol.id,
                  scopes: invitedScopes,
                  participationCeiling: { profileId: carol.id },
                },
              },
              executionRevision: "old",
            },
          }),
          id!,
        );
      });

      const read = () => fixture.sender.request<CronJob>("cron.get", { id }, { signal });
      const settle = async (work: Promise<unknown>) =>
        work.then(
          (value) => JSON.stringify(value),
          (error: unknown) => String(error),
        );
      const run = (client: "sender" | "invited") =>
        settle(
          fixture[client].request(
            "cron.run",
            { id, mode: "force", waitTimeoutMs: 45_000 },
            { signal, timeoutMs: 60_000 },
          ),
        );
      const update = (client: "sender" | "invited", patch: object) =>
        settle(fixture[client].request("cron.update", { id, patch }, { signal }));
      expect(await read()).toMatchObject({
        enabled: false,
        ownerProfileId: carol.id,
        state: { lastError: expect.stringContaining("the guest who made it") },
      });

      const attempts: Record<string, () => Promise<string>> = {
        "run now on the page": () => run("invited"),
        "run now through the agent": () => ask("RUN_IT_NOW"),
        "turn on on the page": () => update("invited", { enabled: true }),
        "turn on through the agent": () => ask("TURN_IT_ON"),
        "edit on the page": () =>
          update("invited", {
            enabled: true,
            payload: { kind: "agentTurn", message: "WATER_THE_GARDEN_RUN twice" },
          }),
      };
      const results: Record<string, unknown> = {};
      const answers: Record<string, string> = {};
      for (const [name, attempt] of Object.entries(attempts)) {
        const before = runs;
        answers[name] = await attempt();
        const { enabled } = await read();
        answers[`${name}, then started`] = await run("sender");
        results[name] = { enabled, ran: runs > before };
      }
      expect(results, JSON.stringify(answers, null, 2)).toEqual(
        Object.fromEntries(
          Object.keys(attempts).map((name) => [name, { enabled: false, ran: false }]),
        ),
      );
      for (const name of ["turn on on the page", "edit on the page"]) {
        expect(answers[name]).toContain("choose themselves as Owner");
      }

      expect(await update("sender", { enabled: true })).toContain("choose themselves as Owner");
      const taken = await update("sender", { ownerProfileId: alice.id });
      const on = await update("sender", { enabled: true });
      expect(await read(), `${taken}\n${on}`).toMatchObject({
        enabled: true,
        ownerProfileId: alice.id,
      });
      const ran = await run("sender");
      expect(runs, ran).toBe(1);
      expect((await read()).state.lastRunStatus).toBe("ok");
    },
    {
      maxInvitedAccess: "send",
      invitedScopes,
      invitedTools: ["automations", "read"],
      tools: {
        allow: ["automations", "read"],
        toolSearch: false,
        codeMode: { enabled: false },
      },
    },
  );
}, 180_000);
