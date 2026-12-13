// Owns private, short-lived environment transport for Docker and Podman commands.
import { normalizeEnvVarKey } from "./host-env-security.js";

export function getContainerEnvFileEntryIssue(
  key: string,
  value: string,
): "invalid-name" | "line-break" | "nul" | undefined {
  if (normalizeEnvVarKey(key, { portable: true }) !== key) {
    return "invalid-name";
  }
  if (/[\r\n]/u.test(value)) {
    return "line-break";
  }
  return value.includes("\0") ? "nul" : undefined;
}

/** Stages engine environment values outside process arguments until the caller-owned cleanup. */
export async function createContainerEnvFile(
  env: Readonly<Record<string, string>>,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  let content = "";
  const entries = Object.entries(env).toSorted(([left], [right]) => left.localeCompare(right));
  for (const [key, value] of entries) {
    const issue = getContainerEnvFileEntryIssue(key, value);
    if (issue === "invalid-name") {
      throw new Error(
        `Invalid container environment variable name ${JSON.stringify(key)}; use letters, digits, and underscores without a leading digit.`,
      );
    }
    if (issue === "line-break") {
      throw new Error(
        `Container environment variable ${key} must have a single-line value because Docker and Podman --env-file entries are line-delimited.`,
      );
    }
    if (issue === "nul") {
      throw new Error(`Container environment variable ${key} must not contain NUL bytes.`);
    }
    content += `${key}=${value}\n`;
  }
  const { stageContainerEnvFile } = await import("./container-env-file-staging.js");
  return await stageContainerEnvFile(content);
}

/** Keeps a private container environment file alive only while its engine operation runs. */
export async function withContainerEnvFile<T>(
  env: Readonly<Record<string, string>>,
  run: (filePath: string) => Promise<T>,
): Promise<T> {
  const file = await createContainerEnvFile(env);
  try {
    return await run(file.path);
  } finally {
    await file.cleanup();
  }
}
