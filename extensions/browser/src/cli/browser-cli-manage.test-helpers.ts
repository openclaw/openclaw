import type { Command } from "commander";
import { mockBrowserGateway } from "./browser-cli.test-support.js";

const gatewayMock = mockBrowserGateway();
gatewayMock.mockImplementation(async (_method, _opts, request) =>
  request.path === "/"
    ? {
        enabled: true,
        running: true,
        pid: 1,
        cdpPort: 18800,
        chosenBrowser: "chrome",
        userDataDir: "/tmp/openclaw",
        color: "blue",
        headless: true,
        attachOnly: false,
      }
    : {},
);

const { createBrowserProgram, mockBrowserCliRuntime } =
  await import("./browser-cli.test-support.js");
mockBrowserCliRuntime();

const { registerBrowserManageCommands } = await import("./browser-cli-manage.js");

export function createBrowserManageProgram(params?: { withParentTimeout?: boolean }): Command {
  const { program, browser, parentOpts } = createBrowserProgram();
  if (params?.withParentTimeout) {
    browser.option("--timeout <ms>", "Timeout in ms", "30000");
  }
  registerBrowserManageCommands(browser, parentOpts);
  return program;
}

export function getBrowserManageGatewayMock() {
  return gatewayMock;
}

export function findBrowserManageCall(path: string) {
  return gatewayMock.mock.calls.find((call) => call[2].path === path);
}
