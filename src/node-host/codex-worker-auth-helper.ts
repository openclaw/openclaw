import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parse as parseToml } from "smol-toml";

/** Availability and execution consume the same enrolled command-auth contract. */
export function resolveCodexWorkerAuthHelper(config: string, directory: string): string {
  let native: unknown;
  try {
    native = parseToml(config);
  } catch {
    throw new Error("Cloud worker Codex configuration is invalid");
  }
  const providerId = isRecord(native) ? native.model_provider : undefined;
  const providers = isRecord(native) ? native.model_providers : undefined;
  const provider =
    typeof providerId === "string" && isRecord(providers) ? providers[providerId] : undefined;
  const selected = isRecord(provider) ? provider : undefined;
  const auth = isRecord(selected?.auth) ? selected.auth : undefined;
  const helper = Array.isArray(auth?.args) && auth.args.length === 1 ? auth.args[0] : undefined;
  if (
    selected?.wire_api !== "responses" ||
    auth?.command !== "node" ||
    typeof helper !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/.test(path.basename(helper)) ||
    path.join(directory, path.basename(helper)) !== helper ||
    selected.requires_openai_auth === true ||
    selected.aws != null ||
    ["env_key", "experimental_bearer_token"].some((key) => Object.hasOwn(selected, key))
  ) {
    throw new Error("Cloud worker Codex command-auth provider is incomplete");
  }
  return helper;
}
