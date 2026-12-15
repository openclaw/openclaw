import { defineConfig } from "vite";
import { controlUiSolidPlugin } from "../config/control-ui-solid.ts";

export default defineConfig({
  base: "./",
  plugins: controlUiSolidPlugin(),
  publicDir: false,
  build: { outDir: "../../.artifacts/asset-viewer", emptyOutDir: true },
});
