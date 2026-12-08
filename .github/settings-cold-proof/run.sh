#!/bin/bash
set -euo pipefail
source scripts/lib/swift-toolchain.sh
sim=$(select_ios_test_simulator)
mkdir -p proof-results
trap 'xcrun simctl shutdown "$sim" >/dev/null 2>&1 || true' EXIT
xcrun simctl bootstatus "$sim" -b
pnpm --silent ios:gen
git diff -- apps/ios/Tests/SettingsHubTests.swift apps/ios/Sources/Web/AuthenticatedControlUIWebView.swift > proof-results/instrumentation.diff
D="$PWD/apps/ios/build/ColdProofDerivedData"
python3 scripts/ci-xcodebuild.py -project apps/ios/OpenClaw.xcodeproj -scheme OpenClaw -configuration Debug -destination "platform=iOS Simulator,id=$sim" -derivedDataPath "$D" -clonedSourcePackagesDirPath "$PWD/apps/ios/build/SourcePackages" -only-testing:OpenClawTests/SettingsHubTests -only-testing:OpenClawTests/SettingsHubDashboardErrorTests -only-testing:OpenClawTests/IsolatedDashboardColdControl build-for-testing > proof-results/build.log 2>&1 || { grep -E ': error:|error: ' proof-results/build.log | tail -35; exit 1; }
plan=$(find "$D/Build/Products" -name '*.xctestrun' | head -1)
test -f "$plan"
cell() {
  local mode=$1 expect=$2; shift 2
  local target="$(dirname "$plan")/proof-$mode.xctestrun" bundle="$PWD/proof-results/$mode.xcresult" log="$PWD/proof-results/$mode.log" rc=0 monitor=
  python3 - "$plan" "$target" "$mode" <<'PY'
import sys,plistlib
src,dst,mode=sys.argv[1:]; p=plistlib.load(open(src,'rb')); n=0
def walk(x):
 global n
 if isinstance(x,list):
  for y in x:walk(y)
 elif isinstance(x,dict):
  if 'TestBundlePath' in x:
   x.setdefault('EnvironmentVariables',{})['DASHBOARD_PROOF_MODE']=mode; n+=1
  else:
   for y in list(x.values()):walk(y)
walk(p);assert n>0;plistlib.dump(p,open(dst,'wb'))
PY
  if [[ "$mode" == cold ]]; then
    python3 -u .github/settings-cold-proof/cold.py "$log" "$log.done" > proof-results/scheduling.log 2>&1 & monitor=$!
  fi
  xcodebuild test-without-building -xctestrun "$target" -destination "platform=iOS Simulator,id=$sim" -parallel-testing-enabled NO -collect-test-diagnostics never -resultBundlePath "$bundle" "$@" > "$log" 2>&1 || rc=$?
  touch "$log.done"
  if [[ -n "$monitor" ]]; then wait "$monitor"; fi
  grep -E 'DASHBOARD_COLD|recorded an issue|passed after|TEST EXECUTE' "$log" | tail -65 || true
  xcrun xcresulttool get test-results summary --path "$bundle" --compact > "proof-results/$mode.json"
  python3 - "$mode" "$expect" "$rc" "proof-results/$mode.json" "$log" <<'PY'
import json,sys
mode,expected,rc,summary,log=sys.argv[1:];j=json.load(open(summary));t=open(log,errors='replace').read()
print('COLD_PROOF_RECEIPT',mode,j.get('passedTests'),j.get('failedTests'),j.get('skippedTests'),j.get('testFailures'),flush=True)
assert j['skippedTests']==0
if expected=='pass':
 assert rc=='0' and j['passedTests']>0 and j['failedTests']==0
 if mode=='normal':
  for status,mime,render in [(404,'text/plain','false'),(503,'text/plain','false'),(404,'text/html','true'),(200,'text/plain','true')]:assert f'DASHBOARD_COLD returned {status} {mime} {render}' in t
 else: assert 'DASHBOARD_COLD returned 404 text/plain false' in t
else:
 assert rc!='0' and j['failedTests']==1 and j['passedTests']==0
 failure=' '.join(v.get('failureText','') for v in j.get('testFailures',[]))
 if mode=='cold':assert '600' in failure and 'Time limit' in failure
 elif mode=='reset':assert 'DASHBOARD_COLD reset' in t and 'DASHBOARD_COLD didFail' in t and 'DASHBOARD_COLD returned 404' not in t
 elif mode=='raw':assert 'DASHBOARD_COLD intentionally allowing raw error' in t and 'DASHBOARD_COLD evaluating' in t and 'Not Found' in failure
 elif mode=='status':assert '503' in failure and '404' in failure
print('VERIFIED_CELL',mode,expected,flush=True)
PY
}
control=-only-testing:OpenClawTests/IsolatedDashboardColdControl
if [[ "$SIDE" == main ]]; then
  cell cold fail "$control"
else
  cell cold pass "$control"
  cell normal pass -only-testing:OpenClawTests/SettingsHubTests -only-testing:OpenClawTests/SettingsHubDashboardErrorTests
  cell reset fail "$control"
  cell raw fail "$control"
  cell status fail "$control"
fi
