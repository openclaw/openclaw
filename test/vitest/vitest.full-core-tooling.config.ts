import { createProjectShardVitestConfig } from "./vitest.project-shard-config.ts";

export default createProjectShardVitestConfig("test/vitest/vitest.full-core-tooling.config.ts", {
  maxWorkers: 1,
});
