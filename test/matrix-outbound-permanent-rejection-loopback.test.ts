import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import path from "node:path";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import {
  createEmptyPluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { matrixPlugin } from "../extensions/matrix/api.js";
import { registerMatrixFullRuntime } from "../extensions/matrix/index.js";
import {
  createMatrixRecoveryTestFixture,
  setMatrixRuntime,
} from "../extensions/matrix/test-api.js";
import {
  getDeliveryQueueEntryStatus,
  loadDeliveryQueueEntry,
} from "../src/infra/delivery-queue-sqlite.test-support.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../src/infra/outbound/delivery-queue-media-staging.js";
import * as deliveryQueueStorage from "../src/infra/outbound/delivery-queue-storage.js";
import { setQueuedEntryState } from "../src/infra/outbound/delivery-queue.test-helpers.js";
import { getPluginInstance } from "../src/plugins/plugin-instance-scope.js";
import { createPluginRegistry } from "../src/plugins/registry.js";
import { createPluginRuntime } from "../src/plugins/runtime/index.js";
import { createPluginRecord } from "../src/plugins/status.test-fixtures.js";
import { listenLoopback, readBody, replyJson } from "./telegram-http.test-support.js";

const closeDatabases = () => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
};

it.each([
  "wire",
  "live-wire",
  "live-finalization-failure",
  "wire-ambiguous",
  "saved-wire-ambiguous",
  "saved-client-replaced",
  "saved-response-lost",
  "saved-response-uncommitted",
  "media",
  "saved",
  "saved-sdk-preparation",
  "transient",
] as const)(
  "recovers production Matrix plugin %s with queue ordering and database reopen",
  async (mode) => {
    const liveWire = mode === "live-wire" || mode === "live-finalization-failure";
    const freshWire = mode === "wire" || liveWire;
    const responseLoss = mode === "saved-response-lost" || mode === "saved-response-uncommitted";
    const savedWire =
      mode === "saved-wire-ambiguous" || mode === "saved-client-replaced" || responseLoss;
    const acceptedEvents = new Map<string, string>();
    let lookupRefused = responseLoss;
    const ambiguousWire = mode === "wire-ambiguous" || savedWire;
    const room = "!room:example.org";
    const user = "@bot:example.org";
    const token = "synthetic-production-loopback";
    let checks = 0;
    let sends = 0;
    let uploads = 0;
    const wirePaths: string[] = [];
    const wireStatuses: number[] = [];
    let fault = true;
    const held = new Set<ServerResponse>();
    const server = createServer((request, response) =>
      readBody(request, () => {
        const url = new URL(request.url ?? "/", "http://localhost");
        const route = decodeURIComponent(url.pathname);
        if (route.endsWith("/sync")) {
          if (url.searchParams.has("since")) {
            held.add(response);
            response.on("close", () => held.delete(response));
            return;
          }
          replyJson(response, {
            next_batch: "fixture-batch",
            rooms: {
              join: {
                [room]: {
                  timeline: { events: [], limited: false, prev_batch: "fixture" },
                  state: {
                    events: [
                      {
                        type: "m.room.create",
                        state_key: "",
                        sender: user,
                        content: { room_version: "11" },
                      },
                      {
                        type: "m.room.member",
                        state_key: user,
                        sender: user,
                        content: { membership: "join" },
                      },
                    ],
                  },
                },
              },
            },
          });
        } else if (route.endsWith("/whoami")) {
          replyJson(response, { user_id: user, device_id: "FIXTURE" });
        } else if (route.endsWith("/versions")) {
          replyJson(response, { versions: ["v1.11"] });
        } else if (route.endsWith("/filter")) {
          replyJson(response, { filter_id: "fixture" });
        } else if (route.includes("/send/")) {
          sends += 1;
          response.once("finish", () => wireStatuses.push(response.statusCode));
          wirePaths.push(route);
          if (responseLoss && sends === 1) {
            if (mode === "saved-response-lost") {
              acceptedEvents.set(route, "$original-event");
            }
            wireStatuses.push(0);
            response.destroy();
          } else if (fault && (freshWire || ambiguousWire)) {
            if (ambiguousWire && sends === 1) {
              response.setHeader("retry-after", "0");
              replyJson(
                response,
                { errcode: "M_UNKNOWN", error: "Transient wire failure", retry_after_ms: 0 },
                503,
              );
            } else {
              fault = false;
              replyJson(
                response,
                { errcode: "M_FORBIDDEN", error: "Provider membership refusal" },
                403,
              );
            }
          } else {
            const eventId = acceptedEvents.get(route) ?? `$message-${sends}`;
            acceptedEvents.set(route, eventId);
            replyJson(response, { event_id: eventId });
          }
        } else if (route.endsWith("/upload")) {
          uploads += 1;
          replyJson(response, { content_uri: "mxc://example.org/fixture" });
        } else if (route.includes("/state/m.room.encryption")) {
          checks += 1;
          if (responseLoss && lookupRefused && sends >= 1) {
            replyJson(response, { errcode: "M_FORBIDDEN", error: "Room access suspended" }, 403);
          } else if (
            fault &&
            !freshWire &&
            !ambiguousWire &&
            ((mode !== "media" && mode !== "saved-sdk-preparation") || checks >= 2)
          ) {
            const status = mode === "transient" ? 503 : 403;
            if (mode !== "transient") {
              fault = false;
            }
            response.setHeader("retry-after", "0");
            replyJson(
              response,
              { errcode: "M_FORBIDDEN", error: "Provider membership refusal", retry_after_ms: 0 },
              status,
            );
          } else {
            replyJson(response, { errcode: "M_NOT_FOUND", error: "No encryption state" }, 404);
          }
        } else if (route.includes("account_data")) {
          replyJson(response, { errcode: "M_NOT_FOUND", error: "No account data" }, 404);
        } else if (route.endsWith("/capabilities")) {
          replyJson(response, { capabilities: {} });
        } else {
          replyJson(response, {});
        }
      }),
    );
    const transport = await listenLoopback(server);
    try {
      await withStateDirEnv("matrix-production-recovery-", async ({ stateDir }) => {
        const cfg = {
          channels: {
            matrix: {
              enabled: true,
              homeserver: transport.url,
              userId: user,
              accessToken: token,
              deviceId: "FIXTURE",
              encryption: false,
              network: { dangerouslyAllowPrivateNetwork: true },
              groupPolicy: "allowlist" as const,
              groups: { [room]: { enabled: true } },
            },
          },
        };
        const owner = createPluginRegistry({
          logger: { info() {}, warn() {}, error() {}, debug() {} },
          runtime: createPluginRuntime(),
          activateGlobalSideEffects: false,
        });
        const record = createPluginRecord({ id: "matrix", origin: "bundled" });
        owner.registry.plugins.push(record);
        const api = owner.createApi(record, { config: cfg, registrationMode: "full" });
        const instance = getPluginInstance(record);
        if (!instance) {
          throw new Error("Matrix fixture plugin instance missing");
        }
        instance.run(() => {
          setMatrixRuntime(api.runtime);
          registerMatrixFullRuntime(api);
          api.registerChannel({ plugin: { ...matrixPlugin, status: undefined } });
        });
        setActivePluginRegistry(owner.registry);
        const first = "matrix-production-first";
        const later = "matrix-production-later";
        const media = path.join(stateDir, "fixture.txt");
        await fs.writeFile(media, "fixture");
        const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const drain = () =>
          drainPendingDeliveries({
            cfg,
            stateDir,
            drainKey: "matrix:default",
            logLabel: "production Matrix recovery",
            log,
            selectEntry: (entry) => ({ match: entry.channel === "matrix", bypassBackoff: true }),
          });
        let recoveryFixture:
          | Awaited<ReturnType<typeof createMatrixRecoveryTestFixture>>
          | undefined;
        try {
          recoveryFixture = await instance.run(() =>
            createMatrixRecoveryTestFixture({ cfg, roomId: room }),
          );
          using finalization = vi.spyOn(deliveryQueueStorage, "finalizeDeliveryFailureSettlement");
          if (mode === "live-finalization-failure") {
            finalization.mockRejectedValueOnce(new Error("Injected live finalization failure"));
          }
          for (const id of [first, later]) {
            const staged = await sendDurableMessageBatch({
              cfg,
              channel: "matrix",
              to: room,
              accountId: "default",
              durability: "required",
              deliveryIntentId: id,
              completionRetention: {
                idPrefix: "matrix-production-",
                maxAgeMs: 600000,
                maxEntries: 10,
              },
              maxRetries: 10,
              mediaAccess: { localRoots: [stateDir] },
              payloads: [
                {
                  text: "fixture",
                  ...(id === first && mode === "media" ? { mediaUrl: media } : {}),
                },
              ],
              deps: liveWire
                ? undefined
                : {
                    matrix: async () => {
                      throw new PlatformMessageNotDispatchedError("staged before transport", {
                        cause: undefined,
                      });
                    },
                  },
            });
            expect(staged.status).toBe(liveWire && id === later ? "sent" : "failed");
            expect(
              getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, id, stateDir),
              JSON.stringify(staged),
            ).toBe(liveWire ? (id === first ? "failed" : "completed") : "pending");
          }
          let liveFinalizationFailureRetainedPlan: boolean | undefined;
          if (mode === "live-finalization-failure") {
            const fixture = recoveryFixture;
            liveFinalizationFailureRetainedPlan = await instance.run(() =>
              fixture.planExists(first),
            );
            expect(liveFinalizationFailureRetainedPlan).toBe(true);
            expect(
              loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir, "unfinished"),
            ).toMatchObject({
              recoveryState: "settlement_pending",
              settlement: { outcome: "failed" },
            });
          }
          let savedPlan: { transactionId: string; planExists(): Promise<boolean> } | undefined;
          if (
            mode === "saved" ||
            savedWire ||
            mode === "saved-sdk-preparation" ||
            mode === "transient"
          ) {
            const fixture = recoveryFixture;
            savedPlan = await instance.run(() => fixture.seedSavedDelivery(first));
            setQueuedEntryState(stateDir, first, {
              retryCount: 0,
              recoveryState: "unknown_after_send",
              platformSendStartedAt: Date.now() - 60000,
              availableAt: Date.now() - 1,
            });
          }
          const stageSettlement = deliveryQueueStorage.stageDeliveryFailureSettlement;
          let firstSettlement: unknown;
          using settlementFailure = vi.spyOn(
            deliveryQueueStorage,
            "stageDeliveryFailureSettlement",
          );
          settlementFailure.mockImplementation(async (...args) => {
            const result = await stageSettlement(...args);
            if (args[0].id === first) {
              firstSettlement = loadDeliveryQueueEntry(
                OUTBOUND_DELIVERY_QUEUE_NAME,
                first,
                stateDir,
                "unfinished",
              );
            }
            return result;
          });
          await drain();
          const fixture = recoveryFixture;
          const freshPlanRetained = freshWire
            ? await instance.run(() => fixture.planExists(first))
            : undefined;
          if (freshWire) {
            expect(freshPlanRetained).toBe(false);
          }
          const retainedPlan = savedPlan;
          const planRetainedBeforeRetry = retainedPlan
            ? await instance.run(() => retainedPlan.planExists())
            : undefined;
          if (retainedPlan) {
            expect(planRetainedBeforeRetry).toBe(true);
          }
          expect(checks, JSON.stringify(log.warn.mock.calls)).toBeGreaterThan(0);
          expect(
            getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir),
            JSON.stringify(log.warn.mock.calls),
          ).toBe(
            mode === "transient" ||
              mode === "saved" ||
              ambiguousWire ||
              mode === "saved-sdk-preparation"
              ? "pending"
              : "failed",
          );
          if (mode === "saved" || mode === "saved-sdk-preparation") {
            expect(JSON.stringify(log.warn.mock.calls)).toContain(
              "Check the bot's room membership and send permissions",
            );
          }
          if (mode === "wire" || mode === "media") {
            expect(firstSettlement).toMatchObject({
              settlement: {
                error: expect.stringContaining(
                  "Check the bot's room membership and send permissions",
                ),
              },
            });
          }
          if (savedWire && retainedPlan) {
            expect(planRetainedBeforeRetry).toBe(true);
            expect(wirePaths[0]).toContain(retainedPlan.transactionId);
            expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, later, stateDir)).toBe(
              "pending",
            );
          }
          expect(uploads).toBe(0);
          expect(sends).toBe(
            mode === "transient" || mode === "saved" || mode === "saved-sdk-preparation"
              ? 0
              : responseLoss
                ? 1
                : savedWire
                  ? 2
                  : ambiguousWire
                    ? 3
                    : freshWire
                      ? 2
                      : 1,
          );
          const afterInitial = {
            first: getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir),
            later: getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, later, stateDir),
            sends,
          };
          closeDatabases();
          using clock =
            ambiguousWire || mode === "saved-sdk-preparation" ? vi.spyOn(Date, "now") : undefined;
          clock?.mockReturnValue(Date.now() + 60_000);
          let replacementClientRecovery: unknown;
          fault = mode === "saved-client-replaced";
          if (mode === "saved-client-replaced") {
            await instance.run(() => fixture.stop());
          }
          await drain();
          if (responseLoss && retainedPlan) {
            expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir)).toBe(
              "pending",
            );
            expect(await instance.run(() => retainedPlan.planExists())).toBe(true);
            expect(sends).toBe(1);
            expect(acceptedEvents.size).toBe(mode === "saved-response-lost" ? 1 : 0);
            lookupRefused = false;
            clock?.mockReturnValue(Date.now() + 60_000);
            await drain();
            expect(acceptedEvents.size).toBe(2);
            if (mode === "saved-response-lost") {
              expect(acceptedEvents.get(wirePaths[0]!)).toBe("$original-event");
            }
          }
          if (mode === "saved-client-replaced" && retainedPlan) {
            expect(wireStatuses).toEqual([503, 403, 403]);
            expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir)).toBe(
              "pending",
            );
            expect(await instance.run(() => retainedPlan.planExists())).toBe(true);
            expect(wirePaths[2]).toBe(wirePaths[0]);
            replacementClientRecovery = {
              wireStatuses: [...wireStatuses],
              first: getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir),
              later: getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, later, stateDir),
              planRetained: await instance.run(() => retainedPlan.planExists()),
              sameTransaction: wirePaths[2] === wirePaths[0],
            };
            clock?.mockReturnValue(Date.now() + 60_000);
            await drain();
          }
          expect(
            getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir),
            JSON.stringify({ warnings: log.warn.mock.calls, info: log.info.mock.calls }),
          ).toBe(
            mode === "transient" ||
              mode === "saved" ||
              ambiguousWire ||
              mode === "saved-sdk-preparation"
              ? "completed"
              : "failed",
          );
          expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, later, stateDir)).toBe(
            "completed",
          );
          expect(sends).toBe(
            responseLoss
              ? 3
              : ambiguousWire
                ? mode === "saved-client-replaced"
                  ? 5
                  : 4
                : mode === "transient" ||
                    mode === "saved" ||
                    freshWire ||
                    mode === "saved-sdk-preparation"
                  ? 2
                  : 1,
          );
          const recoveredWirePath =
            wirePaths[mode === "saved-client-replaced" ? 3 : responseLoss ? 1 : savedWire ? 2 : 3];
          if (ambiguousWire) {
            expect([
              wirePaths[0],
              responseLoss ? recoveredWirePath : wirePaths[1],
              recoveredWirePath,
            ]).toEqual([wirePaths[0], wirePaths[0], wirePaths[0]]);
            expect(
              wirePaths[
                mode === "saved-client-replaced" ? 4 : responseLoss ? 2 : savedWire ? 3 : 2
              ],
            ).not.toBe(wirePaths[0]);
          }
          if (freshWire) {
            expect(await instance.run(() => fixture.planExists(first))).toBe(false);
          }
          expect(wireStatuses).toHaveLength(sends);
          console.info(
            "matrix-recovery-proof " +
              JSON.stringify({
                scenario: mode,
                replacementClientRecovery,
                wireStatuses,
                roomChecks: checks,
                uploads,
                afterInitial,
                planRetainedBeforeRetry,
                freshPlanRetained,
                liveFinalizationFailureRetainedPlan,
                afterReopen: {
                  first: getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir),
                  later: getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, later, stateDir),
                  sends,
                },
                originalTransactionReused: ambiguousWire
                  ? wirePaths[0] === wirePaths[1] && wirePaths[0] === recoveredWirePath
                  : null,
                recoveryClockAdvancedMs:
                  mode === "saved-client-replaced"
                    ? 120000
                    : responseLoss
                      ? 120000
                      : ambiguousWire || mode === "saved-sdk-preparation"
                        ? 60000
                        : 0,
              }),
          );
        } finally {
          const fixture = recoveryFixture;
          if (fixture) {
            await instance.run(() => fixture.stop());
          }
          await instance.dispose();
          for (const response of held) {
            response.destroy();
          }
          closeDatabases();
          resetPluginRuntimeStateForTest();
          setActivePluginRegistry(createEmptyPluginRegistry());
        }
      });
    } finally {
      for (const response of held) {
        response.destroy();
      }
      await transport.close();
    }
  },
);
