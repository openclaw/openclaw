import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import * as roots from "../infra/openclaw-root.js";
import * as admission from "../infra/sqlite-database-admission.js";
import * as installs from "../infra/update-check.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getOpenClawStateWorkerOwner } from "../state/openclaw-state-worker-owner.js";
import * as updater from "../update/run.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
  testState,
} from "./test-helpers.js";

vi.mock("../infra/ocm-update-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/ocm-update-client.js")>()),
  resolveOcmUpdateManager: async () => null,
}));

installGatewayTestHooks({ scope: "suite" });
const temp = useAutoCleanupTempDirTracker(afterEach);

it("serves the sidebar while update.run waits for install-receipt admission", async ({
  signal,
}) => {
  const key = "agent:main:recent";
  testState.agentsConfig = { ownership: "explicit", entries: { main: {} } };
  testState.agentConfig = { systemAgent: { agentId: "main" } };
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: key },
    { sessionId: key, updatedAt: 1, label: "Recent" },
  );
  const token = "update-readiness-token";
  const gateway = await createGatewaySuiteHarness({
    serverOptions: { bind: "loopback", auth: { mode: "token", token } },
  });
  try {
    await gateway.server.startupSettled;
    const sidebar = await gateway.openWs();
    await connectOk(sidebar, {
      token,
      scopes: ["operator.admin"],
      caps: ["personal-session-pins"],
    });
    const cli = await gateway.openWs();
    await connectOk(cli, { token, scopes: ["operator.admin"] });

    const fixture = temp.make("update-readiness-install-");
    using root = vi.spyOn(roots, "resolveOpenClawPackageRoot").mockResolvedValue(fixture);
    using discovery = vi.spyOn(installs, "checkUpdateStatus").mockResolvedValue({
      root: fixture,
      installKind: "git",
      packageManager: "pnpm",
    });
    using prepare = vi
      .spyOn(updater, "prepareUpdate")
      .mockRejectedValue(new Error("Synthetic update"));
    await getOpenClawStateWorkerOwner().close();
    const databasePath = resolveOpenClawStateSqlitePath();
    const entered = createDeferred();
    const release = createDeferred();
    const prepareDescriptor = admission.prepareSqliteDatabaseAdmissionAsync;
    using descriptor = vi
      .spyOn(admission, "prepareSqliteDatabaseAdmissionAsync")
      .mockImplementation(async (params) => {
        if (params.location === databasePath) {
          entered.resolve();
          await release.promise;
        }
        return prepareDescriptor(params);
      });
    const update = rpcReq(cli, "update.run", {}, signal).then((reply) => {
      expect(reply).toMatchObject({ ok: true, payload: { ok: true, runId: expect.any(String) } });
    });
    void update.catch(() => {});
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          entered.promise,
          update,
          "Update returned before descriptor discovery",
        ),
        signal,
      );
      const query = {
        source: "sidebar",
        rowMode: "sidebar",
        limit: 200,
        includeGlobal: true,
        includeUnknown: true,
        configuredAgentsOnly: true,
        agentId: "main",
        pinned: false,
      };
      const replies = await withTestTimeout(
        Promise.all(
          Array.from({ length: 3 }, () => rpcReq(sidebar, "sessions.list", query, signal)),
        ),
        2_000,
        "Sidebar waited for update descriptor discovery",
      );
      for (const reply of replies) {
        expect(reply).toMatchObject({ ok: true, payload: { sessions: [{ key }] } });
      }
    } finally {
      release.resolve();
      await update;
    }
  } finally {
    await gateway.close();
  }
});
