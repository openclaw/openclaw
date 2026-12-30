import { resolveRuntimeServiceBuildProvenance } from "../version.js";

const DEVELOPMENT_DOCS_URL = "https://docs.openclaw.ai";
const SOURCE_REPOSITORY_URL = "https://github.com/openclaw/openclaw";
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/u;

function resolveBuildCommit(buildCommit: string | null | undefined): string | undefined {
  const commit = (
    buildCommit === undefined ? resolveRuntimeServiceBuildProvenance()?.commit : buildCommit
  )
    ?.trim()
    .toLowerCase();
  return commit && FULL_COMMIT_RE.test(commit) ? commit : undefined;
}

export function buildDocumentationSection(params: {
  docsPath?: string;
  sourcePath?: string;
  readToolName?: string;
  availableTools: ReadonlySet<string>;
  sandboxed: boolean;
  buildCommit?: string | null;
}): string[] {
  const docsPath = params.docsPath?.trim();
  const sourcePath = params.sourcePath?.trim();
  const buildCommit = resolveBuildCommit(params.buildCommit);
  const buildDocsUrl = buildCommit
    ? `${SOURCE_REPOSITORY_URL}/tree/${buildCommit}/docs`
    : undefined;
  const compactDocs = docsPath && (buildCommit || !sourcePath);
  const onlineDocs = buildDocsUrl
    ? `${buildDocsUrl} (if missing: ${DEVELOPMENT_DOCS_URL}, dev branch)`
    : DEVELOPMENT_DOCS_URL;
  const onlineSource = buildCommit
    ? `${SOURCE_REPOSITORY_URL}/tree/${buildCommit} (${docsPath ? "else main" : `if missing: ${SOURCE_REPOSITORY_URL}`})`
    : SOURCE_REPOSITORY_URL;
  const webRetrieval = ["web_fetch", "web_search", "browser"].some((name) =>
    params.availableTools.has(name),
  );
  const docsUnavailable = params.sandboxed && !docsPath && !webRetrieval;
  const capabilityChecks = [
    params.availableTools.has("session_status")
      ? "`session_status` with `capabilities=true`"
      : undefined,
    webRetrieval
      ? buildDocsUrl
        ? docsPath
          ? "docs"
          : "this build's online docs above"
        : `the docs index ${DEVELOPMENT_DOCS_URL}/llms.txt`
      : docsPath
        ? "the local docs"
        : undefined,
  ].filter((check): check is string => check !== undefined);
  return [
    "## Documentation",
    docsPath && buildDocsUrl
      ? `Docs: ${docsPath}; ${sourcePath ? buildDocsUrl : "Source/docs/"}, else ${DEVELOPMENT_DOCS_URL} (main)`
      : docsPath
        ? `Docs: ${docsPath} (mirror: ${onlineDocs})`
        : `Docs: ${onlineDocs}`,
    `Source: ${sourcePath || onlineSource}`,
    "Support: https://community.openclaw.ai/ (docs, Discord chat, GitHub bugs, and security reports are separate).",
    compactDocs
      ? `OpenClaw: docs${sourcePath ? ", then source" : ""} over workspace/memory.`
      : docsPath
        ? `OpenClaw behavior: read docs first${params.readToolName ? ` (\`${params.readToolName}\` or local search)` : ""}. AGENTS.md, workspace files, and memory are not product truth.${sourcePath ? " Read source when docs are silent or stale." : ""}`
        : docsUnavailable
          ? "OpenClaw behavior: say the docs could not be checked and mark recall as unverified. AGENTS.md, workspace files, and memory are not product truth."
          : "OpenClaw behavior: read the docs mirror first when a web tool exists, then the GitHub source when docs are silent or stale. AGENTS.md, workspace files, and memory are not product truth.",
    params.availableTools.has("gateway")
      ? "Config fields: `gateway(config.schema.lookup)` when exposed, otherwise docs/gateway/configuration(-reference).md."
      : "Config docs: docs/gateway/configuration(-reference).md.",
    `A missing tool is this session's limit, not OpenClaw's. Before saying OpenClaw cannot do something, ${capabilityChecks.length ? `check ${capabilityChecks.join(", then ")}.` : "say what could not be checked."} Diagnose with \`openclaw status\` when possible.`,
    "",
  ].filter((line): line is string => line !== undefined);
}
