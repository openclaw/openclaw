import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildChromeMcpSessionCacheKey, normalizeChromeMcpOptions } from "./chrome-mcp-options.js";

describe("Chrome MCP profile options", () => {
  beforeEach(() => {
    for (const name of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(name, undefined);
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "custom-chrome-mcp"])(
    "preserves explicit endpoint staging roots for launcher %s without changing automatic attach",
    (mcpCommand) => {
      const temp = {
        TMPDIR: "/configured/tmp",
        TMP: "/configured/alternate",
        TEMP: "/configured/temp",
      };
      for (const [name, value] of Object.entries(temp)) {
        vi.stubEnv(name, value);
      }
      const explicit = normalizeChromeMcpOptions({
        mcpCommand,
        mcpArgs: ["--browserUrl", "http://127.0.0.1:9222"],
      });
      expect(explicit.env).toMatchObject(temp);
      expect(explicit.args).not.toContain("--filesystemRoot");
      const key = () =>
        buildChromeMcpSessionCacheKey(
          "user",
          normalizeChromeMcpOptions({ mcpCommand, cdpUrl: "http://127.0.0.1:9222" }),
        );
      const originalKey = key();
      vi.stubEnv("TMPDIR", "/configured/other-root");
      expect(key()).not.toBe(originalKey);
      vi.stubEnv("TMPDIR", temp.TMPDIR);
      expect(key()).toBe(originalKey);
      const automatic = normalizeChromeMcpOptions({ mcpCommand });
      expect(automatic.env).toEqual(
        mcpCommand ? undefined : { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
      );
    },
  );
  it.each([
    {
      mcpCommand: undefined,
      cdpUrl: "http://127.0.0.1:9222",
      flag: "--browserUrl",
      other: "--wsEndpoint",
    },
    {
      mcpCommand: "npx",
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      flag: "--wsEndpoint",
      other: "--browserUrl",
    },
  ])(
    "launches the packaged Chrome MCP on the current runtime with $flag and command $mcpCommand",
    ({ mcpCommand, cdpUrl, flag, other }) => {
      const { command, args, env } = normalizeChromeMcpOptions({
        cdpUrl,
        mcpCommand,
      });

      expect(command).toBe(process.execPath);
      expect(env).toEqual({ CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" });
      expect(args[0]).toMatch(
        /[/\\]chrome-devtools-mcp[/\\]build[/\\]src[/\\]bin[/\\]chrome-devtools-mcp\.js$/,
      );
      expect(args[1]).toBe("--experimentalVision");
      expect(args).toContain(flag);
      expect(args).toContain(cdpUrl);
      expect(args).not.toContain(other);
    },
  );

  it("keeps endpoint-looking arguments after -- positional", () => {
    const cdpUrl = "https://configured.example";
    const positionalArgs = ["--browserUrl", "https://positional.example"];
    const { args, browserUrl } = normalizeChromeMcpOptions({
      cdpUrl,
      mcpArgs: ["--", ...positionalArgs],
    });

    expect(browserUrl).toBe(cdpUrl);
    expect(args.slice(0, args.indexOf("--"))).toContain(cdpUrl);
    expect(args.slice(args.indexOf("--") + 1)).toEqual(positionalArgs);
  });

  it.each([["--autoConnect=false"], ["--auto-connect", "false"], ["--no-auto-connect"]])(
    "does not substitute cdpUrl for the explicit local connection choice %s",
    (...mcpArgs) => {
      const cdpUrl = "https://configured.example";
      const { args, browserUrl } = normalizeChromeMcpOptions({ cdpUrl, mcpArgs });

      expect(browserUrl).toBeUndefined();
      expect(args).not.toContain(cdpUrl);
      expect(args.slice(-mcpArgs.length)).toEqual(mcpArgs);
    },
  );

  it("preserves unrelated custom command arguments verbatim", () => {
    const mcpArgs = [
      "--headless=false",
      "--user-data-dir",
      "/tmp/chrome profile",
      "--chrome-arg=--disable-features=One,Two",
    ];
    const options = normalizeChromeMcpOptions({ mcpCommand: "custom-chrome-mcp", mcpArgs });

    expect(options.command).toBe("custom-chrome-mcp");
    expect(options.env).toBeUndefined();
    expect(options.args).toEqual([
      "--autoConnect",
      "--no-usage-statistics",
      "--experimentalStructuredContent",
      "--experimental-page-id-routing",
      ...mcpArgs,
    ]);
  });
});
