import { expect, it } from "vitest";
import { createAccountCronScheduledToolPolicy } from "../cron/scheduled-tool-policy.js";
import type { CronStoredJob } from "../cron/types.js";
import { prepareCronReportRemoval } from "./cron-owner-admission.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const person = (id: string) => ({ type: "human" as const, source: "profile" as const, id });
const reported = {
  id: "watch",
  name: "Watch the build",
  enabled: true,
  createdAtMs: 0,
  updatedAtMs: 0,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Check the build" },
  state: {},
  ownerProfileId: "alice",
  createdActor: { type: "agent", id: "main", delegatedBy: person("alice") },
  scheduledToolPolicy: createAccountCronScheduledToolPolicy({
    ownerSessionKey: "agent:main:main",
    ownerAccountId: "default",
  }),
} as CronStoredJob;

function prepare(ownsReport = () => true, job: Partial<CronStoredJob> = {}) {
  let current: CronStoredJob | undefined = reported;
  const cron: Pick<GatewayRequestContext["cron"], "getJob" | "getDefaultAgentId"> = {
    getJob: () => current,
    getDefaultAgentId: () => "main",
  };
  const context = { cron, getRuntimeConfig: () => ({}) } as GatewayRequestContext;
  return {
    guard: prepareCronReportRemoval(
      { ...reported, ownerProfileId: undefined, createdActor: undefined, ...job },
      context,
      () => {},
      ownsReport,
    ),
    change: (patch: Partial<CronStoredJob> | undefined) => {
      current = patch && { ...reported, ...patch };
    },
  };
}

it.each<[string, Partial<CronStoredJob> | undefined, boolean]>([
  ["unchanged", {}, true],
  [
    "asked for by a channel sender without a profile",
    { createdActor: { type: "agent", id: "main" } },
    true,
  ],
  ["created by a person", { scheduledToolPolicy: { version: 1, mode: "trusted" } }, false],
  ["created by a person and edited in the chat", { createdActor: person("alice") }, false],
  ["without a recorded creator", { createdActor: undefined }, false],
  ["owned by somebody else", { ownerProfileId: "bob" }, false],
  ["offered to somebody else", { pendingOwnerProfileId: "bob" }, false],
  ["taken over", { useTransferredOwnerAccount: true }, false],
  ["already gone", undefined, false],
])("checks an automation %s when its report removes it", async (_name, patch, allowed) => {
  const { guard, change } = prepare();
  const assertCurrent = await guard;
  change(patch);
  if (allowed) {
    expect(assertCurrent).not.toThrow();
  } else {
    expect(assertCurrent).toThrow(
      "Only this automation’s owner or an administrator can change it.",
    );
  }
});

it("refuses the removal when the channel sender who asked has no access anymore", async () => {
  const channelRequester = {
    version: 1 as const,
    channel: "telegram",
    accountId: "default",
    senderId: "7",
  };
  const { guard } = prepare(undefined, {
    toolsAllowProvenance: {
      version: 1,
      source: "authenticated-requester",
      callerOrigin: { kind: "external", channel: "telegram" },
      channelRequester,
    },
  });
  await expect(guard).rejects.toThrow(
    "Only this automation’s owner or an administrator can change it.",
  );
});

it("refuses the removal once another message joined the report", async () => {
  let alone = true;
  const assertCurrent = await prepare(() => alone).guard;
  alone = false;
  expect(assertCurrent).toThrow("Only this automation’s owner or an administrator can change it.");
});
