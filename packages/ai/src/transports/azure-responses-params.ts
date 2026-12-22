import { resolveAzureDeploymentNameFromMap } from "../providers/azure-deployment-map.js";
import { buildOpenAIResponsesParams } from "./openai-responses-params-internal.js";
export const buildAzureResponsesParams: typeof buildOpenAIResponsesParams = (
  model,
  context,
  options,
  metadata,
  replayMode,
  retainUsers,
  onItemRecovery,
) => {
  const deploymentName = resolveAzureDeploymentNameFromMap({
    modelId: model.id,
    deploymentMap: process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP,
  });
  const params = buildOpenAIResponsesParams(
    model,
    context,
    options,
    metadata,
    replayMode,
    retainUsers,
    onItemRecovery,
  );
  params.model = deploymentName;
  delete params.store;
  return params;
};
