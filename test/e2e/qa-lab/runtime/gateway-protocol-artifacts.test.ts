import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProtocolSchemaDocument } from "../../../../scripts/lib/protocol-schema-document.mts";
import {
  assertPublishedProtocolSchema,
  buildInstalledProtocolInspectionScript,
  parseGatewayProtocolArtifactOptions,
  withPreservedPackageOutputs,
} from "./gateway-protocol-artifacts.js";

describe("Gateway protocol artifact producer", () => {
  it("parses one artifact directory", () => {
    expect(
      parseGatewayProtocolArtifactOptions(["--artifact-base", ".artifacts/protocol"], "/repo"),
    ).toEqual({
      artifactBase: "/repo/.artifacts/protocol",
      repoRoot: "/repo",
    });
    expect(() => parseGatewayProtocolArtifactOptions([])).toThrow("--artifact-base is required");
    expect(() =>
      parseGatewayProtocolArtifactOptions(["--artifact-base", "one", "--artifact-base", "two"]),
    ).toThrow("--artifact-base was provided more than once");
  });

  it("requires the published schema and built registry to match canonical definitions", () => {
    const definitions = {
      ConnectParams: { type: "object" },
      EventFrame: { type: "object" },
      RequestFrame: { type: "object" },
      ResponseFrame: { type: "object" },
    };
    const canonical = buildProtocolSchemaDocument({
      methods: [{ name: "health", scope: "operator.read", since: "2026.7" }],
      schemas: definitions,
    });

    expect(() =>
      assertPublishedProtocolSchema({
        builtSchemas: definitions,
        canonical,
        published: canonical,
      }),
    ).not.toThrow();
    expect(() =>
      assertPublishedProtocolSchema({
        builtSchemas: definitions,
        canonical,
        published: {
          ...canonical,
          definitions: {
            ...definitions,
            EventFrame: { type: "string" },
          },
        },
      }),
    ).toThrow("published protocol.schema.json differs");
  });

  it("loads installed artifacts through their public package specifiers", () => {
    const script = buildInstalledProtocolInspectionScript();

    expect(script).toContain('from "@openclaw/gateway-protocol"');
    expect(script).toContain('from "@openclaw/gateway-protocol/schema"');
    expect(script).not.toContain("dist/index.mjs");
    expect(script).not.toContain("dist/schema.mjs");
  });
});

describe("protocol package output preservation", () => {
  it.each([true, false])(
    "restores originals when backup fails: %s or packing throws",
    async (failBackup) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "protocol-test-"));
      const pkg = path.join(root, "packages", "gateway-protocol");
      const dist = path.join(pkg, "dist");
      const schema = path.join(pkg, "protocol.schema.json");
      const rename = fs.rename;
      const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (from === schema && failBackup) {
          throw new Error("backup failed");
        }
        return rename(from, to);
      });
      try {
        await fs.mkdir(dist, { recursive: true });
        await fs.writeFile(path.join(dist, "original"), "old");
        await fs.writeFile(schema, "original schema");
        await expect(
          withPreservedPackageOutputs(root, async () => {
            await fs.mkdir(dist);
            await fs.writeFile(schema, "replacement");
            throw new Error("pack failed");
          }),
        ).rejects.toThrow(failBackup ? "backup failed" : "pack failed");
        expect(await fs.readFile(schema, "utf8")).toBe("original schema");
        expect(await fs.readFile(path.join(dist, "original"), "utf8")).toBe("old");
        expect(path.dirname(path.dirname(String(spy.mock.calls[0]?.[1])))).toBe(pkg);
        expect((await fs.readdir(pkg)).toSorted()).toEqual(["dist", "protocol.schema.json"]);
      } finally {
        spy.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});
