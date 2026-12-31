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
  it("preserves typed identifiers and required nullable scalar properties", async () => {
    const output = await generateNativeProtocol(root, "swift");
    assertNativeProtocolContract("swift", output);
    const swift = output["GatewayModels.swift"];
    if (typeof swift !== "string") {
      throw new Error("Missing generated Swift model output");
    }
    expect(swift).not.toContain("UserBackgroundAssetId");
    const add = swift
      .split("public struct CronDeclarativeAddResult: Codable, Sendable {")[1]
      ?.split("\n}")[0];
    expect(add).toContain("public let job: CronJob\n");
    expect(add).toContain("        job: CronJob,\n");
    const job = swift.split("public struct CronJob: Codable, Sendable {")[1]?.split("\n}")[0];
    expect(job).toContain("public let canaccepttransfer: Bool?\n");
    expect(job).toContain("        canaccepttransfer: Bool? = nil");
    expect(job).toContain("public let transferblockedbysuspension: Bool?\n");
    expect(job).toContain("        transferblockedbysuspension: Bool? = nil");
    expect(job).toContain('case transferblockedbysuspension = "transferBlockedBySuspension"');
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
    fs.appendFileSync(
      path.join(fixture, "packages/gateway-protocol/src/schema/sessions-title.ts"),
      `
export const RequiredNullableScalarsFixtureSchema = closedObject({
  text: Type.Union([Type.String(), Type.Null()], { type: ["string", "null"] }),
  count: Type.Union([Type.Integer(), Type.Null()]),
  decimal: Type.Union([Type.Number(), Type.Null()]),
  enabled: Type.Union([Type.Boolean(), Type.Null()]),
  plainCount: Type.Integer(),
  optionalCount: Type.Optional(Type.Integer()),
  optionalNullableCount: Type.Optional(Type.Union([Type.Integer(), Type.Null()], { type: ["integer", "null"] })),
  optionalText: Type.Optional(Type.Union([Type.String(), Type.Null()], { type: ["string", "null"] })),
  opaque: Type.Union([Type.String(), Type.Number(), Type.Null()]),
});
`,
    );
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
    const scalarFixture = swift
      .split("public struct RequiredNullableScalarsFixture:")[1]
      ?.split("\npublic ")[0];
    expect(scalarFixture).toBeDefined();
    for (const [property, type] of [
      ["text", "String"],
      ["count", "Int64"],
      ["decimal", "Double"],
      ["enabled", "Bool"],
    ]) {
      expect(scalarFixture).toContain(`public let ${property}: ${type}?`);
      expect(scalarFixture).toContain(`container.decode(${type}?.self, forKey: .${property})`);
      expect(scalarFixture).toContain(`container.encode(${property}, forKey: .${property})`);
    }
    expect(scalarFixture).toContain("public let plaincount: Int\n");
    expect(scalarFixture).toContain("container.decode(Int.self, forKey: .plaincount)");
    for (const property of ["optionalcount", "optionalnullablecount"]) {
      expect(scalarFixture).toContain(`public let ${property}: Int?`);
      expect(scalarFixture).toContain(`container.decodeIfPresent(Int.self, forKey: .${property})`);
      expect(scalarFixture).toContain(
        `container.encodeIfPresent(${property}, forKey: .${property})`,
      );
    }
    expect(scalarFixture).toContain("public let optionaltext: String?");
    expect(scalarFixture).toContain(
      "container.decodeIfPresent(String.self, forKey: .optionaltext)",
    );
    expect(scalarFixture).toContain(
      "container.encodeIfPresent(optionaltext, forKey: .optionaltext)",
    );
    expect(scalarFixture).toContain("public let opaque: AnyCodable");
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
