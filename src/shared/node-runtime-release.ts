export const NODE_RUNTIME_VERSION = "24.24.0";
export const NODE_RUNTIME_LICENSE_SHA256 =
  "0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b";

export const LINUX_NODE_RUNTIME_TARGETS = {
  x64: {
    archiveSha256: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    executableSha256: "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f",
    executableBytes: 126_954_960,
  },
  arm64: {
    archiveSha256: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
    executableSha256: "b8f5804352b9aa4f85b08680b5f0f9d98b3fa1f8962ba6666b81bc9d4e1bc04d",
    executableBytes: 123_456_600,
  },
} as const;

export type LinuxNodeRuntimeArch = keyof typeof LINUX_NODE_RUNTIME_TARGETS;
