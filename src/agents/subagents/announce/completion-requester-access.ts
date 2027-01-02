import type { OperatorAdmissionContext } from "../../../gateway/operator-admission.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-operator-authority.types.js";

export async function canChannelRequesterStartTurn(params: {
  authority: AdmittedRunOperatorAuthority;
  agentId: string | undefined;
  context: OperatorAdmissionContext | undefined;
  assertCurrent: () => void;
}): Promise<boolean> {
  const { authority, agentId, context, assertCurrent } = params;
  if (!authority.channelRecoverySource || !context) {
    return false;
  }
  const [
    { captureQueuedOperatorRecoverySource },
    { restoreGatewayQueuedOperatorRecovery },
    { OperatorRefusalError },
  ] = await Promise.all([
    import("../../../gateway/operator-run-recovery-source.js"),
    import("../../../gateway/operator-run-recovery.js"),
    import("../../../gateway/operator-refusal.js"),
  ]);
  try {
    const admitted = await restoreGatewayQueuedOperatorRecovery({
      source: captureQueuedOperatorRecoverySource(authority),
      agentId,
      context,
      assertCurrent,
    });
    admitted.release();
    return true;
  } catch (error) {
    if (error instanceof OperatorRefusalError) {
      return false;
    }
    throw error;
  }
}
