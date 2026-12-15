#!/bin/bash
set -euo pipefail

case "${CONTROL_INCLUDE_ALERT:-false}" in true|false) ;; *) exit 2 ;; esac
export CONTROL_INCLUDE_ALERT="${CONTROL_INCLUDE_ALERT:-false}"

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
               'sourceSha': os.environ['GITHUB_SHA'], 'comparisonRole':'post-authorization-propagation-control',
               'includeAlert':os.environ['CONTROL_INCLUDE_ALERT']=='true',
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

cp "$fixture_dir/App.swift" "$fixture_dir/project.yml" "$work/"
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
assert d['xcode']=='27.2' and d['xcodeBuild']=='27B52','control Xcode mismatch'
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
capture_services before-launch || true
stage launch
if [[ "$CONTROL_INCLUDE_ALERT" == true ]]; then
  xcrun simctl launch --terminate-running-process "$sim" "$bundle" --include-alert >/dev/null
else
  xcrun simctl launch --terminate-running-process "$sim" "$bundle" >/dev/null
fi
container="$(xcrun simctl get_app_container "$sim" "$bundle" data)"
probe_status=0
CONTROL_RESULT="$container/Documents/notification-control.json" python3 - <<'PY' || probe_status=$?
import json, os, pathlib, time
p=pathlib.Path(os.environ['CONTROL_PROOF']); result=pathlib.Path(os.environ['CONTROL_RESULT'])
allowed={'schema','state','applicationState','callbackReceived','callbackArrived','initialSettingsReceived','initialSettingsArrived','initialAuthorizationStatus','authorizationElapsedMs','errorCategory','elapsedMs','granted','errorCode','authorizationStatus','notificationCenterSetting','includeAlert','schedulingCallbackReceived','schedulingErrorCategory','schedulingErrorCode','pendingObserved','schedulingElapsedMs','initialReadinessMs','pendingRemoved','alertSetting','schedulingAttemptCount','firstSchedulingErrorCode'}
states={'schedule-refused','initial-settings-started','initial-settings-timeout','initial-state-unexpected','request-started','callback-received','passed','failed','authorization-timeout','final-settings-timeout','schedule-started','schedule-timeout','schedule-failed','schedule-missing','passed-after-refusal'}
terminal={'passed','failed','initial-settings-timeout','initial-state-unexpected','authorization-timeout','final-settings-timeout','schedule-timeout','schedule-failed','schedule-missing','passed-after-refusal'}
latest=None
deadline=time.monotonic()+90
while time.monotonic()<deadline:
    if result.exists() and result.stat().st_size<=4096:
        value=json.loads(result.read_text())
        assert set(value)<=allowed and value['state'] in states
        assert value['schema']==1 and type(value['schema']) is int
        assert value['errorCategory'] in {'none','user-notifications','other'}
        assert value['schedulingErrorCategory'] in {'none','user-notifications','other'}
        assert type(value['includeAlert']) is bool and value['includeAlert']==(os.environ['CONTROL_INCLUDE_ALERT']=='true')
        assert all(type(value[k]) is bool for k in ['callbackReceived','callbackArrived','initialSettingsReceived','initialSettingsArrived','schedulingCallbackReceived','pendingObserved','pendingRemoved'])
        for key, lower, upper in [('applicationState',0,2),('elapsedMs',0,90000),('errorCode',-1000000,1000000),('authorizationStatus',0,4),('notificationCenterSetting',0,2),('initialAuthorizationStatus',0,4),('authorizationElapsedMs',0,90000),('initialReadinessMs',0,90000),('schedulingElapsedMs',0,90000),('alertSetting',0,2),('schedulingErrorCode',-1000000,1000000),('schedulingAttemptCount',0,40),('firstSchedulingErrorCode',-1000000,1000000)]:
            if key in value: assert type(value[key]) is int and lower<=value[key]<=upper
        assert {'applicationState','elapsedMs'} <= set(value)
        if 'granted' in value: assert type(value['granted']) is bool
        if value['state'] in {'passed','passed-after-refusal'}:
            assert value['callbackReceived'] and value['callbackArrived'] and value.get('granted') is True
            assert value['initialSettingsReceived'] and value['initialSettingsArrived'] and value.get('initialAuthorizationStatus')==0
            assert value.get('authorizationStatus')==3 and value['errorCategory']=='none'
            assert 'errorCode' not in value
            assert value['schedulingCallbackReceived'] and value['pendingObserved'] and value['pendingRemoved']
            assert value['initialReadinessMs']<=60000 and value['authorizationElapsedMs']<=10000 and value['schedulingElapsedMs']<=10000
            assert value['schedulingErrorCategory']=='none' and 'schedulingErrorCode' not in value
            if value['state']=='passed-after-refusal':
                assert value['schedulingAttemptCount']>1 and value.get('firstSchedulingErrorCode')==2003
            else:
                assert value['schedulingAttemptCount']==1 and 'firstSchedulingErrorCode' not in value
        latest=value
        if value['state'] in terminal: break
    time.sleep(0.2)
d=json.loads(p.read_text()); d['app']=latest; d['stage']='complete'
if latest and latest.get('initialSettingsReceived') and 'initialReadinessMs' in latest:
    d['initialReadinessMs']=latest['initialReadinessMs']
d['status']='passed' if latest and latest['state'] in {'passed','passed-after-refusal'} else 'failed'
if not latest or latest['state'] not in terminal: d['failure']='host-deadline'
p.write_text(json.dumps(d,indent=2))
raise SystemExit(0 if d['status']=='passed' else 1)
PY

capture_services after-result || true
exit "$probe_status"
