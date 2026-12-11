// Codex rust-v0.172.0, codex-rs/sandboxing/src/bwrap.rs (USER_NAMESPACE_FAILURES).
const BWRAP_DENIAL =
  /^bwrap: (?:loopback: Failed RTM_NEW(?:ADDR|LINK)|setting up uid map: Permission denied|No permissions to create a new namespace)\b/u;

export function findCodexBwrapDenial(output: string): string | undefined {
  return output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => BWRAP_DENIAL.test(line));
}
