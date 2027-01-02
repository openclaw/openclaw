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
