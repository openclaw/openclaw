#!/bin/bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d "$RUNNER_TEMP/notification-control.XXXXXX")"
proof="$RUNNER_TEMP/notification-authorization-control.json"
bundle="dev.openclaw.notification-authorization-control"
runtime="com.apple.CoreSimulator.SimRuntime.iOS-27-2"
device="com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"
sim=""
gui_pid=""
gui_started=0
gui_survived=0
gui_active_at_result=0
gui_exit_code=""
interrupted=0
export CONTROL_PROOF="$proof" CONTROL_WORK="$work" CONTROL_RUNTIME="$runtime" CONTROL_DEVICE="$device"
python3 - <<'PY'
import json, os
with open(os.environ['CONTROL_PROOF'], 'w') as f:
    json.dump({'schema': 1, 'kind': 'minimal-notification-authorization',
               'sourceSha': os.environ['GITHUB_SHA'], 'status': 'failed',
               'stage': 'setup', 'cleanupConfirmed': False}, f)
PY

gui_running() {
  local candidate
  [[ -n "$gui_pid" ]] || return 1
  for candidate in $(jobs -pr); do
    [[ "$candidate" != "$gui_pid" ]] || return 0
  done
  return 1
}

stop_gui() {
  local attempt code=0
  [[ -n "$gui_pid" ]] || return 0
  if gui_running; then
    kill -TERM "$gui_pid" 2>/dev/null || true
    for ((attempt=0; attempt<50; attempt++)); do
      gui_running || break
      sleep 0.1
    done
  fi
  if gui_running; then
    kill -KILL "$gui_pid" 2>/dev/null || true
    for ((attempt=0; attempt<20; attempt++)); do
      gui_running || break
      sleep 0.1
    done
  fi
  gui_running && return 1
  wait "$gui_pid" || code=$?
  gui_exit_code="$code"
  [[ "$code" != 127 ]]
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  local cleaned=1 gui_cleaned=1
  if [[ -n "$sim" ]]; then
    xcrun simctl terminate "$sim" "$bundle" >/dev/null 2>&1
  fi
  stop_gui 2>/dev/null || { gui_cleaned=0; cleaned=0; }
  if [[ -n "$sim" && "$gui_cleaned" == 1 ]]; then
    xcrun simctl delete "$sim" >/dev/null 2>&1 || cleaned=0
  fi
  CONTROL_CLEANED="$cleaned" CONTROL_EXIT="$status" CONTROL_INTERRUPTED="$interrupted" CONTROL_GUI_STARTED="$gui_started" CONTROL_GUI_SURVIVED="$gui_survived" CONTROL_GUI_ACTIVE="$gui_active_at_result" CONTROL_GUI_CLEANED="$gui_cleaned" CONTROL_GUI_EXIT="$gui_exit_code" python3 - <<'PY'
import json, os
p=os.environ['CONTROL_PROOF']
with open(p) as f: d=json.load(f)
d['cleanupConfirmed']=os.environ['CONTROL_CLEANED']=='1'
d['interrupted']=os.environ['CONTROL_INTERRUPTED']=='1'
d['exitCode']=int(os.environ['CONTROL_EXIT'])
d['simulatorUI']={'started':os.environ['CONTROL_GUI_STARTED']=='1',
                  'survivedStartup':os.environ['CONTROL_GUI_SURVIVED']=='1',
                  'activeAtResult':os.environ['CONTROL_GUI_ACTIVE']=='1',
                  'cleanupConfirmed':os.environ['CONTROL_GUI_CLEANED']=='1'}
if os.environ['CONTROL_GUI_EXIT']: d['simulatorUI']['exitCode']=int(os.environ['CONTROL_GUI_EXIT'])
if not d['cleanupConfirmed'] or d['interrupted'] or d['exitCode']!=0: d['status']='failed'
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
assert d['xcode']=='27.1' and d['xcodeBuild']=='27A9275','control Xcode mismatch'
runtime=next((r for r in json.loads((w/'runtimes.json').read_text())['runtimes'] if r['identifier']==d['runtimeIdentifier'] and r.get('isAvailable') is True),None)
assert runtime is not None, 'control runtime unavailable'
d['runtimeVersion']=runtime.get('version'); d['runtimeBuild']=runtime.get('buildversion')
for key, flag in [('macOS','-productVersion'),('macOSBuild','-buildVersion')]:
    value=subprocess.run(['sw_vers',flag],capture_output=True,text=True,timeout=5)
    d[key]=value.stdout.strip() if value.returncode==0 else None
p.write_text(json.dumps(d))
PY
stage simulator-ui-admission
simulator_ui="$(python3 - <<'GUI'
import json, os, pathlib, plistlib, re, subprocess
p=pathlib.Path(os.environ['CONTROL_PROOF']); d=json.loads(p.read_text())
a={'status':'failed','candidates':[]}; executable=None
try:
    selected=subprocess.run(['xcode-select','-p'],capture_output=True,text=True,timeout=5)
    a['selectionExitCode']=selected.returncode
    existing=subprocess.run(['pgrep','-x','Simulator'],capture_output=True,timeout=5)
    a['existingQueryExitCode']=existing.returncode
    if selected.returncode!=0: a['reason']='xcode-selection-failed'
    elif existing.returncode==0: a['reason']='preexisting-simulator'
    elif existing.returncode!=1: a['reason']='process-query-failed'
    elif not pathlib.Path(selected.stdout.strip()).is_absolute(): a['reason']='xcode-selection-invalid'
    else:
        developer=pathlib.Path(selected.stdout.strip())
        for name, base in [('developer-applications',developer),('xcode-contents-applications',developer.parent)]:
            app=base/'Applications'/'Simulator.app'; row={'location':name,'bundleExists':app.is_dir()}
            if app.is_dir():
                try:
                    info=plistlib.loads((app/'Contents'/'Info.plist').read_bytes())
                    if not isinstance(info,dict): raise ValueError('invalid plist root')
                    row['infoReadable']=True
                    program=info.get('CFBundleExecutable')
                    row['validExecutableName']=isinstance(program,str) and re.fullmatch(r'[A-Za-z0-9_.-]{1,128}',program) is not None
                    if row['validExecutableName']:
                        candidate=app/'Contents'/'MacOS'/program
                        row['executableExists']=candidate.is_file()
                        row['executableRunnable']=candidate.is_file() and os.access(candidate,os.X_OK)
                        if executable is None and row['executableRunnable']: executable=candidate
                except (OSError,ValueError,plistlib.InvalidFileException): row['infoReadable']=False
            a['candidates'].append(row)
        a['status']='passed' if executable is not None else 'failed'
        if executable is None: a['reason']='simulator-executable-unavailable'
except subprocess.TimeoutExpired: a['reason']='query-timeout'
except OSError: a['reason']='query-unavailable'
d['simulatorUIAdmission']=a
p.write_text(json.dumps(d,indent=2))
if executable is None: raise SystemExit(1)
print(executable)
GUI
)"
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
stage simulator-ui
if pgrep -x Simulator >/dev/null; then
  stage preexisting-simulator-ui
  exit 1
else
  query_status=$?
  if [[ "$query_status" != 1 ]]; then stage simulator-process-query-failed; exit 1; fi
fi
if [[ ! -x "$simulator_ui" ]]; then stage simulator-executable-lost; exit 1; fi
"$simulator_ui" -CurrentDeviceUDID "$sim" > "$work/simulator-ui.log" 2>&1 &
gui_pid=$!
gui_started=1
sleep 1
gui_running || exit 1
gui_survived=1
capture_services before-launch || true
stage launch
xcrun simctl launch --terminate-running-process "$sim" "$bundle" >/dev/null
container="$(xcrun simctl get_app_container "$sim" "$bundle" data)"
probe_status=0
CONTROL_RESULT="$container/Documents/notification-control.json" python3 - <<'PY' || probe_status=$?
import json, os, pathlib, time
p=pathlib.Path(os.environ['CONTROL_PROOF']); result=pathlib.Path(os.environ['CONTROL_RESULT'])
allowed={'schema','state','applicationState','callbackReceived','callbackArrived','initialSettingsReceived','initialSettingsArrived','initialAuthorizationStatus','authorizationElapsedMs','errorCategory','elapsedMs','granted','errorCode','authorizationStatus','notificationCenterSetting'}
states={'initial-settings-started','initial-settings-timeout','initial-state-unexpected','request-started','callback-received','passed','failed','authorization-timeout','final-settings-timeout'}
terminal={'passed','failed','initial-settings-timeout','initial-state-unexpected','authorization-timeout','final-settings-timeout'}
latest=None
deadline=time.monotonic()+45
while time.monotonic()<deadline:
    if result.exists() and result.stat().st_size<=4096:
        value=json.loads(result.read_text())
        assert set(value)<=allowed and value['state'] in states
        assert value['schema']==1 and type(value['schema']) is int
        assert value['errorCategory'] in {'none','user-notifications','other'}
        assert all(type(value[k]) is bool for k in ['callbackReceived','callbackArrived','initialSettingsReceived','initialSettingsArrived'])
        for key, lower, upper in [('applicationState',0,2),('elapsedMs',0,60000),('errorCode',-1000000,1000000),('authorizationStatus',0,4),('notificationCenterSetting',0,2),('initialAuthorizationStatus',0,4),('authorizationElapsedMs',0,60000)]:
            if key in value: assert type(value[key]) is int and lower<=value[key]<=upper
        assert {'applicationState','elapsedMs'} <= set(value)
        if 'granted' in value: assert type(value['granted']) is bool
        if value['state']=='passed':
            assert value['callbackReceived'] and value['callbackArrived'] and value.get('granted') is True
            assert value['initialSettingsReceived'] and value['initialSettingsArrived'] and value.get('initialAuthorizationStatus')==0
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

if gui_running; then gui_active_at_result=1; else probe_status=1; fi
capture_services after-result || true
exit "$probe_status"
