import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { planCronJobMutation } from "./store/job-mutations.js";
import { cronStreamExecApprovalBinding } from "./stream-exec-authority.js";

const sessionKey = "agent:main:dashboard:creator";
function proposal(nowMs: number, profileId = "fixture-operator", command = ["node", "watch.js"]) {
  const plan = planCronJobMutation(
    { version: 1, jobs: [] },
    {
      kind: "add",
      input: {
        id: "watcher",
        agentId: "main",
        name: "Watcher",
        enabled: true,
        schedule: { kind: "stream", command },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Handle events", toolsAllow: ["*"] },
        owner: { agentId: "main", sessionKey, accountId: "default" },
      },
      options: {
        captured: false,
        saver: { profileId, limited: false },
        sourceConversation: { sessionKey, sessionId: "creator-session" },
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: sessionKey,
          ownerAccountId: "default",
        },
      },
    },
    { nowMs, defaultAgentId: "main", cronConfig: { triggers: { enabled: true } } },
  );
  return { method: "cron.add" as const, job: expectDefined(plan.job, "planned watcher") };
}

it("keeps the approved creation stable across time while binding its owner and command", () => {
  const shown = proposal(1_000);
  const accepted = proposal(2_000);
  expect(shown.job.ownerProfileId).toBe("fixture-operator");
  const binding = cronStreamExecApprovalBinding(shown);
  expect(cronStreamExecApprovalBinding(accepted)).toBe(binding);
  expect(cronStreamExecApprovalBinding(proposal(2_000, "another-person"))).not.toBe(binding);
  expect(cronStreamExecApprovalBinding(proposal(2_000, undefined, ["node", "other.js"]))).not.toBe(
    binding,
  );
});
