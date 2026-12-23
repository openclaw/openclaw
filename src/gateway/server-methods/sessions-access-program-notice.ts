import { randomUUID } from "node:crypto";
import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import { persistAccessProgramFallbackNotice } from "../../agents/access-program-notice.js";
import { resolveConfiguredCyberAccessProgram } from "../../agents/model-extra-params.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../config/sessions/transcript-lease.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { resolveCompatibleCyberAccessProgram } from "../../shared/model-access-program.js";
import type { GatewayModelCatalogContext } from "./models-list-context.js";

const log = createSubsystemLogger("gateway/access-program");

export async function publishSessionPatchAccessProgramNotice(params: {
  config: OpenClawConfig;
  context: GatewayModelCatalogContext;
  agentId: string;
  sessionKey: string;
  storePath: string;
  entry: SessionEntry;
  previous: CyberAccessProgram | undefined;
  requesterProfileId?: string;
  assertCurrent: () => void;
}): Promise<void> {
  const { entry, agentId, sessionKey, storePath } = params;
  const program = entry.cyberAccessProgram;
  const model = resolveSessionModelRef(params.config, entry, agentId);
  if (!program || !model) {
    return;
  }
  const configured =
    params.previous ??
    resolveConfiguredCyberAccessProgram({
      config: params.config,
      agentId,
      provider: model.provider,
      modelId: model.model,
    });
  if (configured === program) {
    return;
  }
  params.assertCurrent();
  let lease: TranscriptLease | undefined;
  try {
    const writer = await acquireTranscriptLease(chatRef({ agentId, sessionKey, storePath }), entry);
    lease = writer;
    const assertCurrent = () => {
      params.assertCurrent();
      writer.assertCurrent();
    };
    assertCurrent();
    const { buildModelsListResult } = await import("./models-list-result.js");
    const catalog = await buildModelsListResult({
      source: { kind: "gateway", context: params.context },
      agentId,
      requesterProfileId: params.requesterProfileId,
      params: { agentId, sessionKey, provider: model.provider, preparedOnly: true },
      readScope: {
        agentId,
        sessionKey,
        storePath,
        sessionEntry: entry,
        requesterProfileId: params.requesterProfileId,
        assertCurrent,
        beforeRequest: assertCurrent,
      },
    });
    assertCurrent();
    const row = catalog.models.find(
      (candidate) => candidate.provider === model.provider && candidate.id === model.model,
    );
    const runtimeId = entry.agentRuntimeOverride ?? row?.agentRuntime?.id;
    const choice =
      row?.agentRuntime?.id === runtimeId
        ? row
        : row?.runtimeChoices?.find((candidate) => candidate.agentRuntime.id === runtimeId);
    const advertised = choice?.availableAccessPrograms?.cyber;
    const previous = configured ?? choice?.cyberAccessProgramDefault ?? "standard";
    if (
      previous === program ||
      resolveCompatibleCyberAccessProgram(advertised, previous) !== program
    ) {
      return;
    }
    await persistAccessProgramFallbackNotice({
      scope: {
        agentId,
        sessionKey,
        storePath,
        sessionId: entry.sessionId,
      },
      fallback: { previous, program },
      noticeKey: `settings:${randomUUID()}`,
      assertCurrent,
    });
  } catch {
    params.assertCurrent();
    log.warn("Access fallback notice could not be prepared.");
  } finally {
    lease?.release();
  }
}
