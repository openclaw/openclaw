import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { extractFunctionBody } from "./install-ps1.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";
const SCRIPT_PATH = "scripts/install.ps1";
const source = readFileSync(SCRIPT_PATH, "utf8");
const body = (name: string) => extractFunctionBody(source, name);
it("pipes the SQLite probe through stdin instead of Windows command-line quoting", () => {
  expect(body("Check-Node")).toMatch(
    /Get-Command node -CommandType Application[^]*\$sqliteProbe \| & \$nodePath -/,
  );
});
it("rejects source targets before installing an npm package", () => {
  expect(body("Test-OpenClawSourcePackageInstallSpec")).toMatch(
    /\$normalizedTag -eq "main"[^]*\^github:openclaw\/openclaw/,
  );
  expect(body("Install-OpenClaw")).toMatch(
    /if \(Test-OpenClawSourcePackageInstallSpec[^]*?return \$false[^]*?\$installSpec =/,
  );
});
it("does not read project npmrc when choosing global install freshness args", () => {
  const rawKeyBody = body("Test-NpmConfigRawKey");
  expect(rawKeyBody).not.toContain("Get-Location");
});
it("preserves the min-release-age probe status before raw npmrc detection", () => {
  const npmInstallBody = body("Install-OpenClaw");
  const probeStatusCapture = npmInstallBody.indexOf("$minReleaseAgeStatus = $LASTEXITCODE");
  const rawKeyProbe = npmInstallBody.indexOf("Test-NpmConfigRawKey -Key");
  expect(probeStatusCapture).toBeGreaterThan(-1);
  expect(probeStatusCapture).toBeLessThan(rawKeyProbe);
  expect(npmInstallBody).toContain("} elseif ($minReleaseAgeStatus -ne 0 -or -not $minReleaseAge");
});
const harness = createScriptTestHarness();
const powershell = process.platform === "win32" ? "powershell" : "pwsh";
const powershellArgs = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass".split(" ");
const runPowerShell = (args: string[]) =>
  spawnSync(powershell, [...powershellArgs, ...args], { encoding: "utf8" });
const probe = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-Command", "exit 0"]);
const runWithPowerShell = probe.status === 0 ? it : it.skip;
runWithPowerShell("prints recovery guidance after retrying an unpublished npm version", () => {
  const define = (name: string) => `function ${name} {\n${body(name)}}`;
  const result = runPowerShell([
    "-Command",
    `$ErrorActionPreference = 'Stop'
${define("Install-OpenClaw")}
${define("Test-OpenClawSourcePackageInstallSpec")}
${define("Resolve-NpmOpenClawInstallSpec")}
${define("Write-NpmInstallFailureDetails")}
${define("Get-LatestNpmDebugLogPath")}
function Ensure-Git { return $true }
function Get-NpmCommandPath { return 'npm.cmd' }
function Get-WindowsCommandSafeDirectory { return '.' }
function Get-NpmLifecycleAllowArgument {}
function Test-NpmConfigRawKey { return $false }
function Get-NpmDebugLogRootCandidates {}
function Invoke-NpmCommand {
    param($CommandPath, $WorkingDirectory, $Arguments)
    if ($Arguments[0] -eq 'install') {
        $script:installAttempts++
        $global:LASTEXITCODE = 1
        return "npm error notarget No matching version found for $($Arguments[-1])."
    }
    $global:LASTEXITCODE = 0
    return '0'
}
$Tag = '2026.12.99'
$installAttempts = 0
$installed = Install-OpenClaw
Write-Output "Installed=$installed, attempts=$installAttempts"`,
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("Installed=False, attempts=2");
  expect(result.stdout).toContain(
    "npm error notarget No matching version found for openclaw@2026.12.99.",
  );
  expect(result.stdout).toContain(
    "If the requested version is not published, or npm cannot reach the registry, run `npm.cmd view openclaw dist-tags` and retry with latest, beta, or an exact published version:",
  );
  expect(result.stdout).toContain(
    '  powershell -c "& ([scriptblock]::Create((irm https://openclaw.ai/install.ps1))) -Tag latest"',
  );
  expect(result.stdout).not.toContain("verbose output");
});
runWithPowerShell("runs the piped installer and validates optional Node versions", () => {
  const result = runPowerShell([
    "-File",
    "test/scripts/install-ps1-entrypoint.ps1",
    "-InstallerPath",
    join(process.cwd(), SCRIPT_PATH),
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
runWithPowerShell.each(["file", "streamed"] as const)(
  "preserves handled failure and caller lifetime through the %s installer entrypoint",
  (mode) => {
    const nodePrefix = join(harness.createTempDir("openclaw-install-failure-"), "private-node");
    const scriptPath = join(process.cwd(), SCRIPT_PATH).replaceAll("'", "''");
    const result = runPowerShell(
      mode === "file"
        ? ["-File", SCRIPT_PATH, "-NodePrefix", nodePrefix, "-DryRun"]
        : [
            "-Command",
            `try {
  & ([scriptblock]::Create((Get-Content -LiteralPath '${scriptPath}' -Raw))) -NodePrefix '${nodePrefix.replaceAll("'", "''")}' -DryRun
} catch {
  if ($_.Exception.Message -ne 'OpenClaw installation failed with exit code 2.') { throw }
  Write-Output 'caught canonical failure'
}
Write-Output 'installer caller survived'`,
          ],
    );
    const output = result.stdout.replace(/\r\n/g, "\n");
    expect(result.status, result.stdout + result.stderr).toBe(mode === "file" ? 2 : 0);
    expect(result.stderr).toBe("");
    expect(output).toContain("Error: -NodePrefix and -NodeVersion require -NodeOnly.");
    expect(output.match(/Support: https:\/\/community\.openclaw\.ai\//g)).toHaveLength(1);
    if (mode === "streamed") {
      expect(output).toContain("caught canonical failure\ninstaller caller survived\n");
    }
  },
);
runWithPowerShell(
  "offers support and self-service in Windows installer help without installing",
  () => {
    const result = runPowerShell(["-File", SCRIPT_PATH, "-Help"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Support: https://community.openclaw.ai/");
    expect(result.stdout).toContain("FAQ: https://docs.openclaw.ai/help/faq");
  },
);
runWithPowerShell.each(["valid", "missing-head", "broken-gitfile", "subdirectory"])(
  "preserves real Git checkout boundaries before package setup: %s",
  (scenario) => {
    const result = runPowerShell([
      "-File",
      "test/scripts/install-git-worktree.ps1",
      "-InstallerPath",
      join(process.cwd(), SCRIPT_PATH),
      "-FixtureRoot",
      join(harness.createTempDir("openclaw-install-worktree-"), "fixture"),
      "-Scenario",
      scenario,
    ]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  },
);
const runHandoffFixture = (scenario: string) => {
  const result = runPowerShell([
    "-File",
    "test/scripts/install-ps1-handoff.ps1",
    "-InstallerPath",
    join(process.cwd(), SCRIPT_PATH),
    "-FixtureRoot",
    harness.createTempDir("openclaw-install-handoff-"),
    "-Scenario",
    scenario,
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
};
runWithPowerShell("prints a manual setup command after batch process creation fails", () => {
  runHandoffFixture("failure");
});
const runWithWindowsPowerShell = process.platform === "win32" ? runWithPowerShell : it.skip;
runWithWindowsPowerShell(
  "executes a batch shim in a literal special-character path and preserves its exit status",
  () => {
    runHandoffFixture("launch");
  },
);
runWithWindowsPowerShell("resolves drive-root and linked Git checkout paths without Node", () => {
  const define = (name: string) => `function ${name} {\n${body(name)}}`;
  const root = harness.createTempDir("openclaw-install-path-");
  const physical = join(root, "physical");
  const result = runPowerShell([
    "-Command",
    `$ErrorActionPreference = 'Stop'
${define("Resolve-PhysicalDirectoryPath")}
${define("Resolve-GitCheckoutPath")}
$env:PATH = "$env:SystemRoot\\System32;$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0"
if (Get-Command node -ErrorAction SilentlyContinue) { throw 'Node must be absent' }
$physical = '${physical.replaceAll("'", "''")}'
$alias = Join-Path '${root.replaceAll("'", "''")}' 'alias [checkout]'
$null = New-Item -ItemType Directory -Path (Join-Path $physical 'nested')
$null = New-Item -ItemType Junction -Path $alias -Target $physical
Resolve-GitCheckoutPath -RepoDir "$env:SystemDrive\\openclaw-drive-root-checkout"
Resolve-GitCheckoutPath -RepoDir (Join-Path $alias 'nested\\checkout')
Resolve-GitCheckoutPath -RepoDir $alias`,
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const [driveRoot, nested, linked] = result.stdout.trim().toLowerCase().split(/\r?\n/);
  expect(driveRoot).toMatch(/^[A-Za-z]:\\openclaw-drive-root-checkout$/);
  expect(nested).toBe(join(physical, "nested", "checkout").toLowerCase());
  expect(linked).toBe(physical.toLowerCase());
});
runWithPowerShell.each([
  { name: "Restricted", policy: "Restricted", shown: true },
  { name: "AllSigned", policy: "AllSigned", shown: true },
  { name: "RemoteSigned", policy: "RemoteSigned", shown: false },
  { name: "no script", files: ["openclaw.cmd"], shown: false },
  { name: "no CMD launcher", files: ["openclaw.ps1"], shown: false },
  { name: "alias to the CMD launcher", alias: "openclaw.cmd", shown: false },
  { name: "alias to the script", alias: "openclaw.ps1", shown: true },
  { name: "function", setup: "function openclaw { }", shown: false },
])(
  "points to openclaw.cmd only when 'openclaw' runs a script the policy may block: $name",
  ({ policy = "Restricted", files = ["openclaw.ps1", "openclaw.cmd"], alias, setup, shown }) => {
    const bin = harness.createTempDir("openclaw-install-policy-");
    for (const file of files) {
      writeFileSync(join(bin, file), "", { mode: 0o755 });
    }
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const result = runPowerShell([
      "-Command",
      `$ErrorActionPreference = 'Stop'
function Get-ExecutionPolicy { '${policy}' }
function Write-ExecutionPolicyHint {
${body("Write-ExecutionPolicyHint")}}
$env:PATH = ${quote(bin)}
${alias ? `Set-Alias openclaw ${quote(join(bin, alias))}` : (setup ?? "")}
Write-ExecutionPolicyHint`,
    ]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.includes("use openclaw.cmd instead")).toBe(shown);
  },
);
it("prints the openclaw.cmd note after the final install message", () => {
  const main = body("Main");
  const note = main.lastIndexOf("Write-ExecutionPolicyHint");
  expect(note).toBeGreaterThan(main.indexOf('Write-Host "Upgrade complete."'));
  expect(note).toBeGreaterThan(main.lastIndexOf("Invoke-InteractiveOpenClawCommand onboard"));
});
runWithPowerShell("replaces an existing command wrapper when reinstalling", () => {
  const define = (name: string) => `function ${name} {\n${body(name)}}`;
  const wrapper = join(harness.createTempDir("openclaw-install-wrapper-"), "openclaw.cmd");
  const result = runPowerShell([
    "-Command",
    `$ErrorActionPreference = 'Stop'
${define("Publish-TextFileAtomically")}
$path = '${wrapper.replaceAll("'", "''")}'
Set-Content -LiteralPath $path -Value 'previous wrapper'
Publish-TextFileAtomically -Path $path -Contents 'current wrapper'
Get-Content -LiteralPath $path`,
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("current wrapper");
});
runWithPowerShell("restores a conflicted pull before continuing a Git install", () => {
  const result = runPowerShell([
    "-File",
    "test/scripts/install-git-pull.ps1",
    "-InstallerPath",
    join(process.cwd(), SCRIPT_PATH),
    "-FixtureRoot",
    join(harness.createTempDir("openclaw-install-pull-"), "fixture"),
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
