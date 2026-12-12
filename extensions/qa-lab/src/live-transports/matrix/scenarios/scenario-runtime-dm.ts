import { setTimeout as sleep } from "node:timers/promises";
import { requestMatrixJson } from "../substrate/request.js";
import {
  MATRIX_QA_DRIVER_DM_ROOM_KEY,
  resolveMatrixQaScenarioRoomId,
} from "./scenario-contract.js";
import {
  assertThreadReplyArtifact,
  primeMatrixQaDriverScenarioClient,
  buildMatrixQaToken,
  buildMatrixReplyDetails,
  resolveMatrixQaActorSyncParams,
  runConfigurableTopLevelScenario,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runDmThreadReplyOverrideScenario(context: MatrixQaScenarioContext) {
  const roomId = resolveMatrixQaScenarioRoomId(context, MATRIX_QA_DRIVER_DM_ROOM_KEY);
  const result = await runConfigurableTopLevelScenario({
    ...resolveMatrixQaActorSyncParams(context, "driver"),
    replyPredicate: (event, params) =>
      event.relatesTo?.relType === "m.thread" && event.relatesTo?.eventId === params.driverEventId,
    roomId,
    sutUserId: context.sutUserId,
    timeoutMs: context.timeoutMs,
    tokenPrefix: "MATRIX_QA_DM_THREAD",
    withMention: false,
  });
  assertThreadReplyArtifact(result.reply, {
    expectedRootEventId: result.driverEventId,
    label: "DM thread override reply",
  });
  return {
    details: [
      `room key: ${MATRIX_QA_DRIVER_DM_ROOM_KEY}`,
      `room id: ${roomId}`,
      `driver event: ${result.driverEventId}`,
      ...buildMatrixReplyDetails("reply", result.reply),
    ].join("\n"),
  } satisfies MatrixQaScenarioExecution;
}

export async function runMatrixCronOrderScenario(context: MatrixQaScenarioContext) {
  const dm = resolveMatrixQaScenarioRoomId(context, MATRIX_QA_DRIVER_DM_ROOM_KEY);
  const alias = "#reports:" + context.driverUserId.split(":").slice(1).join(":");
  const directory = "/_matrix/client/v3/directory/room/" + encodeURIComponent(alias);
  await requestMatrixJson({
    method: "PUT",
    baseUrl: context.baseUrl,
    accessToken: context.driverAccessToken,
    endpoint: directory,
    body: { room_id: context.roomId },
  });
  await requestMatrixJson({
    method: "PUT",
    baseUrl: context.baseUrl,
    accessToken: context.sutAccessToken,
    endpoint:
      "/_matrix/client/v3/user/" + encodeURIComponent(context.sutUserId) + "/account_data/m.direct",
    body: { [context.driverUserId]: [dm] },
  });
  const details: string[] = [];
  for (const mode of ["alias", "direct", "unrelated"]) {
    const tag = buildMatrixQaToken("ORDER");
    const inbound = mode === "alias" ? context.roomId : dm;
    const destination = mode === "direct" ? dm : context.roomId;
    const { client } = await primeMatrixQaDriverScenarioClient(context);
    const job = (await context.gatewayCall("cron.add", {
      name: "qa-busy-chat-announce-" + tag,
      enabled: true,
      deleteAfterRun: false,
      schedule: { kind: "every", everyMs: 3600000, anchorMs: Date.now() + 600000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: {
        kind: "agentTurn",
        timeoutSeconds: mode === "unrelated" ? 2 : 4,
        message: "Busy chat announce QA report " + tag,
      },
      delivery: {
        mode: "announce",
        channel: "matrix",
        accountId: context.sutAccountId,
        to: mode === "direct" ? context.driverUserId : alias,
      },
    })) as { id: string };
    const rule = context.installFaultRule({
      id: "lookup-" + mode,
      match: (r) => r.method === "GET" && r.path.includes("/directory/room/"),
      mutateResponse: async ({ response }) => {
        if (mode === "unrelated") {
          await sleep(1200);
        }
        return response;
      },
    });
    try {
      const start = Date.now();
      await client.sendTextMessage({
        roomId: inbound,
        body:
          (inbound === dm ? "" : context.sutUserId + " ") + "Busy chat announce QA question " + tag,
        ...(inbound === dm ? {} : { mentionUserIds: [context.sutUserId] }),
      });
      await sleep(3000);
      await context.gatewayCall("cron.run", { id: job.id, mode: "force" });
      await sleep(16000);
      const times: Record<"answer" | "report", number[]> = { answer: [], report: [] };
      for (const [kind, roomId] of [
        ["answer", inbound],
        ["report", destination],
      ] as const) {
        const marker = "QA-BUSY-CHAT-" + kind.toUpperCase() + "-" + tag;
        const data = await requestMatrixJson<{
          chunk: { sender: string; origin_server_ts: number; content: { body?: string } }[];
        }>({
          method: "GET",
          baseUrl: context.baseUrl,
          accessToken: context.driverAccessToken,
          endpoint: "/_matrix/client/v3/rooms/" + encodeURIComponent(roomId) + "/messages",
          query: { dir: "b", limit: 50 },
        });
        times[kind] = data.body.chunk
          .filter((e) => e.sender === context.sutUserId && e.content.body?.includes(marker))
          .map((e) => e.origin_server_ts - start);
      }
      const hits = rule.hits().length;
      const trace =
        mode +
        " answer_ms=" +
        times.answer.join(",") +
        " report_ms=" +
        times.report.join(",") +
        " lookups=" +
        hits;
      if (
        !times.answer.length ||
        times.report.length !== 1 ||
        times.report[0] === undefined ||
        (mode === "unrelated"
          ? hits !== 1 || times.report[0] >= Math.min(...times.answer)
          : times.report[0] <= Math.max(...times.answer))
      ) {
        throw new Error(trace);
      }
      details.push(trace);
    } finally {
      rule.remove();
      await context.gatewayCall("cron.remove", { id: job.id });
    }
  }
  return { details: details.join(" | ") };
}
