// oxfmt-ignore
import { createFixture } from "./service.pr-automation.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { loadCronJobsStore, saveCronJobsStore } from "./store.js";

it.each([false, true])(
  "owner CLI transfers without capturing the recipient’s authority (enabled=%s)",
  async (enabled) => {
    await using fixture = await createFixture("autoFix", true, !enabled, true);
    const client = fixture.rpc("cron.update", {}).client;
    client.connect.client.id = "cli";
    client.connect.client.mode = "cli";
    client.connect.scopes = ["operator.write"];
    delete client.internal?.authenticatedControlUi;
    const recipient = ensureProfileForEmail("transfer-recipient@example.test").id;
    using _catalog = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    if (enabled) {
      expect(
        await fixture.requestFromUi("cron.update", {
          id: fixture.selected.id,
          patch: { enabled: true },
        }),
      ).toMatchObject({ ok: true });
    }
    const previous = fixture.execution.getJob(fixture.selected.id)?.operatorSource;
    expect(
      await fixture.requestFromUi("cron.update", {
        id: fixture.selected.id,
        patch: { ownerProfileId: recipient },
      }),
    ).toMatchObject({ ok: true });
    const saved = expectDefined(
      await fixture.execution.readJob(fixture.selected.id),
      "transferred job",
    );
    expect(saved).toMatchObject(
      enabled
        ? {
            enabled: true,
            ownerProfileId: fixture.profile?.id,
            pendingOwnerProfileId: recipient,
          }
        : {
            enabled: false,
            ownerProfileId: recipient,
            ownerTransferPending: true,
          },
    );
    expect(saved.operatorSource).toEqual(previous);
  },
);

it.each(["cli", "control-ui"])(
  "%s can edit a pending script description without authorizing it",
  async (transport) => {
    await using fixture = await createFixture("autoFix", true, true, true);
    const owner = expectDefined(fixture.profile, "script owner").id;
    expect(
      await fixture.requestFromUi("cron.add", {
        name: "Pending copy",
        agentId: "main",
        enabled: false,
        activationPending: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "script", script: "return {};", toolsAllow: [] },
        delivery: { mode: "none" },
      }),
    ).toMatchObject({ ok: true });
    const store = await loadCronJobsStore(fixture.creator.context.cronStorePath);
    const pending = expectDefined(
      store.jobs.find((job) => job.name === "Pending copy"),
      "saved copy",
    );
    delete pending.operatorSource;
    await saveCronJobsStore(fixture.creator.context.cronStorePath, store);
    await fixture.reload();
    expect(pending.requiresOperatorSource).toBe(true);
    expect(pending.operatorSource).toBeUndefined();
    const client = fixture.rpc("cron.update", {}).client;
    client.connect.scopes = ["operator.write"];
    if (transport === "cli") {
      client.connect.client.id = "cli";
      client.connect.client.mode = "cli";
      delete client.internal?.authenticatedControlUi;
    }
    expect(
      await fixture.requestFromUi("cron.update", {
        id: pending.id,
        patch: { description: "Review before authorizing" },
      }),
    ).toMatchObject({ ok: true });
    const saved = expectDefined(await fixture.execution.readJob(pending.id), "pending copy");
    expect(saved).toMatchObject({
      enabled: false,
      requiresOperatorSource: true,
      description: "Review before authorizing",
      ownerProfileId: owner,
      payload: pending.payload,
    });
    expect(saved.operatorSource).toBeUndefined();
  },
);
