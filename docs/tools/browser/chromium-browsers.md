---
summary: "Pick the Chromium-based browser OpenClaw launches: executablePath, auto-detection locations, and Ardia on Linux"
read_when:
  - You want OpenClaw to launch Brave, Edge, or another Chromium browser
  - Browser auto-detection picks the wrong binary or finds none
title: "Chromium browsers"
sidebarTitle: "Chromium browsers"
---

## Use Brave or another Chromium-based browser

If your **system default** browser is Chromium-based (Chrome, Brave, Edge),
OpenClaw uses it automatically. Set `executablePath` globally or per profile to
choose another. Paths accept `~` for your home directory:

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
  `~/.cache/ms-playwright`). `PLAYWRIGHT_BROWSERS_PATH=0` selects the installed
  Playwright package's `.local-browsers` directory.
- Windows: common install locations.

`executablePath` only affects browsers that OpenClaw launches, not
`existing-session` or remote CDP profiles.

### Try Ardia on Linux

[Ardia](https://ardia.dev/) can run in an opt-in managed profile on Linux x86-64.
Install Ardia's native Linux package on the Gateway host, then add a profile
with a free CDP port. The example uses the path from the `.deb` package. The
profile has its own data directory and does not use your signed-in Ardia session.

```bash
openclaw config set browser.profiles.ardia '{"cdpPort":18802,"executablePath":"/usr/bin/ardia","headless":false}' --strict-json --merge
openclaw browser --browser-profile ardia start
openclaw browser --browser-profile ardia open https://example.com
```

This headed profile needs a display. If clicks time out even though the element
is in the snapshot, the new tab may have a zero-size viewport. Replace `TAB_ID`
with the ID returned by `open`, resize, then retry:

```bash
openclaw browser --browser-profile ardia resize 1280 720 --target-id TAB_ID
```

For an unattended headless profile, use the default managed Chromium browser.

## Related

- [Browser configuration](/tools/browser/configuration)
- [Browser](/tools/browser)
