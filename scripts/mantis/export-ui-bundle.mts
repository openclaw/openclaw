import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function prepareUiBundleReader(scratch: string) {
  const source = fileURLToPath(new URL("./read-ui-bundle.go", import.meta.url));
  const reader = path.join(
    scratch,
    process.platform === "win32" ? "read-ui-bundle.exe" : "read-ui-bundle",
  );
  try {
    execFileSync("go", ["build", "-o", reader, source], {
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GO111MODULE: "off",
        GOENV: "off",
        GOFLAGS: "",
        GOOS: "",
        GOARCH: "",
        // Go also reads the host architecture's feature level from GO$GOARCH.
        GO386: "",
        GOAMD64: "",
        GOARM: "",
        GOARM64: "",
        GOMIPS: "",
        GOMIPS64: "",
        GOPPC64: "",
        GORISCV64: "",
        GOWASM: "",
        GOTMPDIR: scratch,
        GOTOOLCHAIN: "local",
      },
      timeout: 60_000,
    });
  } catch (cause) {
    throw new Error("Preparing the Mantis UI bundle reader requires Go 1.20 or later on PATH.", {
      cause,
    });
  }
  return (archive: string, destination: string) => {
    execFileSync(reader, [archive, destination], { timeout: 60_000 });
  };
}
