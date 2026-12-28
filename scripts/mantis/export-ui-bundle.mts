import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function exportUiBundle(archive: string, destination: string) {
  // Compile only the trusted harness source, offline. Run the reader directly so
  // the extraction timeout terminates the process that owns the output files.
  const source = fileURLToPath(new URL("./read-ui-bundle.go", import.meta.url));
  const reader = path.join(
    path.dirname(destination),
    process.platform === "win32" ? "read-ui-bundle.exe" : "read-ui-bundle",
  );
  execFileSync("go", ["build", "-o", reader, source], {
    env: {
      ...process.env,
      CGO_ENABLED: "0",
      GO111MODULE: "off",
      GOENV: "off",
      GOFLAGS: "",
      GOTOOLCHAIN: "local",
    },
    timeout: 60_000,
  });
  execFileSync(reader, [archive, destination], { timeout: 60_000 });
}
