import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { root } from "openclaw/plugin-sdk/file-access-runtime";
import packageManifest from "../package.json" with { type: "json" };

export type BeamNativeRelease = {
  version: string;
  protocol: number;
  platforms: Readonly<Record<string, { executableBytes: number; executableSha256: string }>>;
};

const installed: typeof packageManifest & { beamNativeRelease?: BeamNativeRelease } =
  packageManifest;

export function createBeamExecutableResolver(
  pluginRoot: string,
  options: {
    release?: BeamNativeRelease;
    platform?: NodeJS.Platform;
    arch?: string;
  } = {},
): () => Promise<string> {
  let verified: Promise<string> | undefined;
  async function resolve() {
    const release = options.release ?? installed.beamNativeRelease;
    const platform = options.platform ?? process.platform;
    const target = `${platform}-${options.arch ?? process.arch}`;
    if (!release || release.protocol !== 1) {
      throw new Error(
        "This OpenClaw build does not include a compatible Beam cleaner. Install a distribution with native Beam support to mirror sessions.",
      );
    }
    const pin = release.platforms[target];
    if (!pin) {
      throw new Error(
        `Beam outbound cleaning is unavailable on ${target}. Use Beam on a supported sender.`,
      );
    }
    try {
      const manifest = createRequire(path.join(pluginRoot, "package.json")).resolve(
        `@openclaw/beam-clean-${target}/package.json`,
      );
      const packageRoot = await root(path.dirname(manifest));
      const filename = platform === "win32" ? "beam-clean.exe" : "beam-clean";
      const { buffer, realPath } = await packageRoot.read(`bin/${filename}`, {
        hardlinks: "allow",
        symlinks: "reject",
        maxBytes: pin.executableBytes,
      });
      if (
        buffer.length !== pin.executableBytes ||
        createHash("sha256").update(buffer).digest("hex") !== pin.executableSha256
      ) {
        throw new Error("Native Beam cleaner checksum mismatch");
      }
      await access(realPath, constants.X_OK);
      return realPath;
    } catch (cause) {
      throw new Error(
        `The Beam ${release.version} cleaner package @openclaw/beam-clean-${target} is missing or failed verification. Reinstall OpenClaw to restore outbound mirroring.`,
        { cause },
      );
    }
  }
  return () => (verified ??= resolve());
}
