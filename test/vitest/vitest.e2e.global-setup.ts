import { runE2eGlobalSetup } from "../../scripts/lib/vitest-build-prerequisites.mts";
export default async function setup() {
  await runE2eGlobalSetup();
}
