import { fileURLToPath } from "node:url";
import { root } from "@openclaw/fs-safe/root";

export const SANDBOX_DOC_PAGES = [
  "gateway/sandboxing",
  "gateway/sandboxing/docker-backend",
  "gateway/sandboxing/podman-backend",
  "gateway/sandboxing/workspace-access",
  "gateway/sandbox-vs-tool-policy-vs-elevated",
  "gateway/configuration",
  "gateway/configuration-reference",
  "gateway/config-agents",
  "gateway/config-agents/entries-and-multi-agent",
  "gateway/config-agents/heartbeat-compaction-and-streaming",
  "gateway/config-agents/messages-and-talk",
  "gateway/config-agents/models",
  "gateway/config-agents/runtime-and-cli-backends",
  "gateway/config-agents/sandbox",
  "gateway/config-agents/sessions",
  "gateway/config-agents/workspace-and-bootstrap",
  "gateway/config-automation",
  "gateway/config-browser-ui-desktop",
  "gateway/config-channels",
  "gateway/config-channels/commands",
  "gateway/config-channels/community-chat",
  "gateway/config-channels/mention-gating-and-history",
  "gateway/config-channels/personal-messaging",
  "gateway/config-channels/shared-policies",
  "gateway/config-channels/workplace-chat",
  "gateway/config-cloud-workers",
  "gateway/config-extensions",
  "gateway/config-gateway",
  "gateway/config-hooks",
  "gateway/config-observability",
  "gateway/config-runtime",
  "gateway/config-secrets-env",
  "gateway/config-tools",
  "gateway/config-tools/built-in-tools",
  "gateway/config-tools/custom-providers",
  "gateway/config-tools/github-identity",
  "gateway/config-tools/provider-examples",
  "gateway/config-tools/sessions-and-subagents",
  "gateway/config-tools/tool-policy",
  "gateway/configuration-examples",
  "gateway/configuration/common-tasks",
  "gateway/configuration/config-rpc",
  "gateway/configuration/environment-variables",
  "gateway/configuration/hot-reload",
  "gateway/postgresql",
  "reference/memory-config",
  "concepts/storage-locations",
  "tools/index",
].map((page) => ({ id: `openclaw-docs://${page}`, file: `docs/${page}.md` }));

declare const BUNDLED_SANDBOX_DOCS: [string, string][];

export async function loadSandboxDocs(packageRoot?: string) {
  if (typeof BUNDLED_SANDBOX_DOCS === "object") {
    return new Map(BUNDLED_SANDBOX_DOCS);
  }
  const dir = packageRoot ?? fileURLToPath(new URL("../../", import.meta.url));
  const files = await root(dir, { symlinks: "reject", hardlinks: "reject" });
  const docs = new Map<string, string>();
  for (const { id, file } of SANDBOX_DOC_PAGES) {
    const { buffer } = await files.read(file);
    docs.set(id, buffer.toString("utf8"));
  }
  docs.set("openclaw-docs://index", JSON.stringify([...docs.keys()].map((path) => ({ path }))));
  return docs;
}
