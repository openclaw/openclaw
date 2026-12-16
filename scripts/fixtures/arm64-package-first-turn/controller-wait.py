import os,time,pathlib,sys
p=pathlib.Path('/out')
(p/'controller-waiting').write_text('1')
while not (p/'cgroups-ready').exists():time.sleep(.02)
os.execvp('node',['node','/proof/controller.bundle.mjs']+sys.argv[1:])
