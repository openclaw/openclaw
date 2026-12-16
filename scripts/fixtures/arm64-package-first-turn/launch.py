import json,os,pathlib,time
out=pathlib.Path('/out')
birth=int(pathlib.Path('/proc/self/stat').read_text().rsplit(')',1)[1].split()[19])
(out/'launcher.pid').write_text(json.dumps({'pid':os.getpid(),'birth':birth}))
while not (out/'release').exists():time.sleep(.01)
assert pathlib.Path('/proc/self/cgroup').read_text().strip()=='0::/service'
assert len(os.sched_getaffinity(0))==1
assert os.environ.get('OPENAI_API_KEY')=='public-invalid-offline-fixture'
diagnostic=pathlib.Path('/proof/prechat-report.json').exists()
assert 'NODE_PATH' not in os.environ
assert os.environ.get('NODE_OPTIONS')=='--report-exclude-env --report-exclude-network' if diagnostic else 'NODE_OPTIONS' not in os.environ
flags=[]
if diagnostic:
 os.umask(0o077)
 flags=['--report-on-signal','--report-signal=SIGWINCH','--report-compact','--report-directory=/reports','--report-filename=gateway.json']
os.execvpe('node',['node',*flags,'--max-old-space-size=256','--max-semi-space-size=4','/opt/consumer/lib/node_modules/openclaw/openclaw.mjs','gateway','run','--port','18789','--bind','loopback','--allow-unconfigured'],os.environ)
