import { expect, it } from "vitest";
import { useMockHttp } from "../test-utils/mock-http.js";
import { resolveTarget } from "./target.js";

const http = useMockHttp();

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ", "latest"])(
  "refuses registry version %s before it becomes a package spec",
  async (version) => {
    http.intercept({
      url: "https://registry.npmjs.org/openclaw/latest",
      reply: { json: { version, engines: { node: ">=24" } } },
    });
    await expect(resolveTarget({ kind: "package", channel: "stable" })).rejects.toThrow(
      "package registry returned an invalid version",
    );
  },
);

it.each(["2026.12.3", "2026.12.3-beta.1", "2026.12.3+build.1"])(
  "pins legitimate registry version %s",
  async (version) => {
    http.intercept({
      url: "https://registry.npmjs.org/openclaw/preview",
      reply: { json: { version, engines: { node: ">=24" } } },
    });
    await expect(
      resolveTarget({ kind: "package", channel: "stable", tag: "preview" }),
    ).resolves.toMatchObject({ kind: "package", spec: `openclaw@${version}`, version });
  },
);
