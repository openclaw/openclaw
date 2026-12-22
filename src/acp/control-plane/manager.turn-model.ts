import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
  readAdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { normalizeModelRef } from "../../agents/model-ref-shared.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import type { AcpRunTurnInput } from "./manager.types.js";

export function createAcpTurnModelAuthority(input: AcpRunTurnInput) {
  const operatorAuthority = readAdmittedRunOperatorAuthority(input.admittedRunContext);
  const manifestPlugins = getProcessGatewayPluginMetadataSnapshot() ?? [];
  const resolveModelRef = (model: string | undefined) => {
    const ref = model ? parseModelCatalogRef(model) : undefined;
    return ref
      ? normalizeModelRef(ref.provider, ref.modelId, {
          allowPluginNormalization: false,
          manifestPlugins,
        })
      : undefined;
  };
  const assertModelAllowed = (model: string | undefined) =>
    assertOperatorModelAllowed(operatorAuthority, resolveModelRef(model));
  const bindModelExecution = (model: string | undefined) =>
    bindOperatorModelExecution(operatorAuthority, resolveModelRef(model));
  return { assertModelAllowed, bindModelExecution };
}
