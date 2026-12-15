import {
  GITHUB_EXEC_CREDENTIAL_UNAVAILABLE,
  readGitHubExecToken,
} from "./github-exec-credential.js";

async function resolveCredential() {
  const token = await readGitHubExecToken(process.argv[2] ?? "", process.argv[3]);
  process.stdout.write(token);
}

function credentialUnavailable(stage: "credential-read" | "credential-output") {
  process.exitCode = 1;
  process.stderr.write(`${GITHUB_EXEC_CREDENTIAL_UNAVAILABLE}\nGitHub Identity stage: ${stage}\n`);
}

process.stdout.on("error", () => credentialUnavailable("credential-output"));
process.stderr.on("error", () => {
  process.exitCode = 1;
});
void resolveCredential().catch(() => credentialUnavailable("credential-read"));
