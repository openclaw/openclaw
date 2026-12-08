$ErrorActionPreference = "Stop"
if ($env:HOSTED_RUNNER -ne "github-hosted" -or $env:RUNNER_OS -ne "Windows") { throw "Expected a GitHub-hosted Windows runner" }
$base = (git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $base -cne $env:EXPECTED_BASE) { throw "Unexpected baseline revision: $base" }
$runtime = (node -p "process.platform + String.fromCharCode(32) + process.version").Trim()
if ($LASTEXITCODE -ne 0 -or $runtime -cne "win32 v24.22.1") { throw "Unexpected runtime: $runtime" }
$proof = $env:EVIDENCE_DIR
New-Item -ItemType Directory -Path $proof | Out-Null
$file = "src/gateway/gateway-cron-process-identity.windows.test.ts"
$mainLog = Join-Path $proof "main.txt"
$headLog = Join-Path $proof "head.txt"
@("BASE=$base", "RUNTIME=$runtime", "CONTROLLER_FILE=$PSCommandPath", "COMMAND=node scripts/test-projects.mts $file --maxWorkers=1", "SOURCE_SHA256=$((Get-FileHash $file -Algorithm SHA256).Hash)") | Set-Content (Join-Path $proof "identity.txt")
"BASE=$base`nRUNTIME=$runtime`n=== CURRENT MAIN ===" | Set-Content $mainLog
$ErrorActionPreference = "Continue"
& node scripts/test-projects.mts $file --maxWorkers=1 2>&1 | Tee-Object -FilePath $mainLog -Append
$mainExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
"MAIN_EXIT=$mainExit" | Tee-Object -FilePath $mainLog -Append
if ($mainExit -eq 0) { throw "Baseline passed; no fixture edit applied" }
if (-not ((Get-Content $mainLog -Raw).Contains("The automation has no effective agent for its authenticated source."))) { throw "Baseline failed for another reason; no fixture edit applied" }
$source = [IO.File]::ReadAllText((Join-Path (Get-Location) $file))
$newline = if ($source.Contains("`r`n")) { "`r`n" } else { "`n" }
$needle = "          verifyCleanup," + $newline + "          env: {"
$replacement = "          verifyCleanup," + $newline + "          config: { agents: { entries: { main: {} } } }," + $newline + "          env: {"
if ([regex]::Matches($source, [regex]::Escape($needle)).Count -ne 1) { throw "Expected exactly one fixture setup anchor" }
[IO.File]::WriteAllText((Join-Path (Get-Location) $file), $source.Replace($needle, $replacement), [Text.UTF8Encoding]::new($false))
git diff --check
if ($LASTEXITCODE -ne 0) { throw "Fixture patch failed whitespace validation" }
git diff -- $file | Tee-Object -FilePath (Join-Path $proof "fixture.patch.txt")
$candidateHash = (Get-FileHash $file -Algorithm SHA256).Hash
"BASE=$base`nRUNTIME=$runtime`nCANDIDATE_SHA256=$candidateHash`n=== CANDIDATE ===" | Set-Content $headLog
$ErrorActionPreference = "Continue"
& node scripts/test-projects.mts $file --maxWorkers=1 2>&1 | Tee-Object -FilePath $headLog -Append
$headExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
"HEAD_EXIT=$headExit" | Tee-Object -FilePath $headLog -Append
@{ base = $base; runtime = $runtime; mainExit = $mainExit; headExit = $headExit; candidateFileSha256 = $candidateHash; cleanup = "GitHub-hosted runner teardown" } | ConvertTo-Json | Set-Content (Join-Path $proof "result.json")
exit $headExit
