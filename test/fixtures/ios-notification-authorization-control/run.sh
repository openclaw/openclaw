#!/bin/bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d "$RUNNER_TEMP/notification-control.XXXXXX")"
proof="$RUNNER_TEMP/notification-authorization-control.json"
bundle="dev.openclaw.notification-authorization-control"
runtime="com.apple.CoreSimulator.SimRuntime.iOS-27-2"
device="com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"
sim=""
interrupted=0
export CONTROL_PROOF="$proof" CONTROL_WORK="$work" CONTROL_RUNTIME="$runtime" CONTROL_DEVICE="$device"
python3 - <<'PY'
import json, os
with open(os.environ['CONTROL_PROOF'], 'w') as f:
    json.dump({'schema': 1, 'kind': 'minimal-notification-authorization',
               'sourceSha': os.environ['GITHUB_SHA'], 'status': 'failed',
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

cp "$fixture_dir/App.swift" "$fixture_dir/project.yml" "$work/"
xcodebuild -version > "$work/xcode.txt"
xcrun simctl list runtimes --json > "$work/runtimes.json"
python3 - <<'PY'
import hashlib, json, os, pathlib, platform
w=pathlib.Path(os.environ['CONTROL_WORK']); p=pathlib.Path(os.environ['CONTROL_PROOF'])
d=json.loads(p.read_text()); version=(w/'xcode.txt').read_text().splitlines()
d.update(xcode=version[0].removeprefix('Xcode '), xcodeBuild=version[1].removeprefix('Build version '),
         runtimeIdentifier=os.environ['CONTROL_RUNTIME'],deviceType=os.environ['CONTROL_DEVICE'],
         architecture=platform.machine(),appSourceSha256=hashlib.sha256((w/'App.swift').read_bytes()).hexdigest())
p.write_text(json.dumps(d))
assert d['xcode']=='27.1' and d['xcodeBuild']=='27A9275','control Xcode mismatch'
assert any(r['identifier']==d['runtimeIdentifier'] and r.get('isAvailable') for r in json.loads((w/'runtimes.json').read_text())['runtimes']), 'control runtime unavailable'
PY
stage build
(cd "$work" && xcodegen generate --spec project.yml >/dev/null)
if ! xcodebuild -project "$work/NotificationAuthorizationControl.xcodeproj" \
  -scheme NotificationAuthorizationControl -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath "$work/build" \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual PROVISIONING_PROFILE= PROVISIONING_PROFILE_SPECIFIER= \
  build > "$work/build.log" 2>&1; then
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
xcrun simctl install "$sim" "$work/build/Build/Products/Debug-iphonesimulator/NotificationAuthorizationControl.app"
stage launch
xcrun simctl launch --terminate-running-process "$sim" "$bundle" >/dev/null
container="$(xcrun simctl get_app_container "$sim" "$bundle" data)"
CONTROL_RESULT="$container/Documents/notification-control.json" python3 - <<'PY'
import json, os, pathlib, time
p=pathlib.Path(os.environ['CONTROL_PROOF']); result=pathlib.Path(os.environ['CONTROL_RESULT'])
allowed={'schema','state','applicationState','callbackReceived','errorCategory','elapsedMs','granted','errorCode','authorizationStatus','notificationCenterSetting'}
states={'request-started','callback-received','passed','failed','request-timeout','settings-timeout'}
terminal={'passed','failed','request-timeout','settings-timeout'}
latest=None
deadline=time.monotonic()+45
while time.monotonic()<deadline:
    if result.exists() and result.stat().st_size<=4096:
        value=json.loads(result.read_text())
        assert set(value)<=allowed and value['state'] in states
        assert value['schema']==1 and type(value['schema']) is int
        assert value['errorCategory'] in {'none','user-notifications','other'}
        assert type(value['callbackReceived']) is bool
        for key, lower, upper in [('applicationState',0,2),('elapsedMs',0,60000),('errorCode',-1000000,1000000),('authorizationStatus',0,4),('notificationCenterSetting',0,2)]:
            if key in value: assert type(value[key]) is int and lower<=value[key]<=upper
        assert {'applicationState','elapsedMs'} <= set(value)
        if 'granted' in value: assert type(value['granted']) is bool
        if value['state']=='passed':
            assert value['callbackReceived'] and value.get('granted') is True
            assert value.get('authorizationStatus')==3 and value['errorCategory']=='none'
            assert 'errorCode' not in value
        latest=value
        if value['state'] in terminal: break
    time.sleep(0.2)
d=json.loads(p.read_text()); d['app']=latest; d['stage']='complete'
d['status']='passed' if latest and latest['state']=='passed' else 'failed'
if not latest or latest['state'] not in terminal: d['failure']='host-deadline'
p.write_text(json.dumps(d,indent=2))
raise SystemExit(0 if d['status']=='passed' else 1)
PY
