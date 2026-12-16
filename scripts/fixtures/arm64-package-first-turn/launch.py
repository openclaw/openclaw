import json,os,pathlib,time
out=pathlib.Path('/out')
birth=int(pathlib.Path('/proc/self/stat').read_text().rsplit(')',1)[1].split()[19])
(out/'launcher.pid').write_text(json.dumps({'pid':os.getpid(),'birth':birth}))
while not (out/'release').exists():time.sleep(.01)
assert pathlib.Path('/proc/self/cgroup').read_text().strip()=='0::/service'
assert len(os.sched_getaffinity(0))==1
assert os.environ.get('OPENAI_API_KEY')=='public-invalid-offline-fixture'
assert 'NODE_OPTIONS' not in os.environ and 'NODE_PATH' not in os.environ
os.execvpe('node',['node','--max-old-space-size=256','--max-semi-space-size=4','/opt/consumer/lib/node_modules/openclaw/openclaw.mjs','gateway','run','--port','18789','--bind','loopback','--allow-unconfigured'],os.environ)
