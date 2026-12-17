import { loadavg } from "node:os";
import { parseArgs } from "node:util";
import { detectChangedLanes } from "../changed-lanes.mts";
import { createChangedCiLintPlan, runChangedCheck } from "../check-changed.mts";

const { values } = parseArgs({
  options: { base: { type: "string" }, full: { type: "boolean", default: false } },
});
if (!values.base || !/^[0-9a-f]{40}$/u.test(values.base)) {
  throw new Error(
    "Use --base <commit> for a qualification hash refresh, with --full for its fallback.",
  );
}
const result = detectChangedLanes(["scripts/lib/ci-test-native-bun-qualification.json"]);
const plan = await createChangedCiLintPlan(result, {
  runnerProfile: "hybrid",
  ...(values.full ? {} : { baseRef: values.base }),
});
if (!plan || (!values.full && plan.central.fullGroups?.length)) {
  throw new Error("The comparison must contain only a qualified hash refresh.");
}
if (plan.core.length || plan.extensions.length) {
  throw new Error("Expected a central-only qualification lint plan.");
}
console.log(
  JSON.stringify({
    full: values.full,
    base: values.base,
    load: loadavg(),
    selection: plan.central,
  }),
);
process.exitCode = await runChangedCheck(result, {
  lintOnly: true,
  lintSelection: plan.central,
  lintThreads: 1,
  timed: true,
});
