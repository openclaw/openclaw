import { readFileSync, writeFileSync } from "node:fs";

const profile = process.argv[2];
const cd = '    [ -d "${GITHUB_WORKSPACE:-}" ] && cd "${GITHUB_WORKSPACE}"';
const hook = [
  'if [ -n "${SSH_CONNECTION:-}${SSH_CLIENT:-}${SSH_TTY:-}" ]; then',
  "    [ -r /run/blacksmith/job.env ] && . /run/blacksmith/job.env",
  cd,
  "fi",
].join("\n");

let original;
try {
  // Latin-1 maps every byte one-to-one, including non-UTF-8 vendor comments.
  original = readFileSync(profile, "latin1");
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
    throw error;
  }
  // Other runner images need no adaptation. The action still probes their login shells.
  process.exit(0);
}

const offset = original.indexOf(hook);
if (offset >= 0) {
  if (original.indexOf(hook, offset + hook.length) >= 0) {
    console.error("Ambiguous Blacksmith SSH startup hook; refusing to rewrite it");
    process.exit(1);
  }
  // SSH commands need the job environment, but only interactive logins should change directory.
  const interactive = hook.replace(cd, `    case $- in *i*) ${cd.trim()} ;; esac`);
  writeFileSync(profile, original.replace(hook, interactive), "latin1");
}
