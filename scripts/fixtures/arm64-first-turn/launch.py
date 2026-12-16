import os,time,pathlib
p=pathlib.Path('/out')
(p/'launcher.pid').write_text(str(os.getpid()))
while not (p/'release').exists():time.sleep(.01)
os.execvpe('node',['node','--max-old-space-size=256','--max-semi-space-size=4','/app/openclaw.mjs','gateway','run','--port','18789','--bind','loopback','--allow-unconfigured'],os.environ)
