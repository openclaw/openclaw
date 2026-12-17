// Diagnostic replay only. Never instrument a release-acceptance installer.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const original = readFileSync(process.argv[2]);
const sha = digest(original);
if (sha !== "4c6f7ef8aee92f332ee75fb384783cf43d744aafe7ed231fe53c3bc584aae0c3") {
  throw new Error("Unexpected 11.34 standalone installer digest");
}
let script = original.toString("utf8");
function replaceOnce(before, after) {
  if (!script.includes(before) || script.indexOf(before) !== script.lastIndexOf(before)) {
    throw new Error("Unexpected 11.34 refresh structure");
  }
  script = script.replace(before, () => after);
}

// Reuse the selected service observation, not a new probe after the failure.
const state = "const state = service?.runtime?.state;";
replaceOnce(
  state,
  `${state}
  if (process.argv[1] === "port") {
    const s = service?.runtime?.systemd;
    console.error(JSON.stringify({ diagnostic: "refresh-selection", uid: process.getuid(),
      scope: ["user", "system"].includes(s?.scope) ? s.scope : null,
      unit: s?.unit === "openclaw-gateway.service" ? "expected" : typeof s?.unit === "string" ? "other" : null,
      managerUid: Number.isSafeInteger(s?.managerUid) ? s.managerUid : null,
      portMatches: gateway?.portSource === "service args" && gateway?.port === 28789 }));
  }`,
);

// Keep the existing sed allowlist and pipefail status. Only fixed labels enter
// the substitution; strip our markers before the original warning logic.
replaceOnce(
  `manually repair it/p')"; then`,
  `manually repair it/p' -e 's/^Runtime pin inspection failed:.*/DIAG:pin/p' -e 's/^Gateway install blocked:.*/DIAG:blocked/p'; p=("$?" "\${PIPESTATUS[0]}"); printf 'DIAG:exit:%s\\n' "\${p[1]}"; exit "\${p[0]}")"; then
        local category=unclassified
        case "$refresh_output" in
            *'privileged deployment owner'*) category=sealed ;;
            *'service-definition access'*) category=unknown ;;
            *'DIAG:pin'*) category=pin ;;
            *'DIAG:blocked'*) category=blocked ;;
        esac
        printf 'Diagnostic refresh: %s %s %s\\n' "$mode" "$category" "\${refresh_output##*DIAG:exit:}" >&2`,
);
replaceOnce("sed '/^node-runtime-replaced$/d'", "sed '/^node-runtime-replaced$/d; /^DIAG:/d'");
writeFileSync(process.argv[3], script, { flag: "wx", mode: 0o600 });
console.log(`DIAGNOSTIC ONLY original=${sha} instrumented=${digest(script)}`);
