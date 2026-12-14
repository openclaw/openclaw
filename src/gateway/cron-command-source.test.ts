import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CronService } from "../cron/service.js";
import type { CronJob } from "../cron/types.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { runCronCommandUnderSource } from "./cron-command-source.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { recoveryFixture } from "./operator-run-recovery.test-support.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import { handleUsersSetRole } from "./server-methods/users-role.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";

const device: OpenClawIdTunnelPrincipal = {
  kind: "owner",
  peerKey: `iroh:${"de".repeat(32)}`,
  authority: { clawId: "command-claw", rootPub: "command-root", listedSeq: 1 },
};
const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

it("refuses the next saved command when its requester now requires a sandbox", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const email = "command-requester@example.test";
      const cfg: OpenClawConfig = {
        gateway: {
          auth: {
            mode: "trusted-proxy",
            identityScopes: { [email]: ["operator.admin"] },
            trustedProxy: { userHeader: "x-fixture-user", allowUsers: [email] },
          },
          roles: {
            default: "isolated",
            definitions: {
              host: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
              isolated: {
                scopes: ["operator.write"],
                agents: "*",
                sessions: { others: "write" },
                sandbox: "required",
              },
            },
          },
        },
      };
      const requester = await ensureCanonicalUserProfileForEmail(email);
      await setCanonicalUserProfileRole(requester.id, "host");
      const context = createContext(
        [["users.setRole", "operator.admin", "users", handleUsersSetRole]],
        () => cfg,
      );
      const { snapshot } = await recoveryFixture(stateDir, requester.id, {
        context,
        config: cfg,
        tokenlessDevice: true,
        trustedProxyUser: email,
      });
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler: createTestGatewayScheduler(),
        cronEnabled: false,
        defaultAgentId: "main",
        log: silent,
        enqueueSystemEvent: () => {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
        runCommandJob: (params) => runCronCommandUnderSource(params, () => context),
      });
      context.cron = cron;
      const marker = path.join(stateDir, "command-ran");
      const definition = {
        name: "Saved command",
        enabled: true,
        schedule: { kind: "every" as const, everyMs: 3_600_000 },
        sessionTarget: "isolated" as const,
        wakeMode: "next-heartbeat" as const,
        payload: {
          kind: "command" as const,
          argv: [
            process.execPath,
            "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x")`,
          ],
          timeoutSeconds: 30,
        },
      };
      try {
        const saved = await cron.add(definition, {
          operatorSource: {
            version: 1,
            kind: "gateway",
            agentId: "main",
            sourceRunId: "command-creation",
            snapshot,
          },
        });
        await cron.run(saved.id, "force");
        expect(fs.readFileSync(marker, "utf8")).toBe("x");
        const owner = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
        await dispatchGatewayRequestInProcess(
          "users.setRole",
          { profileId: requester.id, role: "isolated" },
          {
            context,
            client: createOperatorClient({ profileId: owner.id, scopes: ["operator.admin"] }),
          },
        );
        await cron.run(saved.id, "force");
        expect(fs.readFileSync(marker, "utf8")).toBe("x");
        expect(cron.getJob(saved.id)?.enabled).toBe(false);
        expect(cron.getJob(saved.id)?.state).toMatchObject({
          lastRunStatus: "error",
          lastError: expect.stringContaining("Create an agent-turn automation"),
        });

        // Historical admin-authored commands have no saved requester to restore.
        const local = await cron.add({ ...definition, name: "Local command" });
        await cron.run(local.id, "force");
        expect(fs.readFileSync(marker, "utf8")).toBe("xx");
        expect(cron.getJob(local.id)?.state.lastRunStatus).toBe("ok");
      } finally {
        cron.stop();
      }
    },
  );
});

/** Real durable cron owner and real OS commands; only the original device's listing changes. */
it.each(["source removal", "named-person Stop"] as const)(
  "applies %s to a real admitted Cron command",
  async (change) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const peers = new Map([[device.peerKey, device]]);
      const publish = () => setOpenClawIdTunnelPrincipalLookup((key) => peers.get(key));
      publish();
      const context = createContext();
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
      const { snapshot } = await recoveryFixture(stateDir, profile.id, {
        context,
        openclawIdPrincipal: device,
      });
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler: createTestGatewayScheduler(),
        cronEnabled: true,
        defaultAgentId: "main",
        log: silent,
        enqueueSystemEvent: () => {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
        runCommandJob: (params) => runCronCommandUnderSource(params, resolveGatewayContext),
      });
      context.cron = cron;
      const ran = path.join(stateDir, "command-ran");
      const started = path.join(stateDir, "command-started");
      const release = path.join(stateDir, "command-release");
      fs.writeFileSync(release, "");
      const add = (source: string) =>
        cron.add(
          {
            name: "device command",
            enabled: true,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "next-heartbeat",
            payload: {
              kind: "command",
              argv: [process.execPath, "-e", source],
              timeoutSeconds: 60,
            },
          },
          {
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "turn",
              snapshot,
            },
          },
        );
      try {
        const once = await add(`require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x")`);
        await cron.run(once.id, "force");
        expect(fs.readFileSync(ran, "utf8")).toBe("x");
        expect(cron.getJob(once.id)?.state.lastRunStatus).toBe("ok");

        const held = await add(
          `const fs = require("node:fs");
         const watcher = fs.watch(${JSON.stringify(release)});
         watcher.once("change", () => { watcher.close(); fs.appendFileSync(${JSON.stringify(ran)}, "y"); });
         fs.writeFileSync(${JSON.stringify(started)}, "");`,
        );
        const running = cron.run(held.id, "force");
        await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), { timeout: 15_000 });
        if (change === "named-person Stop") {
          await stopWorkStartedBy(context, {
            profileId: profile.id,
            stopReason: "access-reduced",
          });
        } else {
          peers.delete(device.peerKey);
          publish();
        }
        fs.writeFileSync(release, "go");
        await running;
        expect(cron.getJob(held.id)?.state.lastRunStatus).toBe(
          change === "named-person Stop" ? "error" : "ok",
        );
        expect(fs.readFileSync(ran, "utf8")).toBe(change === "named-person Stop" ? "x" : "xy");

        if (change === "named-person Stop") {
          return;
        }

        await cron.run(once.id, "force");
        expect(fs.readFileSync(ran, "utf8")).toBe("xy");
        expect(cron.getJob(once.id)?.state).toMatchObject({
          lastRunStatus: "error",
          lastError: expect.stringContaining("operator authority"),
        });
      } finally {
        fs.writeFileSync(release, "go");
        cron.stop();
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
    });
  },
);

it("the role writer settles the selected direct Cron process tree and preserves another requester", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const cfg: OpenClawConfig = {
        gateway: {
          auth: {
            mode: "trusted-proxy" as const,
            identityScopes: {
              "selected-cron@example.test": ["operator.admin"],
              "other-cron@example.test": ["operator.admin"],
            },
            trustedProxy: {
              userHeader: "x-fixture-user",
              allowUsers: ["selected-cron@example.test", "other-cron@example.test"],
            },
          },
          roles: {
            default: "admin",
            definitions: {
              admin: {
                scopes: ["operator.admin"],
                agents: "*" as const,
                sessions: { others: "write" as const },
              },
              reader: {
                scopes: ["operator.read"],
                agents: "*" as const,
                sessions: { others: "view" as const },
              },
            },
          },
        },
      };
      const context = createContext(
        [["users.setRole", "operator.admin", "users", handleUsersSetRole]],
        () => cfg,
      );
      const people = await Promise.all(
        ["selected", "other"].map((x) =>
          ensureCanonicalUserProfileForEmail(x + "-cron@example.test"),
        ),
      );
      for (const person of people) {
        await setCanonicalUserProfileRole(person.id, "admin");
      }
      const sources = await Promise.all(
        people.map((p, i) =>
          recoveryFixture(stateDir, p.id, {
            context,
            config: cfg,
            tokenlessDevice: true,
            trustedProxyUser: ["selected", "other"][i] + "-cron@example.test",
            sessionKey: `agent:main:cron-${i}`,
            sessionId: `cron-${i}`,
          }),
        ),
      );
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler: createTestGatewayScheduler(),
        cronEnabled: true,
        defaultAgentId: "main",
        log: silent,
        enqueueSystemEvent: () => {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
        runCommandJob: (p) => runCronCommandUnderSource(p, () => context),
      });
      context.cron = cron;
      const files = ["selected", "other"].map((x) => ({
        start: path.join(stateDir, x + ".start"),
        release: path.join(stateDir, x + ".release"),
        effect: path.join(stateDir, x + ".effect"),
      }));
      const jobs: CronJob[] = [];
      const runs: Promise<unknown>[] = [];
      try {
        for (let i = 0; i < 2; i++) {
          const f = expectDefined(files[i], `requester ${i} files`);
          fs.writeFileSync(f.release, "");
          const child = `const fs=require('fs');const w=fs.watch(${JSON.stringify(f.release)});w.once('change',()=>{w.close();fs.writeFileSync(${JSON.stringify(f.effect)},'done')});fs.writeFileSync(${JSON.stringify(f.start)},'ready');`;
          const code = `const cp=require('child_process');const c=cp.spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'inherit'});c.on('exit',code=>process.exit(code??1));`;
          const job = await cron.add(
            {
              name: "process tree " + i,
              enabled: true,
              schedule: { kind: "every", everyMs: 3600000 },
              sessionTarget: "isolated",
              wakeMode: "next-heartbeat",
              payload: {
                kind: "command",
                argv: [process.execPath, "-e", code],
                timeoutSeconds: 60,
              },
            },
            {
              operatorSource: {
                version: 1,
                kind: "gateway",
                agentId: "main",
                sourceRunId: "turn-" + i,
                snapshot: expectDefined(sources[i], `requester ${i} source`).snapshot,
              },
            },
          );
          jobs.push(job);
          runs.push(cron.run(job.id, "force"));
        }
        await vi.waitFor(
          () => {
            if (!files.every((f) => fs.existsSync(f.start))) {
              throw new Error(JSON.stringify(jobs.map((j) => cron.getJob(j.id)?.state)));
            }
          },
          { timeout: 15000 },
        );
        const admin = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
        await dispatchGatewayRequestInProcess(
          "users.setRole",
          { profileId: expectDefined(people[0], "selected requester").id, role: "reader" },
          {
            context,
            client: createOperatorClient({ profileId: admin.id, scopes: ["operator.admin"] }),
          },
        );
        for (const f of files) {
          fs.writeFileSync(f.release, "go");
        }
        await Promise.all(runs);
        const selectedFiles = expectDefined(files[0], "selected files");
        const otherFiles = expectDefined(files[1], "other files");
        const selectedJob = expectDefined(jobs[0], "selected job");
        const otherJob = expectDefined(jobs[1], "other job");
        expect(fs.existsSync(selectedFiles.effect)).toBe(false);
        expect(fs.readFileSync(otherFiles.effect, "utf8")).toBe("done");
        expect(cron.getJob(selectedJob.id)?.state.lastRunStatus).toBe("error");
        expect(cron.getJob(otherJob.id)?.state.lastRunStatus).toBe("ok");
        await cron.run(selectedJob.id, "force");
        expect(fs.existsSync(selectedFiles.effect)).toBe(false);
      } finally {
        for (const f of files) {
          fs.writeFileSync(f.release, "cleanup");
        }
        await Promise.allSettled(runs);
        cron.stop();
      }
    },
  );
});
