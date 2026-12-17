export function parseAzureDeploymentNameMap(value: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!value) {
    return map;
  }
  for (const entry of value.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const modelId = trimmed.slice(0, separator).trim();
    const deploymentName = trimmed.slice(separator + 1).trim();
    if (!modelId || !deploymentName) {
      continue;
    }
    map.set(modelId, deploymentName);
  }
  return map;
}

interface DeploymentNameLookup {
  source: string | undefined;
  exact: Map<string, string>;
  folded: Map<string, string>;
}

let cachedDeploymentLookup: DeploymentNameLookup | undefined;

function getDeploymentLookup(source: string | undefined): DeploymentNameLookup {
  const cached = cachedDeploymentLookup;
  if (cached && cached.source === source) {
    return cached;
  }

  const exact = parseAzureDeploymentNameMap(source);
  const folded = new Map(
    [...exact].map(([modelId, deployment]) => [modelId.toLowerCase(), deployment]),
  );

  cachedDeploymentLookup = { source, exact, folded };
  return cachedDeploymentLookup;
}

export function resolveAzureDeploymentNameFromMap(params: {
  modelId: string;
  deploymentMap?: string;
}): string {
  const { exact, folded } = getDeploymentLookup(params.deploymentMap);
  return exact.get(params.modelId) ?? folded.get(params.modelId.toLowerCase()) ?? params.modelId;
}
