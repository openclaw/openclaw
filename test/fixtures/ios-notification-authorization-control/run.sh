#!/bin/bash
set -euo pipefail

case "${CONTROL_INCLUDE_ALERT:-false}" in true) ;; *) exit 2 ;; esac
case "${CONTROL_SIMSLIM_PROFILE:-stock}" in stock|current|keep-family|keep-all) ;; *) exit 2 ;; esac
export CONTROL_SIMSLIM_PROFILE="${CONTROL_SIMSLIM_PROFILE:-stock}"
if [[ "$CONTROL_SIMSLIM_PROFILE" != stock ]]; then
  [[ "${OPENCLAW_CI_SIMSLIM_BINARY:-}" == /* && -x "$OPENCLAW_CI_SIMSLIM_BINARY" ]] || exit 2
  [[ "$("$OPENCLAW_CI_SIMSLIM_BINARY" --version)" == 'simslim 0.11.0' ]] || exit 2
fi
export CONTROL_INCLUDE_ALERT="${CONTROL_INCLUDE_ALERT:-false}"
case "${CONTROL_REQUEST_PRIORITY:-}:${CONTROL_REQUEST_TRIGGER:-}" in
  passive:deferred) test_method=testPassiveDeferred ;;
  passive:calendar) test_method=testPassiveCalendar ;;
  passive:short) test_method=testPassiveShort ;;
  active:deferred) test_method=testActiveDeferred ;;
  passive:immediate) test_method=testPassiveImmediate ;;
  active:immediate) test_method=testActiveImmediate ;;
  *) exit 2 ;;
esac
export CONTROL_TEST_SELECTOR="NotificationPermissionUITests/NotificationPermissionUITests/$test_method"

fixture_dir="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d "$RUNNER_TEMP/notification-control.XXXXXX")"
proof="$RUNNER_TEMP/notification-authorization-control.json"
bundle="dev.openclaw.notification-authorization-control"
runtime="${CONTROL_REFERENCE_RUNTIME:?reference runtime not admitted}"
device="com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"
sim=""
interrupted=0
export CONTROL_PROOF="$proof" CONTROL_WORK="$work" CONTROL_RUNTIME="$runtime" CONTROL_DEVICE="$device"
python3 - <<'PY'
import json, os
with open(os.environ['CONTROL_PROOF'], 'w') as f:
    json.dump({'schema': 1, 'kind': 'minimal-notification-authorization',
               'sourceSha': os.environ['GITHUB_SHA'], 'comparisonRole':'profile-ablation',
               'includeAlert':os.environ['CONTROL_INCLUDE_ALERT']=='true',
               'requestPriority':os.environ['CONTROL_REQUEST_PRIORITY'],'requestTrigger':os.environ['CONTROL_REQUEST_TRIGGER'],
               'simslimProfile':os.environ['CONTROL_SIMSLIM_PROFILE'],
               'hostLoadBefore':list(os.getloadavg()),
               'simulatorUIWasRunning':{'1':True,'0':False}.get(os.getenv('CONTROL_REFERENCE_GUI_PRESENT')),
               'qualifiesCurrentTarget':False, 'status': 'failed',
               'stage': 'setup', 'cleanupConfirmed': False}, f)
PY

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  local cleaned=1
  if [[ -n "$sim" ]]; then
    xcrun simctl terminate "$sim" "$bundle" >/dev/null 2>&1
    xcrun simctl delete "$sim" >/dev/null 2>&1 || cleaned=0
  fi
  CONTROL_CLEANED="$cleaned" CONTROL_EXIT="$status" CONTROL_INTERRUPTED="$interrupted" python3 - <<'PY'
import json, os
p=os.environ['CONTROL_PROOF']
with open(p) as f: d=json.load(f)
d['cleanupConfirmed']=os.environ['CONTROL_CLEANED']=='1'
d['interrupted']=os.environ['CONTROL_INTERRUPTED']=='1'
d['exitCode']=int(os.environ['CONTROL_EXIT'])
d['hostLoadAfter']=list(os.getloadavg())
if not d['cleanupConfirmed'] or d['interrupted']: d['status']='failed'
with open(p,'w') as f: json.dump(d,f,indent=2)
PY
  if [[ "$cleaned" == 1 && "$interrupted" == 0 ]]; then rm -rf -- "$work"; fi
  [[ "$cleaned" == 1 ]] || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'interrupted=1; exit 130' INT
trap 'interrupted=1; exit 143' TERM

stage() {
  CONTROL_STAGE="$1" python3 - <<'PY'
import json, os
p=os.environ['CONTROL_PROOF']
with open(p) as f: d=json.load(f)
d['stage']=os.environ['CONTROL_STAGE']
with open(p,'w') as f: json.dump(d,f)
PY
}

capture_services() {
  CONTROL_SIM="$sim" CONTROL_OBSERVATION="$1" python3 - <<'OBS'
import json, os, pathlib, re, subprocess, time
p=pathlib.Path(os.environ['CONTROL_PROOF']); d=json.loads(p.read_text())
labels=['com.apple.usernotificationsd','com.apple.SpringBoard','com.apple.backboardd',
        'com.apple.tccd','com.apple.lsd','com.apple.notifyd','com.apple.apsd']
rows={label:{'listed':None,'running':None,'lastExitStatus':None,'disabledOverride':None} for label in labels}
started=time.monotonic(); deadline=started+10
observation={'phase':os.environ['CONTROL_OBSERVATION'],'services':rows}
for kind, arguments in [('list',['list']),('disabled',['print-disabled','system'])]:
    result={'status':'not-read'}
    try:
        remaining=deadline-time.monotonic()
        if remaining<=0: raise subprocess.TimeoutExpired('observation',10)
        command=subprocess.run(['xcrun','simctl','spawn',os.environ['CONTROL_SIM'],'launchctl',*arguments],
                               capture_output=True,timeout=min(5,remaining))
        result['exitCode']=command.returncode
        if command.returncode!=0: result['status']='command-failed'
        elif len(command.stdout)>262144: result['status']='oversized'
        else:
            text=command.stdout.decode('utf-8',errors='replace')
            if kind=='list' and re.search(r'(?m)^PID\s+Status\s+Label\s*$',text):
                result['status']='ok'
                for value in rows.values(): value['listed']=False
                for line in text.splitlines():
                    match=re.fullmatch(r'\s*(\d+|-)\s+(-?\d+)\s+(\S+)\s*',line)
                    if match and match[3] in rows:
                        value=rows[match[3]]; value['listed']=True; value['running']=match[1]!='-' and int(match[1])>0
                        code=int(match[2]); value['lastExitStatus']=code if -1000000<=code<=1000000 else None
            elif kind=='disabled' and '{' in text and '}' in text:
                result['status']='ok'
                for label in labels:
                    match=re.search(r'"'+re.escape(label)+r'"\s*=>\s*(true|false|enabled|disabled)\b',text)
                    if match: rows[label]['disabledOverride']=match[1] in ('true','disabled')
            else: result['status']='unrecognized-format'
    except subprocess.TimeoutExpired: result['status']='timeout'
    except OSError: result['status']='unavailable'
    observation[kind]=result
observation['elapsedMs']=int((time.monotonic()-started)*1000)
d.setdefault('serviceObservations',[]).append(observation)
p.write_text(json.dumps(d,indent=2))
OBS
}

cp "$fixture_dir/App.swift" "$fixture_dir/project.yml" "$fixture_dir/UITests.swift" "$work/"
xcodebuild -version > "$work/xcode.txt"
xcrun simctl list runtimes --json > "$work/runtimes.json"
python3 - <<'PY'
import hashlib, json, os, pathlib, platform, subprocess
w=pathlib.Path(os.environ['CONTROL_WORK']); p=pathlib.Path(os.environ['CONTROL_PROOF'])
d=json.loads(p.read_text()); version=(w/'xcode.txt').read_text().splitlines()
d.update(xcode=version[0].removeprefix('Xcode '), xcodeBuild=version[1].removeprefix('Build version '),
         runtimeIdentifier=os.environ['CONTROL_RUNTIME'],deviceType=os.environ['CONTROL_DEVICE'],
         architecture=platform.machine(),appSourceSha256=hashlib.sha256((w/'App.swift').read_bytes()).hexdigest())
p.write_text(json.dumps(d))
assert d['xcode']=='27.1' and d['xcodeBuild']=='27A9275','control Xcode mismatch'
runtime=next((r for r in json.loads((w/'runtimes.json').read_text())['runtimes'] if r['identifier']==d['runtimeIdentifier'] and r.get('isAvailable') is True),None)
assert runtime is not None, 'control runtime unavailable'
version=tuple(int(part) for part in runtime.get('version','').split('.'))
assert len(version)>=2 and version[:2]==(27,2), 'wrong reference runtime'
d['runtimeVersion']=runtime.get('version'); d['runtimeBuild']=runtime.get('buildversion')
for key, flag in [('macOS','-productVersion'),('macOSBuild','-buildVersion')]:
    value=subprocess.run(['sw_vers',flag],capture_output=True,text=True,timeout=5)
    d[key]=value.stdout.strip() if value.returncode==0 else None
p.write_text(json.dumps(d))
PY
stage build
(cd "$work" && xcodegen generate --spec project.yml >/dev/null)
if ! xcodebuild -project "$work/NotificationAuthorizationControl.xcodeproj" \
  -scheme NotificationAuthorizationControl -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath "$work/build" \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual PROVISIONING_PROFILE= PROVISIONING_PROFILE_SPECIFIER= \
  build-for-testing > "$work/build.log" 2>&1; then
  python3 - <<'PY'
import os, pathlib, re
lines=(pathlib.Path(os.environ['CONTROL_WORK'])/'build.log').read_text(errors='replace').splitlines()
for line in [x for x in lines if 'error:' in x][-8:]:
    print(re.sub(r'/[^\s:]+/', '<path>/', line)[:300])
PY
  exit 1
fi
stage simulator-create
sim="$(xcrun simctl create "notification-control-$GITHUB_RUN_ID" "$device" "$runtime")"
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b >/dev/null
export CONTROL_SIM="$sim"
if [[ -n "${OPENCLAW_CI_SIMSLIM_BINARY:-}" ]]; then
  python3 "$fixture_dir/profile_state.py" before-prepare
fi
if [[ "$CONTROL_SIMSLIM_PROFILE" != stock ]]; then
  stage simslim-prepare
  kept_categories="widgets,siri,icloud,store,pim,web,health,photos,apps,messaging,connectivity,telemetry,other"
  case "$CONTROL_SIMSLIM_PROFILE" in
    keep-family) kept_categories="$kept_categories,family" ;;
    keep-all) kept_categories="$kept_categories,family,search" ;;
  esac
  "$OPENCLAW_CI_SIMSLIM_BINARY" on "$sim" --except "$kept_categories" > "$work/profile-on.out" 2> "$work/profile-on.err"
  xcrun simctl bootstatus "$sim" -b >/dev/null
fi
if [[ -n "${OPENCLAW_CI_SIMSLIM_BINARY:-}" ]]; then
  python3 "$fixture_dir/profile_state.py" after-prepare
fi
xcrun simctl install "$sim" "$work/build/Build/Products/Debug-iphonesimulator/NotificationAuthorizationControl.app"
capture_services before-launch || true
stage ui-test
test_run="$(CONTROL_PRODUCTS="$work/build/Build/Products" python3 - <<'TEST_RUN'
import os,pathlib
paths=list(pathlib.Path(os.environ['CONTROL_PRODUCTS']).glob('*.xctestrun'))
assert len(paths)==1, 'expected one owned xctestrun'
print(paths[0])
TEST_RUN
)"
ui_exit=0
ui_tests_validated=0
if ! xcodebuild -xctestrun "$test_run" -parallel-testing-enabled NO   -destination "platform=iOS Simulator,id=$sim"   -only-testing:"$CONTROL_TEST_SELECTOR"   -resultBundlePath "$work/permission.xcresult" -collect-test-diagnostics never   test-without-building > "$work/ui.log" 2>&1; then
  ui_exit=1
fi
if [[ "$ui_exit" == 0 ]] && xcrun xcresulttool get test-results tests   --path "$work/permission.xcresult" --compact > "$work/tests.json"; then
  repo_root="$(cd "$fixture_dir/../../.." && pwd)"
  if node --input-type=module - "$work/tests.json" "$repo_root/scripts/lib/ios-test-results.mjs" "$CONTROL_TEST_SELECTOR" <<'TEST_RESULTS'
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {requireExactTestResults}=await import(pathToFileURL(process.argv[3]).href);
requireExactTestResults(JSON.parse(readFileSync(process.argv[2],'utf8')), [
  process.argv[4],
]);
TEST_RESULTS
  then ui_tests_validated=1; else ui_exit=1; fi
else
  ui_exit=1
fi
if [[ "$ui_exit" != 0 ]]; then
  python3 - <<'UI_ERRORS'
import os,pathlib,re
lines=(pathlib.Path(os.environ['CONTROL_WORK'])/'ui.log').read_text(errors='replace').splitlines()
for line in [x for x in lines if any(s in x for s in ['error:','failed','XCTAssert'])][-10:]:
    print(re.sub(r'/[^\s:]+/', '<path>/', line)[:300])
UI_ERRORS
fi
export CONTROL_UI_EXIT="$ui_exit" CONTROL_UI_TESTS_VALIDATED="$ui_tests_validated"
container="$(xcrun simctl get_app_container "$sim" "$bundle" data)"
probe_status=0
CONTROL_RESULT="$container/Documents/notification-control.json" python3 - <<'PY' || probe_status=$?
import json, os, pathlib, time
p=pathlib.Path(os.environ['CONTROL_PROOF']); result=pathlib.Path(os.environ['CONTROL_RESULT'])
allowed={'schema','state','applicationState','callbackReceived','callbackArrived','initialSettingsReceived','initialSettingsArrived','initialAuthorizationStatus','authorizationElapsedMs','errorCategory','elapsedMs','granted','errorCode','authorizationStatus','notificationCenterSetting','includeAlert','schedulingCallbackReceived','schedulingErrorCategory','schedulingErrorCode','pendingObserved','schedulingElapsedMs','initialReadinessMs','pendingRemoved','alertSetting','authorizationMode','bundleMatches','executableMatches','packageTypeMatches','schedulingStartEpochMs','schedulingEndEpochMs','requestPriority','requestTrigger','requestRemoved','oracle','triggerDelaySeconds','resolvedTriggerDelayMs'}
states={'trigger-invalid','accepted','configuration-failed','ready-for-permission','initial-settings-started','initial-settings-timeout','initial-state-unexpected','request-started','callback-received','passed','failed','authorization-timeout','final-settings-timeout','schedule-started','schedule-timeout','schedule-failed','schedule-missing'}
terminal={'trigger-invalid','accepted','configuration-failed','passed','failed','initial-settings-timeout','initial-state-unexpected','authorization-timeout','final-settings-timeout','schedule-timeout','schedule-failed','schedule-missing'}
latest=None
deadline=time.monotonic()+90
while time.monotonic()<deadline:
    if result.exists() and result.stat().st_size<=4096:
        value=json.loads(result.read_text())
        assert set(value)<=allowed and value['state'] in states
        assert value['schema']==1 and type(value['schema']) is int
        assert value['authorizationMode']=='explicit-alert'
        assert value['requestPriority']==os.environ['CONTROL_REQUEST_PRIORITY']
        assert value['requestTrigger']==os.environ['CONTROL_REQUEST_TRIGGER']
        immediate=value['requestTrigger']=='immediate'
        expected='accepted' if immediate else 'passed'
        expected_delay=0 if immediate else 60 if value['requestTrigger']=='short' else 3600
        assert type(value['triggerDelaySeconds']) is int and value['triggerDelaySeconds']==expected_delay
        if 'resolvedTriggerDelayMs' in value:
            assert type(value['resolvedTriggerDelayMs']) is int and -10000<=value['resolvedTriggerDelayMs']<=10000000
        assert value['oracle']==('add-acceptance-only' if immediate else 'pending-observe-remove')
        for key in ['bundleMatches','executableMatches','packageTypeMatches']:
            if key in value: assert type(value[key]) is bool
        for key in ['schedulingStartEpochMs','schedulingEndEpochMs']:
            if key in value: assert type(value[key]) is int and 0<=value[key]<=4102444800000
        assert value['errorCategory'] in {'none','user-notifications','other'}
        assert value['schedulingErrorCategory'] in {'none','user-notifications','other'}
        assert type(value['includeAlert']) is bool and value['includeAlert']==(os.environ['CONTROL_INCLUDE_ALERT']=='true')
        assert all(type(value[k]) is bool for k in ['callbackReceived','callbackArrived','initialSettingsReceived','initialSettingsArrived','schedulingCallbackReceived','pendingObserved','pendingRemoved','requestRemoved'])
        for key, lower, upper in [('applicationState',0,2),('elapsedMs',0,180000),('errorCode',-1000000,1000000),('authorizationStatus',0,4),('notificationCenterSetting',0,2),('initialAuthorizationStatus',0,4),('authorizationElapsedMs',0,90000),('initialReadinessMs',0,90000),('schedulingElapsedMs',0,90000),('alertSetting',0,2),('schedulingErrorCode',-1000000,1000000)]:
            if key in value: assert type(value[key]) is int and lower<=value[key]<=upper
        assert {'applicationState','elapsedMs'} <= set(value)
        if 'granted' in value: assert type(value['granted']) is bool
        if value['state'] in {'accepted','passed'}:
            assert value['state']==expected
            assert value['callbackReceived'] and value['callbackArrived'] and value.get('granted') is True
            assert value['initialSettingsReceived'] and value['initialSettingsArrived'] and value.get('initialAuthorizationStatus')==0
            assert value.get('authorizationStatus')==2 and value['errorCategory']=='none'
            assert 'errorCode' not in value
            assert value['schedulingCallbackReceived'] and value['requestRemoved']
            assert immediate or (value['pendingObserved'] and value['pendingRemoved'])
            if not immediate: assert abs(value['resolvedTriggerDelayMs']-expected_delay*1000)<=2000
            assert value['initialReadinessMs']<=60000 and value['authorizationElapsedMs']<=30000 and value['schedulingElapsedMs']<=10000
            assert value['schedulingErrorCategory']=='none' and 'schedulingErrorCode' not in value
        latest=value
        if value['state'] in terminal: break
    time.sleep(0.2)
d=json.loads(p.read_text()); d['app']=latest; d['stage']='complete'
if latest and latest.get('initialSettingsReceived') and 'initialReadinessMs' in latest:
    d['initialReadinessMs']=latest['initialReadinessMs']
d['uiTestExitCode']=int(os.environ['CONTROL_UI_EXIT'])
d['uiTestsValidated']=os.environ['CONTROL_UI_TESTS_VALIDATED']=='1'
d['status']='passed' if latest and latest['state']==('accepted' if os.environ['CONTROL_REQUEST_TRIGGER']=='immediate' else 'passed') and d['uiTestExitCode']==0 and d['uiTestsValidated'] else 'failed'
if not latest or latest['state'] not in terminal: d['failure']='host-deadline'
p.write_text(json.dumps(d,indent=2))
raise SystemExit(0 if d['status']=='passed' else 1)
PY

capture_services after-result || true
if [[ -n "${OPENCLAW_CI_SIMSLIM_BINARY:-}" ]]; then
  python3 "$fixture_dir/profile_state.py" after-result || probe_status=1
fi
python3 "$fixture_dir/diagnostics.py" --proof "$proof" \
  --app "$work/build/Build/Products/Debug-iphonesimulator/NotificationAuthorizationControl.app" \
  --sim "$sim" || true
exit "$probe_status"
