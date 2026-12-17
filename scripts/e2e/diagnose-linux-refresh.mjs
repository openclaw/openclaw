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

// Match only the first line projected by install.ts via String(error). No
// captures: the fixture sees a fixed label, never a pin, path or lock detail.
const pinRules = [
  [
    "definition-changed",
    "Error: Managed service changed since its runtime pin was saved[.] Reinstall with an explicit --runtime or --runtime-path to select runtime intent[.]",
  ],
  ["migration-pending", "Error: Runtime pin migration pending; run openclaw doctor[.]"],
  [
    "migration-ownership",
    "Error: Failed migrating daemon runtime pins: exclusive state ownership unavailable[.]",
  ],
  [
    "migration-acquire",
    "Error: Failed migrating daemon runtime pins: .*[.] Stop the Gateway and other state owners for this profile, run `openclaw doctor --fix` against the same state/config, then restart the Gateway[.]",
  ],
  [
    "migration-source",
    "Error: Failed migrating daemon runtime pins: Error: Runtime pin migration source changed; both stores were retained[.] Restore the original source and run openclaw doctor[.]",
  ],
  ["store-directory", "Error: Runtime pin store directory is unsafe[.]"],
  ["store-owner", "Error: Runtime pin store owner is unsafe[.]"],
  ["store-open", "Error: Runtime pin store cannot be safely opened[.]"],
  [
    "store-version",
    "Error: Runtime pin store has unsupported schema version [0-9][0-9]*[.] Use a compatible OpenClaw version[.]",
  ],
  ["native-settlement", "AggregateError: Native service operation did not settle successfully[.]"],
  ["unknown", ".*"],
]
  .map(
    ([label, pattern]) => `-e 's|^Runtime pin inspection failed: ${pattern}$|DIAG:pin:${label}|p'`,
  )
  .join(" ");

// Keep the existing sed allowlist and pipefail status. Only fixed labels enter
// the substitution; strip our markers before the original warning logic.
replaceOnce(
  `manually repair it/p')"; then`,
  `manually repair it/p' ${pinRules} -e 's/^Gateway install blocked:.*/DIAG:blocked/p'; p=("$?" "\${PIPESTATUS[0]}"); printf 'DIAG:exit:%s\\n' "\${p[1]}"; exit "\${p[0]}")"; then
        local category=unclassified detail=""
        case "$refresh_output" in
            *'privileged deployment owner'*) category=sealed ;;
            *'service-definition access'*) category=unknown ;;
            *'DIAG:pin:'*)
                category=pin
                detail="\${refresh_output#*DIAG:pin:}"
                detail=" detail=\${detail%%$'\\n'*}"
                ;;
            *'DIAG:blocked'*) category=blocked ;;
        esac
        printf 'Diagnostic refresh: %s %s %s%s\\n' "$mode" "$category" "\${refresh_output##*DIAG:exit:}" "$detail" >&2`,
);
replaceOnce("sed '/^node-runtime-replaced$/d'", "sed '/^node-runtime-replaced$/d; /^DIAG:/d'");
writeFileSync(process.argv[3], script, { flag: "wx", mode: 0o600 });
console.log(`DIAGNOSTIC ONLY original=${sha} instrumented=${digest(script)}`);
