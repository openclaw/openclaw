import { createUiBrowserVitestConfig } from "../../ui/vitest.config.ts";

export default createUiBrowserVitestConfig(process.env, "webkit");
