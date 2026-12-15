import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const source = readFileSync("scripts/crabbox-untrusted-bootstrap.sh", "utf8");
const historicalPnpmSpec =
  "pnpm@12.10.1+sha512.ba40a37eb1a370d60fea8c4cf1d364c13bcccef518e98ad2bcee954f539d38da37458e58261a3fa55e06523450ea0ffff9f497b135be41f2c15c1642bacace6c";
const affectedHistoricalPnpmSpecs = [
  "pnpm@12.9.0+sha512.8f64efa0b792986ca98ae568791bcd7722807e274c4f0c1d9853c62116495c584119db98762a2a5343b1684d361b9ae26fdd16d551666d7635346d3fae830ddd",
  "pnpm@12.7.0+sha512.9c56477e360068d6e9dca6a92efb4e46b3dc5a52fcebf3d84d78b9736c0ded589a561621a52f68219a7a39facc63cdc079c3226ef9c9d5f02b79f74e69a807b6",
  "pnpm@12.5.1+sha512.e3f305bc784a2bc89f5ad3b6138889470fae8d2af5f36b61216ec91c2c3d64089775f9de38aac331044ea40f245cb0d5666392dfdf65824e1907ef6a2c62de5f",
  "pnpm@12.5.0+sha512.9cdbaa34ffacae1768635ac0d23e94db6201c7d59bf3da236b23d67c8f6b794d1dab323bcd5bcc51b55c8cafbf6f19a24e4aa61d6ab7772aa3b5cc85e325dc4d",
  "pnpm@12.4.2+sha512.08adc6613180275c7c9edada39dcf08c9c61ad4e7eaf330a4f3461f102b0f907423454d117f98e72d47fef0616070644d7bffc973a6a57f5090a6d7c368b07c9",
  "pnpm@12.4.0+sha512.37536c26ed40ab4134b6511e09f6b27f3ebb45687468f2406ca3805279a4e5ca158c1931350ad9774d6ab2108d71b3dbaeb39943159294375e4d053e8e05685c",
  "pnpm@12.3.4+sha512.961aa41fb077da3a04a441d9f8e15ebc0c96da8ef710b2eb67bf9ee7cb0610eabd48f1fd85f51cffe73846785fa0f87c56a3a872a1d893f8446741b5cce45457",
  "pnpm@12.1.0+sha512.d9b8276d97f6ec86e49815877f91ee9f63cee61f2063b304e43b6dab8fa07ce8a9afd46d2facd39f921e6a9d06b3c75a81349c7b888c2d22886bae0229901037",
];
const roots = useAutoCleanupTempDirTracker(afterEach);

function executable(path: string, body: string) {
  writeFileSync(path, body, { mode: 0o755 });
}

function fixture() {
  const root = roots.make("bootstrap-image-");
  const bin = join(root, "bin");
  const image = join(root, "image");
  const origin = join(root, "origin");
  const install = join(root, "install");
  const corepack = join(root, "corepack");
  const stage = join(root, "stage");
  for (const directory of [bin, image, origin, stage]) {
    mkdirSync(directory);
  }
  const nodeStage = join(stage, "node");
  mkdirSync(join(nodeStage, "bin"), { recursive: true });
  executable(
    join(nodeStage, "bin", "node"),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
  );
  executable(
    join(nodeStage, "bin", "corepack"),
    `#!/bin/bash
set -eu
echo "$1" >> ${JSON.stringify(join(root, "corepack-log"))}
case "$1" in
  enable)
    ln -s corepack "$3/pnpm"
    ln -s corepack "$3/pnpx"
    ;;
  prepare)
    printf '%s\\n' "$2" "$PWD" > ${JSON.stringify(join(root, "prepared-pin"))}
    version="\${2#pnpm@}"
    version="\${version%%+*}"
    if [[ ! -f "$COREPACK_HOME/v1/pnpm/$version/.corepack" ]]; then
      echo pnpm-download >> ${JSON.stringify(join(root, "downloads"))}
    fi
    ;;
  install)
    [[ "$2" == "--frozen-lockfile" ]]
    printf '%s' "$HOME" > ${JSON.stringify(join(root, "install-home"))}
    read -r prepared_pin < ${JSON.stringify(join(root, "prepared-pin"))}
    candidate_pin="$(${JSON.stringify(process.execPath)} -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).packageManager')"
    [[ "$prepared_pin" == "$candidate_pin" ]]
    echo frozen >> ${JSON.stringify(join(root, "install-log"))}
    ;;
  *) ;;
esac
`,
  );
  for (const name of ["wrapper", "native"]) {
    mkdirSync(join(stage, name));
  }
  function archive(directory: string, name: string, algorithm: string) {
    const output = join(origin, name);
    execFileSync("tar", [name.endsWith(".xz") ? "-cJf" : "-czf", output, "-C", stage, directory]);
    const bytes = readFileSync(output);
    writeFileSync(join(image, name), bytes);
    return createHash(algorithm).update(bytes).digest("hex");
  }
  const hashes = {
    node: archive("node", "node-v24.22.1-linux-x64.tar.xz", "sha256"),
    wrapper: archive("wrapper", "pnpm-12.15.0.tgz", "sha512"),
    native: archive("native", "exe.linux-x64-12.15.0.tgz", "sha512"),
  };
  const productionSpec = source.match(/^pnpm_spec="([^"]+)"$/mu)?.[1] ?? "";
  const spec = `${productionSpec.split("+")[0]}+sha512.${hashes.wrapper}`;
  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: spec }));
  executable(
    join(bin, "curl"),
    `#!/bin/bash
set -eu
case "$*" in
  *latest/api/token*) echo fixture-token; exit ;;
  *security-credentials/*) echo "\${FIXTURE_IAM_STATUS:-404}"; exit ;;
esac
echo node-download >> ${JSON.stringify(join(root, "downloads"))}
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then
    cp ${JSON.stringify(join(origin, "node-v24.22.1-linux-x64.tar.xz"))} "$2"
    exit
  fi
  shift
done
exit 1
`,
  );
  executable(join(bin, "git"), "#!/bin/sh\necho aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");
  executable(join(bin, "uname"), "#!/bin/sh\necho x86_64\n");
  executable(join(bin, "sudo"), '#!/bin/sh\nexec "$@"\n');
  executable(
    join(bin, "apt-get"),
    `#!/bin/bash
if [[ $1 == install && " $* " == *" unzip "* ]]; then
  ln -s /usr/bin/true ${JSON.stringify(join(bin, "unzip"))}
fi
`,
  );
  for (const algorithm of [256, 512]) {
    executable(join(bin, `sha${algorithm}sum`), `#!/bin/sh\nexec shasum -a ${algorithm} "$@"\n`);
  }
  let script = source
    .replaceAll(/\/usr\/bin\/(apt-get|curl|git|sha|uname|unzip)/gu, (_, binary: string) =>
      join(bin, binary),
    )
    .replaceAll(/\/usr\/bin\/(mkdir|ln)/gu, "/bin/$1")
    .replaceAll("/usr/local/bin", bin)
    .replaceAll("sudo ", `${JSON.stringify(join(bin, "sudo"))} `)
    .replace(
      'install_root="/opt/openclaw-untrusted-node-v${node_version}-${node_arch}"',
      `install_root="${install}"`,
    )
    .replaceAll("/opt/openclaw-untrusted-corepack", corepack)
    .replaceAll("/opt/crabbox/toolchain-archives", image);
  // Only the trusted fixture's anchors change; candidate/image state never supplies them.
  script = script
    .replace(productionSpec, spec)
    .replaceAll("6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6", hashes.node)
    .replaceAll(
      "c9cf9095947ef7e9ebdbd2787d1ce13286a98314c10e776affea5eca8ab55d4b9f9d01677db5d4305b9d0c82b31e2e78e658a71aa98e9977e7d0da2e7cd81c3a",
      hashes.native,
    );
  const scriptPath = join(root, "bootstrap.sh");
  writeFileSync(scriptPath, script);
  const read = (name: string) => readFileSync(join(root, name), "utf8");
  const exists = (name: string) => existsSync(join(root, name));
  return {
    read,
    exists,
    root,
    image,
    origin,
    install,
    corepack,
    spec,
    run(
      extraEnv: NodeJS.ProcessEnv = {},
      head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      exit = 0,
    ) {
      return spawnSync(
        "bash",
        [
          scriptPath,
          head,
          "/bin/sh",
          "-c",
          `echo ran >> ${JSON.stringify(join(root, "ran"))}; exit ${exit}`,
        ],
        { cwd: root, encoding: "utf8", env: { ...process.env, ...extraEnv } },
      );
    },
    downloads: () => (exists("downloads") ? read("downloads") : ""),
  };
}

describe("scripts/crabbox-untrusted-bootstrap.sh", () => {
  it.skipIf(process.platform !== "linux").each([37])(
    "preserves child exit %i and removes its isolated home",
    (exitCode) => {
      const f = fixture();
      const result = f.run({}, undefined, exitCode);
      expect(result.status, result.stderr).toBe(exitCode);
      expect(f.read("install-log")).toBe("frozen\n");
      expect(existsSync(f.read("install-home"))).toBe(false);
    },
  );

  it("pins the package manager required by the trusted checkout", () => {
    const script = readFileSync("scripts/crabbox-untrusted-bootstrap.sh", "utf8");
    const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
      packageManager?: string;
    };
    const pnpmSpec = script.match(/^pnpm_spec="([^"]+)"$/mu)?.[1];

    expect(pnpmSpec).toBe(packageJson.packageManager);
  });

  it("bounds both IMDSv2 identity requests", () => {
    const imdsRequests = source.match(
      /\/usr\/bin\/curl[\s\S]*?http:\/\/169\.254\.169\.254[^\n]*/gu,
    );

    expect(imdsRequests).toHaveLength(2);
    for (const request of imdsRequests ?? []) {
      expect(request).toContain("--connect-timeout 2");
      expect(request).toContain("--max-time 5");
    }
  });

  it("reuses authenticated archives without trusting a previously extracted runtime", () => {
    const f = fixture();
    for (let run = 0; run < 2; run++) {
      mkdirSync(join(f.install, "bin"), { recursive: true });
      executable(join(f.install, "bin", "node"), "#!/bin/sh\nexit 91\n");
      mkdirSync(join(f.corepack, "v1", "pnpm", "12.15.0"), { recursive: true });
      writeFileSync(join(f.corepack, "v1", "pnpm", "12.15.0", ".corepack"), '{"bin":"bad"}');
      const result = f.run();
      expect(result.status, result.stderr).toBe(0);
    }
    expect(f.downloads()).toBe("");
    expect(f.read("install-log")).toBe("frozen\nfrozen\n");
    expect(f.read("ran")).toBe("ran\nran\n");
    expect(f.exists("bin/unzip")).toBe(true);
  });

  it("prepares the approved historical pin outside the checkout before frozen installation", () => {
    const f = fixture();
    const spec = historicalPnpmSpec;
    writeFileSync(join(f.root, "package.json"), JSON.stringify({ packageManager: spec }));
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(f.read("prepared-pin")).toBe(`${spec}\n${f.install}\n`);
    expect(f.downloads()).toBe("pnpm-download\n");
    expect(f.read("install-log")).toBe("frozen\n");
    expect(f.read("ran")).toBe("ran\n");
  });

  it.each(affectedHistoricalPnpmSpecs)(
    "rejects the affected historical pin %s before package-manager acquisition",
    (spec) => {
      const f = fixture();
      writeFileSync(join(f.root, "package.json"), JSON.stringify({ packageManager: spec }));
      const result = f.run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("packageManager pin differs from trusted main");
      expect(result.stderr).toContain("Preserve existing work; do not reset or rebase");
      expect(result.stderr).toContain(`set package.json packageManager to ${f.spec}`);
      expect(result.stderr).toContain("regenerate pnpm-lock.yaml");
      expect(result.stderr).toContain(
        "pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts",
      );
      expect(result.stderr).toContain("Limit the recovery change to those two files");
      expect(result.stderr).toContain("commit and push it when authorized");
      expect(result.stderr).toContain("stop the old untrusted lease");
      expect(result.stderr).toContain("fresh lease bound to the full new head SHA");
      expect(f.downloads()).toBe("");
      expect(["corepack-log", "ran", "install-log"].map(f.exists)).toEqual([false, false, false]);
    },
  );

  it.each(["node", "wrapper", "native"])(
    "rejects a %s cache substitution despite forged adjacent metadata",
    (kind) => {
      const f = fixture();
      const archive =
        kind === "node"
          ? "node-v24.22.1-linux-x64.tar.xz"
          : kind === "wrapper"
            ? "pnpm-12.15.0.tgz"
            : "exe.linux-x64-12.15.0.tgz";
      const bytes = Buffer.from("substituted archive");
      writeFileSync(join(f.image, archive), bytes);
      writeFileSync(
        join(f.image, "SHASUMS256.txt"),
        `${createHash("sha256").update(bytes).digest("hex")}  ${archive}\n`,
      );
      writeFileSync(join(f.image, ".complete"), "");
      const result = f.run();
      expect(result.status, result.stderr).toBe(0);
      expect(f.downloads()).toContain(kind === "node" ? "node-download" : "pnpm-download");
    },
  );

  it.each([
    ["current-wrong-hash", "packageManager pin differs from trusted main"],
    ["malformed-json", "invalid package.json"],
    ["head", "expected HEAD"],
    ["iam", "IAM credentials endpoint returned 200"],
  ])("rejects %s before Corepack setup, installation, or workload execution", (kind, error) => {
    const f = fixture();
    const manifests: Record<string, string> = {
      "current-wrong-hash": JSON.stringify({ packageManager: `${f.spec}0` }),
      "malformed-json": "{",
    };
    const manifest = manifests[kind];
    if (manifest !== undefined) {
      writeFileSync(join(f.root, "package.json"), manifest);
    }
    const result = f.run(
      kind === "iam" ? { FIXTURE_IAM_STATUS: "200" } : {},
      kind === "head" ? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" : undefined,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(["corepack-log", "ran", "install-log"].map(f.exists)).toEqual([false, false, false]);
  });

  it("refuses an invalid download after rejecting the image archive", () => {
    const f = fixture();
    for (const directory of [f.image, f.origin]) {
      writeFileSync(join(directory, "node-v24.22.1-linux-x64.tar.xz"), "invalid");
    }
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("differs from the trusted digest");
    expect(existsSync(f.install)).toBe(false);
    expect(f.exists("ran")).toBe(false);
  });

  it("clears Node injection before reading the candidate package manager", () => {
    const f = fixture();
    const injected = join(f.root, "injected.cjs");
    writeFileSync(injected, 'throw new Error("injected Node options executed");');
    const result = f.run({ NODE_OPTIONS: `--require=${injected}`, NODE_PATH: f.root });
    expect(result.status, result.stderr).toBe(0);
  });
});
