import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { AGENT_GIT_SANDBOX_SCRIPT, AGENT_GIT_SHIM, RESOLVE_AGENT_GIT } from "./agent-git-shim.js";
import { writeTextAtomic } from "./json-files.js";

const NATIVE_EXECUTABLE_MAGIC = new Set([
  "7f454c46",
  "cefaedfe",
  "cffaedfe",
  "feedface",
  "feedfacf",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

async function resolveNativeGit(wrapperBin: string, searchPath: string): Promise<string> {
  for (const rawEntry of searchPath.split(":")) {
    const entry = rawEntry.startsWith("/") ? rawEntry : `${process.cwd()}/${rawEntry || "."}`;
    if (entry === wrapperBin) {
      continue;
    }
    const candidate = `${entry}/git`;
    try {
      if (!(await fs.stat(candidate)).isFile()) {
        continue;
      }
      await fs.access(candidate, fsConstants.X_OK);
      const handle = await fs.open(candidate, "r");
      try {
        const { bytesRead, buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0);
        if (bytesRead === 4 && NATIVE_EXECUTABLE_MAGIC.has(buffer.toString("hex"))) {
          return candidate;
        }
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
  }
  return "";
}

export async function installAgentGitShim(binDir: string, searchPath: string): Promise<void> {
  const git = await resolveNativeGit(binDir, searchPath);
  const containerDir = path.join(binDir, "container");
  await fs.mkdir(containerDir, { recursive: true });
  await writeTextAtomic(
    path.join(binDir, "git"),
    `#!/bin/sh\ngit="${git.replace(/[\\$`"]/g, "\\$&")}"\n${AGENT_GIT_SHIM}\n`,
    { mode: 0o755, durable: false },
  );
  await writeTextAtomic(
    path.join(containerDir, "git"),
    `#!/bin/sh\n. ${AGENT_GIT_SANDBOX_SCRIPT}\n`,
    { mode: 0o755, durable: false },
  );
  await fs.chmod(containerDir, 0o755);
  await fs.chmod(binDir, 0o755);
}

/** Install in the filesystem where Git executes, including each private container. */
export function buildAgentGitShimInstallCommand(binDir: string, source: string): string {
  return `set -e
wrapper_bin=${quoteCliArg(binDir)}
git=$(${RESOLVE_AGENT_GIT})
command -p mkdir -p -- "$wrapper_bin"
temporary=$(command -p mktemp "$wrapper_bin/git.XXXXXXXX")
trap 'command -p rm -f -- "$temporary"' 0
{
  printf '#!/bin/sh\\ngit="'
  printf '%s' "$git" | command -p sed 's/[\\\\$\`"]/\\\\&/g'
  printf '"\\n'
  command -p tail -n +3 ${quoteCliArg(source)}
} > "$temporary"
command -p chmod 755 "$temporary" "$wrapper_bin"
command -p mv -f -- "$temporary" "$wrapper_bin/git"
trap - 0
`;
}
