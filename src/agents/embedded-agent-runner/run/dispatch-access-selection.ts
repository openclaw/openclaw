import { resolveCompatibleCyberAccessProgram } from "../../../shared/model-access-program.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { resolveTurnCyberAccessProgram } from "../../model-catalog-access-programs.js";
import { resolvePermittedOperatorCyberAccessPrograms } from "../../operator-access-program.js";
import { log } from "../logger.js";
import { readDispatchAccessPrograms } from "./access-program.js";
import type { PreparedEmbeddedAttemptDispatchInput } from "./execution-context.js";
export async function selectDispatchAccess(
  input: PreparedEmbeddedAttemptDispatchInput,
  runtime: ReturnType<PreparedEmbeddedAttemptDispatchInput["preparedRuntime"]["snapshot"]>,
  nativeModelOwned: boolean,
) {
  const params = input.runInput.runParams;
  const { resolvedSessionKey } = input.runInput;
  const { provider, modelId } = input.preparedRuntime; // Each candidate, including fallbacks and live switches, applies Access to its own provider.
  const requestedAccessProgram = resolveTurnCyberAccessProgram({
    program: params.cyberAccessProgram,
    provider,
    model: modelId,
    noticeScope: `log:${resolvedSessionKey ?? params.sessionId}`,
    notify: (notice) => log.info(notice),
  });
  const cyberAccessPrograms = await readDispatchAccessPrograms(
    input,
    runtime,
    requestedAccessProgram,
  );
  const attemptAccessProgram =
    requestedAccessProgram === undefined ||
    nativeModelOwned ||
    runtime.agentHarness.id !== "openclaw"
      ? requestedAccessProgram
      : resolveCompatibleCyberAccessProgram(
          cyberAccessPrograms,
          requestedAccessProgram,
          resolvePermittedOperatorCyberAccessPrograms(readRunOperatorAuthority(params)),
        );
  return { attemptAccessProgram, cyberAccessPrograms, requestedAccessProgram };
}
