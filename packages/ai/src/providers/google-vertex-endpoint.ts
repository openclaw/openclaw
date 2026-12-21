const fixedHosts = new Map([
  ["global", "aiplatform.googleapis.com"],
  ["us", "aiplatform.us.rep.googleapis.com"],
  ["eu", "aiplatform.eu.rep.googleapis.com"],
]);
const regionalSuffix = "-aiplatform.googleapis.com";
const fixedHostnames = new Set(fixedHosts.values());

export function resolveGoogleVertexOrigin(region: string): string {
  return "https://" + (fixedHosts.get(region) ?? region + regionalSuffix);
}

export function matchesGoogleVertexHost(host: string): boolean {
  return fixedHostnames.has(host) || host.endsWith(regionalSuffix);
}
