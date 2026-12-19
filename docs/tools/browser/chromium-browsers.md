---
summary: "Pick the Chromium-based browser OpenClaw launches: executablePath, auto-detection locations, and Ardia on Linux"
read_when:
  - You want OpenClaw to launch Brave, Edge, or another Chromium browser
  - Browser auto-detection picks the wrong binary or finds none
title: "Chromium browsers"
sidebarTitle: "Chromium browsers"
---

## Use Brave or another Chromium-based browser

If your **system default** browser is Chromium-based (Chrome/Brave/Edge/etc),
OpenClaw uses it automatically. Set `browser.executablePath` to override
auto-detection. Top-level and per-profile `executablePath` values accept `~`
for your OS home directory:

```bash
openclaw config set browser.executablePath "/usr/bin/google-chrome"
openclaw config set browser.profiles.work '{"cdpPort":18801,"executablePath":"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}' --strict-json --merge
```

Or set it in config, per platform:

<Tabs>
  <Tab title="macOS">
```json5
{
  browser: {
    executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  },
}
```
  </Tab>
  <Tab title="Windows">
```json5
{
  browser: {
    executablePath: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  },
}
```
  </Tab>
  <Tab title="Linux">
```json5
{
  browser: {
    executablePath: "/usr/bin/brave-browser",
  },
}
```
  </Tab>
</Tabs>

<a id="browser-selection" />
Without `executablePath`, OpenClaw checks these locations:

- macOS: `/Applications` and `~/Applications`.
- Linux: common Chrome/Brave/Edge/Chromium locations under `/usr/bin`,
  `/snap/bin`, `/opt/google`, `/opt/brave.com`, `/usr/lib/chromium`, and
  `/usr/lib/chromium-browser`, plus Playwright-managed Chromium under
  `PLAYWRIGHT_BROWSERS_PATH` or `$XDG_CACHE_HOME/ms-playwright` (defaults to
  `~/.cache/ms-playwright` when `XDG_CACHE_HOME` is unset or empty). Cache paths
  follow Playwright's environment precedence, including npm configuration
  aliases; relative paths resolve from `INIT_CWD` or the current working
  directory. `PLAYWRIGHT_BROWSERS_PATH=0` selects the installed Playwright
  package's `.local-browsers` directory.
- Windows: common install locations.

Per-profile `executablePath` only affects local managed profiles that OpenClaw
launches. `existing-session` profiles attach to an already-running browser
instead, and remote CDP profiles use the browser behind `cdpUrl`.

### Try Ardia on Linux

[Ardia](https://ardia.dev/) can run in an opt-in managed profile on Linux x86-64.
Install Ardia's native Linux package on the Gateway host, then add a profile
using a free CDP port. The example uses the executable from the `.deb` package.
It starts a separate browser data directory, not your signed-in Ardia session,
and leaves your default OpenClaw profile unchanged.

```bash
openclaw config set browser.profiles.ardia '{"cdpPort":18802,"executablePath":"/usr/bin/ardia","headless":false}' --strict-json --merge
openclaw browser --browser-profile ardia start
openclaw browser --browser-profile ardia open https://example.com
```

The headed profile needs a display. In testing with Ardia 0.2.49 on Linux, a new
tab could open with a zero-size viewport. If clicks time out even though the
element is in the snapshot, replace `TAB_ID` with the ID returned by `open`
and resize before retrying:

```bash
openclaw browser --browser-profile ardia resize 1280 720 --target-id TAB_ID
```

This uses OpenClaw's Chromium control path, not Ardia's native `ardia browse`
command. The workaround was verified in headed mode only; if you need an
unattended headless profile, use the default managed Chromium browser.

## Related

- [Browser configuration](/tools/browser/configuration)
- [Browser](/tools/browser)
