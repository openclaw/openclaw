import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { listSessionEntriesAsync } from "openclaw/plugin-sdk/session-store-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { runMatrixQaOpenClawCli } from "./scenario-runtime-cli.js";
import { readMatrixQaGatewayMatrixAccount } from "./scenario-runtime-config.js";
import { parseMatrixQaCliJson } from "./scenario-runtime-e2ee-cli-shared.js";
import {
  runAssertedDriverTopLevelScenario,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";

async function readMatrixRoomAccount(env: NodeJS.ProcessEnv, roomId: string, key?: string) {
  const entries = await listSessionEntriesAsync({ agentId: "qa", env, readConsistency: "latest" });
  const matches = entries.filter(({ sessionKey, entry }) => {
    if (key) {
      return sessionKey === key;
    }
    const delivery = entry.delivery;
    return (
      delivery?.kind === "external" &&
      delivery.context.channel === "matrix" &&
      (delivery.origin.nativeChannelId === roomId ||
        delivery.context.to === `room:${roomId}` ||
        sessionKey.endsWith(`:${roomId.toLowerCase()}`))
    );
  });
  if (matches.length !== 1 || !matches[0]) {
    throw new Error(
      `Expected one canonical Matrix room session, found ${matches.length} among ${entries.length} entries`,
    );
  }
  const { sessionKey, entry } = matches[0];
  return {
    key: sessionKey,
    account: entry.delivery?.kind === "external" ? entry.delivery.context.accountId : undefined,
  };
}

export async function runMatrixQaCliRoomLifecycleProof(context: MatrixQaScenarioContext) {
  const env = context.gatewayRuntimeEnv;
  const gatewayConfigPath = env?.OPENCLAW_CONFIG_PATH;
  const sutAccountId = context.sutAccountId;
  if (!gatewayConfigPath || !env.OPENCLAW_STATE_DIR || !sutAccountId) {
    throw new Error("Matrix QA did not supply an isolated Gateway config and state");
  }

  const cliAccountId = "qa-cli-secondary";
  const primary = await readMatrixQaGatewayMatrixAccount({
    accountId: sutAccountId,
    configPath: gatewayConfigPath,
  });
  const state = await context.gatewayCall("config.get");
  if (!isRecord(state) || typeof state.hash !== "string" || !state.hash) {
    throw new Error("Missing isolated Gateway config hash");
  }
  await context.gatewayCall("config.patch", {
    baseHash: state.hash,
    raw: JSON.stringify({
      channels: {
        matrix: {
          accounts: {
            [cliAccountId]: {
              accessToken: context.observerAccessToken,
              deviceId: context.observerDeviceId,
              enabled: true,
              encryption: false,
              groupPolicy: "disabled",
              homeserver: context.baseUrl,
              network: primary.network,
              startupVerification: "off",
              userId: context.observerUserId,
            },
          },
        },
      },
    }),
  });
  const phaseTimeoutMs = Math.min(
    context.timeoutMs,
    resolveTimeoutMs("plugin.qa-lab.matrix.cli.room-lifecycle-phase", 45_000, context),
  );
  await context.waitGatewayAccountReady(cliAccountId, { timeoutMs: phaseTimeoutMs });

  const beforeContext = { ...context, timeoutMs: phaseTimeoutMs };
  await runAssertedDriverTopLevelScenario({
    context: beforeContext,
    label: "warm primary account room",
    tokenPrefix: "MATRIX_QA_ROOM_WARM",
  });
  const before = await readMatrixRoomAccount(env, context.roomId);
  if (before.account !== sutAccountId) {
    throw new Error("Warm Matrix room did not persist the primary account");
  }
  process.stdout.write("MATRIX_LIFECYCLE_PROOF warm primary room verified\n");

  const send = async (message: string, channelArgs: string[]) => {
    const cli = await runMatrixQaOpenClawCli({
      env,
      args: [
        "message",
        "send",
        ...channelArgs,
        "--account",
        cliAccountId,
        "--target",
        `room:${context.roomId}`,
        "--message",
        message,
        "--json",
      ],
      timeoutMs: phaseTimeoutMs,
    });
    const result = parseMatrixQaCliJson(cli);
    if (
      !isRecord(result) ||
      typeof result.messageId !== "string" ||
      !result.messageId ||
      !isRecord(result.payload) ||
      result.payload.via !== "direct"
    ) {
      throw new Error("Matrix CLI did not return its direct transport receipt");
    }
  };
  await send("MATRIX_QA_CLI_ROUTE_WRITE", ["--channel", "matrix"]);
  const after = await readMatrixRoomAccount(env, context.roomId, before.key);
  process.stdout.write(
    `MATRIX_LIFECYCLE_PROOF CLI accepted. Same room key: ${after.key === before.key}. Secondary account persisted: ${after.account === cliAccountId}\n`,
  );

  const replyTimeoutMs = Math.min(
    context.timeoutMs,
    resolveTimeoutMs("plugin.qa-lab.matrix.cli.room-lifecycle-reply", 25_000, context),
  );
  let delivered = 0;
  for (const attempt of [1, 2]) {
    try {
      await runAssertedDriverTopLevelScenario({
        context: { ...context, timeoutMs: replyTimeoutMs },
        label: `room reply after CLI route write, attempt ${attempt}`,
        tokenPrefix: `MATRIX_QA_ROOM_AFTER_${attempt}`,
      });
      delivered += 1;
    } catch (error) {
      process.stdout.write(
        `MATRIX_LIFECYCLE_PROOF inbound attempt ${attempt}: ${error instanceof Error ? error.name : "unknown error"}\n`,
      );
    }
    const persisted = await readMatrixRoomAccount(env, context.roomId, before.key);
    process.stdout.write(
      `MATRIX_LIFECYCLE_PROOF inbound attempt ${attempt}: primary account restored = ${persisted.account === sutAccountId}\n`,
    );
  }
  process.stdout.write(`MATRIX_LIFECYCLE_PROOF replies after CLI route write: ${delivered}/2\n`);
  const logs = await context.gatewayCall("logs.tail", { limit: 3000 });
  if (!isRecord(logs) || !Array.isArray(logs.lines) || !logs.lines.length) {
    throw new Error("Missing Matrix QA Gateway logs");
  }
  const conflicts = logs.lines.filter(
    (line: unknown) =>
      typeof line === "string" &&
      line.includes("SQLite session entry ") &&
      line.includes(" lifecycle upsert for "),
  ).length;
  process.stdout.write(`MATRIX_LIFECYCLE_PROOF SQLite lifecycle upsert conflicts = ${conflicts}\n`);
  if (after.account !== cliAccountId) {
    throw new Error("The CLI send did not update the primary room session routing account");
  }
  if (delivered !== 2 || conflicts !== 0) {
    throw new Error("Matrix room did not deliver both replies without a lifecycle conflict");
  }
  await context.restartGatewayAfterStateMutation(async () => {
    await send("MATRIX_QA_OFFLINE_CLI_SEND", []);
  });
  return {
    details: "Two room replies delivered after a CLI send. Offline CLI delivery also succeeded.",
  };
}
