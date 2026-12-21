// oxfmt-ignore
import { createFixture } from "./service.pr-automation.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { prepareGatewayOperatorRunAuthority } from "../gateway/operator-run-authority.js";
import { dispatchGatewayRequestInProcess } from "../gateway/server-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../gateway/server-plugin-runtime-client.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";

it.each(["enable", "save"])("owner CLI %s retains authority after reload", async (action) => {
  await using fixture = await createFixture("autoFix", true, true, true);
  const client = fixture.rpc("cron.update", {}).client;
  client.connect.client.id = "cli";
  client.connect.client.mode = "cli";
  client.connect.scopes = ["operator.write"];
  delete client.internal?.authenticatedControlUi;
  expect(fixture.execution.getJob(fixture.selected.id)?.operatorSource).toBeUndefined();
  expect(
    await fixture.requestFromUi("cron.update", {
      id: fixture.selected.id,
      patch: action === "enable" ? { enabled: true } : { description: "Reviewed from CLI" },
    }),
  ).toMatchObject({ ok: true });
  const persisted = (await fixture.creator.read()).find((job) => job.id === fixture.selected.id);
  expect(persisted?.operatorSource?.source).toMatchObject({
    kind: "gateway",
    snapshot: { sourceIngress: "internal", scopes: ["operator.write"] },
  });
});

it.each(["read", "cron", "unauthenticated", "other-owner", "other-admin"])(
  "does not capture execution authority from %s CLI requests",
  async (denial) => {
    await using fixture = await createFixture("autoFix", true, true, true);
    const client = fixture.rpc("cron.update", {}).client;
    client.connect.client.id = "cli";
    client.connect.client.mode = "cli";
    client.connect.scopes = [
      denial === "read"
        ? "operator.read"
        : denial === "cron"
          ? "operator.cron"
          : denial === "other-admin"
            ? "operator.admin"
            : "operator.write",
    ];
    delete client.internal?.authenticatedControlUi;
    if (denial === "unauthenticated") {
      delete client.internal?.authenticatedOperator;
      delete client.internal?.operatorRoleActor;
    }
    if (denial.startsWith("other-")) {
      const other = ensureProfileForEmail("different-owner@example.test").id;
      await setCanonicalUserProfileRole(other, "admin");
      await prepareUserProfileCatalog();
      client.authenticatedUserProfile = {
        ...expectDefined(client.authenticatedUserProfile, "signed-in profile"),
        profileId: other,
      };
      client.internal = {
        ...client.internal,
        operatorRoleActor: { kind: "operator", profileId: other },
      };
      const source = expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client,
          context: fixture.creator.context,
          sourceAuthority: null,
        }),
        "authenticated non-owner",
      );
      expect(source.authority.profileId).toBe(other);
      source.release();
    }
    const response = await fixture.requestFromUi("cron.update", {
      id: fixture.selected.id,
      patch: { enabled: true },
    });
    expect(response).toMatchObject({ ok: false });
    expect(
      (await fixture.creator.read()).find((job) => job.id === fixture.selected.id),
    ).toMatchObject({
      enabled: false,
      ownerProfileId: fixture.selected.ownerProfileId,
    });
    expect(fixture.execution.getJob(fixture.selected.id)?.operatorSource).toBeUndefined();
  },
);

it.each([false, true])(
  "tool creation retains only admitted authority (admitted=%s)",
  async (admitted) => {
    await using fixture = await createFixture("autoFix", true, false, true);
    const client = fixture.rpc("cron.add", {}).client;
    const source = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client,
        context: fixture.creator.context,
        sourceAuthority: null,
      }),
      "authenticated source",
    );
    try {
      const job = await dispatchGatewayRequestInProcess<{ id: string }>(
        "cron.add",
        {
          name: "Maintain published work",
          agentId: "main",
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          payload: {
            kind: "agentTurn",
            message: "Maintain the PR",
            toolsAllow: ["github_publish"],
          },
          delivery: { mode: "none" },
        },
        {
          context: fixture.creator.context,
          client: createSyntheticPluginRuntimeClient({
            scopes: ["operator.admin"],
            authenticatedUserProfile: client.authenticatedUserProfile,
            operatorRoleActor: {
              kind: "operator",
              profileId: expectDefined(fixture.profile, "owner").id,
            },
            agentToolCaller: { agentId: "main", sessionKey: fixture.sessionRef.sessionKey },
            ...(admitted ? { operatorRunAuthority: source.authority } : {}),
          }),
        },
      );
      const stored = expectDefined(
        await fixture.creator.context.cron.readJob(job.id),
        "tool-created job",
      );
      expect(stored.ownerProfileId).toBe(fixture.profile?.id);
      if (admitted) {
        expect(stored.operatorSource?.source).toMatchObject({
          kind: "gateway",
          snapshot: { profileId: fixture.profile?.id },
        });
      } else {
        expect(stored.operatorSource).toBeUndefined();
      }
    } finally {
      source.release();
    }
  },
);
