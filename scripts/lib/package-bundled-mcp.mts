import { isRecord } from "./record-shared.mjs";

export const PATCHED_MCP_NAME = "chrome-devtools-mcp";
export const PATCHED_MCP_CLI = "build/src/bin/chrome-devtools-mcp.js";
// pnpm patches installed bytes; npm consumers must receive that same runtime.
// Trusted tooling also qualifies frozen targets. Retain the exact 1.8.0 contract
// shipped in v2026.9.6 (eb377ac59e6c9fd6c7705028034812becf00271b) until supported
// release targets no longer pin it; a dependency refresh is not its retirement.
// Never derive expected hashes from the artifact being checked.
function mcpFileHashes(hashes: {
  main: string;
  cli: string;
  snapshot: string;
  notices: string;
  page: string;
  thirdParty: string;
  patchNotice: string;
}): ReadonlyMap<string, string> {
  return new Map([
    [PATCHED_MCP_CLI, hashes.cli],
    ["build/src/bin/chrome-devtools-mcp-main.js", hashes.main],
    ["LICENSE", "58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd"],
    ["build/src/third_party/THIRD_PARTY_NOTICES", hashes.notices],
    ["build/src/TextSnapshot.js", hashes.snapshot],
    ["build/src/McpPage.js", hashes.page],
    ["build/src/third_party/index.js", hashes.thirdParty],
    ["build/src/OPENCLAW_PATCH_NOTICE.md", hashes.patchNotice],
  ]);
}

const MCP_FILE_HASHES = new Map<string, ReadonlyMap<string, string>>([
  [
    "1.8.0",
    mcpFileHashes({
      cli: "9f380d06e1ac05b257e27e708c0cc4b4ba190e285ed6eb6c8aa50978d98a12c5",
      snapshot: "299833ad0e4cfc171a417afaec41df594e4862fe53a7ada6ba160409f979788b",
      main: "fc383cb3e5db5f18cf1e8c49221212c669825248874ba91c90ba9035e175f5b4",
      notices: "8f10277934fe6888173f41f7cbbd9112d208c8c931bf163db59110f69f119e53",
      page: "b9e791d758e4d28589525e2d427600e24b271d365a5879893a392043a11cf426",
      thirdParty: "a8f5cb1e02405d347117114141b58572f71c083861fb50ab31a27511e3a279bf",
      patchNotice: "8f5a32aaedf4bb6f8ad39f226bd343bf804132c11ebc6c3c19f667669856287c",
    }),
  ],
  [
    "1.9.0",
    mcpFileHashes({
      cli: "9f380d06e1ac05b257e27e708c0cc4b4ba190e285ed6eb6c8aa50978d98a12c5",
      snapshot: "299833ad0e4cfc171a417afaec41df594e4862fe53a7ada6ba160409f979788b",
      main: "5ca0e81196ab6b6e1481629a2dcae7f416b3b38f74555e3138ad5cdbb055e809",
      notices: "975febf536bb1c83c031a7888b90bdf1ffe8dc46000e0698eac364491dca8ac4",
      page: "6d83dbd4d79c913664fbfa428d138b22fe4246612ab4dfcd93e9d8e62d5d6b51",
      thirdParty: "7609bb6c575c7c1152b3f4233ad4b98d97885c62ccff7bd9ee29257ca8ffc83f",
      patchNotice: "0e53a04f337a3760f2f1adab9c20e3b4f07019795f503266c0b68e0f46d55a6c",
    }),
  ],
  [
    "1.10.1",
    mcpFileHashes({
      cli: "9f380d06e1ac05b257e27e708c0cc4b4ba190e285ed6eb6c8aa50978d98a12c5",
      snapshot: "299833ad0e4cfc171a417afaec41df594e4862fe53a7ada6ba160409f979788b",
      main: "10603ea8c2ac9f69a42791100701795018ebfaa522a7c93d783ed583cce5cce4",
      notices: "6ae0ce181dbc9ba4217b6aad679d7503ed3ab56c45e6f3647e9ab753aa97b67b",
      page: "47aa13c6b28cc11e1b0883532edea97cfde7563d78d143035850852d09809975",
      thirdParty: "c988e0684584b75e87ae04b768c4f8ae7064401afe5187ec0d4878b2c6833f12",
      patchNotice: "4bf44b52a80b5860b2160bc83407a5f0dd09f1801c85d0a2b6e4fec26bd7045d",
    }),
  ],
  [
    "1.11.0",
    mcpFileHashes({
      cli: "e8b0290a8fe9a1edc31d595ccc870df926bfaaafe19fb14cd4d8d47bf6194979",
      main: "68bffbf26cf0e8840409079456a7681c03e737cd977935c2e0c424c1b8a0700a",
      snapshot: "5c647c3d0b416bdfc1bcaf1b1136f6a7682db05cf59982e3ab6f17d00d2d17ac",
      notices: "6476ce17667202e92ea191d166050a3ab74f465f2f7a2b6b01dcb4e9477b6a0a",
      page: "4044a30df6292a5d4517f718c32818e9c85f8051c318ec88bef7aa127d883a36",
      thirdParty: "b047499006b0027bd37165fa8197fa6fa5caa9b8c07d938992857659270ec493",
      patchNotice: "41aada055258ec8754581f6cee1e3ed505499be8373969e6267031ebabc00594",
    }),
  ],
  [
    "1.12.0",
    mcpFileHashes({
      cli: "e8b0290a8fe9a1edc31d595ccc870df926bfaaafe19fb14cd4d8d47bf6194979",
      main: "fc7e2ca9f850a71a015d42f771a4c96f7ee81e21fbcdbd5e1559ccdbac800a96",
      snapshot: "21be06826da0dafaadf712b1dc689f6f07c63042a0b6ee30c4afca9a0d616963",
      notices: "79e0eeaebdc9a605a3a2a51ecfe8da1e0f68df37416e405ba96dd4376a488e64",
      page: "313ce4bfaaea85ab3c57a0bb8f4ad23c093ad33f25407170b2bef6f1654b30b8",
      thirdParty: "e1752f75684b672362dc3ae77a399407c509b76471fca08f967fc44fe2cb267b",
      patchNotice: "c490fb032360cf26141c4a8d72c6ab4587613051619aa88c346662eaaa6daee5",
    }),
  ],
]);
const REQUIRED_MCP_FILES = [
  "build/src/third_party/devtools-formatter-worker.js",
  "build/src/third_party/devtools-heap-snapshot-worker.js",
  "build/src/third_party/lighthouse-devtools-mcp-bundle.js",
  "build/src/third_party/bundled-packages.json",
];

export function isSupportedPatchedMcpVersion(version: unknown): version is string {
  return typeof version === "string" && MCP_FILE_HASHES.has(version);
}

/** The published MCP bundles contain optional UMD/BiDi imports; exact patches and assets own their artifact contract. */
export function collectPatchedMcpArtifactErrors({
  // The node-bootstrap producer checks the current runtime; frozen package
  // consumers pass their independently checked exact dependency pin.
  declaredVersion = "1.12.0",
  rootVersion,
  manifest,
  files,
  sha256,
}: {
  declaredVersion?: unknown;
  rootVersion?: unknown;
  manifest: unknown;
  files: ReadonlySet<string>;
  sha256: (file: string) => string | undefined;
}): string[] {
  let hashes =
    typeof declaredVersion === "string" ? MCP_FILE_HASHES.get(declaredVersion) : undefined;
  if (typeof declaredVersion !== "string" || !hashes) {
    return [
      `package.json dependencies.${PATCHED_MCP_NAME} must be pinned to a supported patched version`,
    ];
  }
  if (
    declaredVersion === "1.12.0" &&
    (rootVersion === "2026.11.34" || rootVersion === "2026.11.35")
  ) {
    const pins = {
      "build/src/third_party/index.js":
        "e1752f75684b672362dc3ae77a399407c509b76471fca08f967fc44fe2cb267b",
      "build/src/OPENCLAW_PATCH_NOTICE.md":
        "c490fb032360cf26141c4a8d72c6ab4587613051619aa88c346662eaaa6daee5",
      "build/src/tools/input.js":
        "7a095481e38a300e8b4688697fd94ba7eebdb0e6110d357278428d43c2e00567",
    };
    hashes = new Map([...hashes, ...Object.entries(pins)]);
  }
  const errors: string[] = [];
  if (!isRecord(manifest) || manifest.version !== declaredVersion || manifest.type !== "module") {
    errors.push(`bundled ${PATCHED_MCP_NAME} must be ESM version ${declaredVersion}`);
  }
  if (
    !isRecord(manifest) ||
    !isRecord(manifest.bin) ||
    manifest.bin[PATCHED_MCP_NAME] !== `./${PATCHED_MCP_CLI}`
  ) {
    errors.push(`bundled ${PATCHED_MCP_NAME} must expose CLI ${PATCHED_MCP_CLI}`);
  }
  for (const file of [...REQUIRED_MCP_FILES, ...hashes.keys()]) {
    if (!files.has(file)) {
      errors.push(`bundled ${PATCHED_MCP_NAME} is missing required runtime entry ${file}`);
      continue;
    }
    const expectedHash = hashes.get(file);
    if (expectedHash && sha256(file) !== expectedHash) {
      errors.push(`bundled ${PATCHED_MCP_NAME} has unpatched or changed runtime entry ${file}`);
    }
  }
  if (
    ![...files].some(
      (entry) =>
        entry.startsWith("build/src/third_party/issue-descriptions/") && entry.endsWith(".md"),
    )
  ) {
    errors.push(`bundled ${PATCHED_MCP_NAME} is missing third-party issue descriptions`);
  }
  return errors;
}
