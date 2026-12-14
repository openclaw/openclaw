import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNativeProtocolContract,
  generateNativeProtocol,
} from "../../packages/gateway-protocol/scripts/native-codegen.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const root = path.resolve(import.meta.dirname, "../..");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("native protocol build artifacts", () => {
  it("keeps background and Talk identifiers as strings rather than undeclared native models", async () => {
    const output = await generateNativeProtocol(root, "swift");
    assertNativeProtocolContract("swift", output);
    const swift = output["GatewayModels.swift"];
    expect(swift).not.toContain("UserBackgroundAssetId");
    expect(swift).toContain("public enum TemplateSkillAcknowledgement: Codable, Sendable");
    expect(swift).toContain("public let acknowledgeskillwarnings: [TemplateSkillAcknowledgement]?");
    expect(swift).toContain(
      "public struct UserBackgroundAsset: Codable, Sendable {\n    public let assetid: String",
    );
    expect(swift).toContain(
      "public struct TalkClientCloseParams: Codable, Sendable {\n    public let sessionkey: String\n    public let voicesessionid: String",
    );
    const nullableScalars = [
      ...swift.matchAll(
        /public struct (\w+): Codable, Sendable \{([\s\S]*?)(?=\npublic (?:struct|enum)|$)/g,
      ),
    ]
      .flatMap(([, model, body]) => {
        if (body === undefined) {
          throw new Error("Missing generated Swift model body");
        }
        return [...body.matchAll(/self\.(\w+) = try container\.decode\((\w+)\?\.self/g)].map(
          ([, property, type]) => `${model}.${property}: ${type}?`,
        );
      })
      .toSorted();
    expect(nullableScalars).toEqual(
      expect.arrayContaining([
        "ProgressCardChangedEvent.revision: Double?",
        "SessionsTitlePrepareResult.title: String?",
        "UpdateRunRecord.confirmedatms: Int64?",
        "UpdateRunResult.runid: String?",
      ]),
    );
    expect(nullableScalars.some((field) => field.endsWith(": Int?"))).toBe(false);
    console.info("Generated required nullable Swift scalars:", JSON.stringify(nullableScalars));
    const updateRunResult = swift
      .split("public struct UpdateRunResult: Codable, Sendable {")[1]
      ?.split("\npublic ")[0];
    expect(updateRunResult).toBeDefined();
    expect(updateRunResult).toContain("public let runid: String?");
    expect(updateRunResult).toContain("        runid: String?,\n");
    expect(updateRunResult).toContain(
      "self.runid = try container.decode(String?.self, forKey: .runid)",
    );
    expect(updateRunResult).toContain("try container.encode(runid, forKey: .runid)");
  });

  it("generates through a symlink, skips unchanged outputs, recovers deletion, and invalidates schema changes", () => {
    const fixture = tempDirs.make("native-protocol-source-");
    const { directories, files } = JSON.parse(
      fs.readFileSync(path.join(root, "scripts/native-protocol-inputs.json"), "utf8"),
    ) as { directories: string[]; files: string[] };
    for (const relativePath of [...directories, ...files]) {
      const destination = path.join(fixture, relativePath);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(path.join(root, relativePath), destination, { recursive: true });
    }
    fs.symlinkSync(path.join(root, "node_modules"), path.join(fixture, "node_modules"), "junction");
    const alias = path.join(tempDirs.make("native-protocol-entry-"), "source");
    fs.symlinkSync(fixture, alias, "junction");
    const generate = (check = false) =>
      execFileSync(
        process.execPath,
        [path.join(alias, "scripts/prepare-native-protocol.mjs"), ...(check ? ["--check"] : [])],
        { cwd: fixture, encoding: "utf8" },
      );
    const swiftPath = path.join(
      fixture,
      "apps/shared/OpenClawKit/.build/protocol/GatewayModels.swift",
    );
    const kotlinPath = path.join(
      fixture,
      "apps/android/app/build/generated/openclaw-protocol/ai/openclaw/app/gateway/GatewayProtocol.kt",
    );
    expect(generate(true)).toContain("contract and determinism checked");
    const swift = fs.readFileSync(swiftPath, "utf8");
    const kotlin = fs.readFileSync(kotlinPath, "utf8");
    expect(() =>
      assertNativeProtocolContract("swift", {
        "GatewayModels.swift": swift.replace(
          "public struct RequestFrame:",
          "public struct MissingFrame:",
        ),
      }),
    ).toThrow("Missing Swift model for ProtocolSchemas.RequestFrame");
    expect(() =>
      assertNativeProtocolContract("kotlin", {
        "ai/openclaw/app/gateway/GatewayProtocol.kt": kotlin.replace(
          /GATEWAY_PROTOCOL_VERSION = \d+/,
          "GATEWAY_PROTOCOL_VERSION = 999",
        ),
      }),
    ).toThrow("differs from the protocol version source");

    fs.utimesSync(swiftPath, 1, 1);
    expect(generate()).toBe("");
    expect(fs.statSync(swiftPath).mtimeMs).toBe(1000);
    fs.unlinkSync(swiftPath);
    generate();
    expect(fs.readFileSync(swiftPath, "utf8")).toBe(swift);

    const versionPath = path.join(fixture, "packages/gateway-protocol/src/version.ts");
    fs.writeFileSync(
      versionPath,
      fs
        .readFileSync(versionPath, "utf8")
        .replace(/PROTOCOL_VERSION = \d+/, "PROTOCOL_VERSION = 777"),
    );
    generate();
    expect(fs.readFileSync(swiftPath, "utf8")).toContain("GATEWAY_PROTOCOL_VERSION = 777");
    expect(fs.readFileSync(kotlinPath, "utf8")).toContain("GATEWAY_PROTOCOL_VERSION = 777");
  });
});
