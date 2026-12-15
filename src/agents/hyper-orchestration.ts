/** Run-scoped Hyper guidance shared by host harnesses; the runner and tools remain policy-owned. */
export function buildHyperThinkingSection(params: { enabled: boolean }): string[] {
  if (!params.enabled) {
    return [];
  }
  return [
    "## Hyper Thinking",
    "Hyper active for this turn. Before replying, run the hyper-think runner on this turn's task and base the answer on its synthesis.",
    "- Runner: N branches (default 3) at max effort share one prompt prefix and vary only seed/temperature; one verifying synthesis follows. Run it from the shell as the `hyper-think` skill describes: `python3 -m hyperthink --endpoint <v1> --model <model> --task-file <file> --budget-seconds <n> --out <report.json>`.",
    "- Cost: about N+1 model requests. Reserve it for hard, verifiable tasks; answer trivial requests directly.",
    "- State whether the answer comes from the runner report (branches, synthesis verdict). If the runner cannot run or fails, say so and answer directly.",
    "- Hyper grants no tools and bypasses no tool or approval policy.",
    "",
  ];
}
