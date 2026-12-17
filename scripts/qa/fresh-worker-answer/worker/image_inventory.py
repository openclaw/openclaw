import json,os,subprocess as sp,sys,tarfile,time,posixpath
from pathlib import Path


def inspect_image(c):
    if not __debug__:
        raise RuntimeError("unoptimized image inspection required")
    image=json.loads((c/'admission.json').read_text())['imageId']
    env={k:v for k,v in os.environ.items() if k in ['PATH','HOME','XDG_RUNTIME_DIR','LANG']};env['TMPDIR']=str((c/'private/tmp').resolve())
    start=time.monotonic()
    p=sp.Popen(['podman','--remote=false','save','--format','docker-archive',image],stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.DEVNULL,env=env)
    entries={};manifest=None; layerCount=0
    try:
     with tarfile.open(fileobj=p.stdout,mode='r|*') as archive:
      for member in archive:
       if not member.isfile(): continue
       name=member.name.removeprefix('./')
       if name=='manifest.json':
        assert member.size<1_000_000; manifest=json.load(archive.extractfile(member))
       elif name.endswith('/layer.tar') or name.endswith('.tar') or (name.startswith('blobs/sha256/') and member.size>100000):
        f=archive.extractfile(member)
        layer={};layerCount+=1
        with tarfile.open(fileobj=f,mode='r|*') as inner:
         for obj in inner:
          n=posixpath.normpath(obj.name).lstrip('/')
          if n in ('ms-playwright/.docker-info','ms-playwright/chromium-1248/chrome-linux64/chrome','ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell','ms-playwright/chromium_headless_shell-1248/chrome-linux/headless_shell') and obj.isfile():
           layer[n]=True
           if n.endswith('/.docker-info') and obj.size<8000:
            a=json.load(inner.extractfile(obj)); layer[n]={k:v for k,v in a.items() if k in ('driverVersion','dockerImageName') and isinstance(v,str) and len(v)<160}
          elif n.startswith('ms-playwright/') and (n.split('/')[-1] in ('chrome','headless_shell','chrome-headless-shell') or '/.wh.' in n):
           layer[n]=True
          elif n in ('.wh..wh..opq','.wh.ms-playwright'): layer[n]=True
        entries[name]=layer
     rc=p.wait(timeout=10)
    except BaseException:
     p.stdout.close()
     if p.poll() is None: p.terminate()
     try:p.wait(timeout=5)
     except sp.TimeoutExpired:p.kill();p.wait(timeout=5)
     raise
    assert rc==0 and manifest and len(manifest)==1
    layers=manifest[0]['Layers']; active={}
    for name in layers:
     for n,v in entries.get(name.removeprefix('./'),{}).items():
      if n.split('/')[-1]=='.wh..wh..opq':
       prefix=n[:-len('.wh..wh..opq')]; active={x:y for x,y in active.items() if not x.startswith(prefix)}
      elif n.split('/')[-1].startswith('.wh.'):
       target=n.replace('.wh.',''); active={x:y for x,y in active.items() if x!=target and not x.startswith(target+'/')}
      else: active[n]=v
    match=any(x.startswith('ms-playwright/chromium-1248/') and x.endswith('/chrome') for x in active) and any(x.startswith('ms-playwright/chromium_headless_shell-1248/') and x.split('/')[-1] in ('headless_shell','chrome-headless-shell') for x in active)
    match=match and active.get('ms-playwright/.docker-info',{}).get('driverVersion')=='1.64.1'
    obj=dict(imageId=image,expectedPlaywright='1.64.1',expectedRevision='1248',imageMembers=active,exactRevisionMatch=match,readOnlyArchiveExit=rc,layersRead=layerCount,elapsedSeconds=round(time.monotonic()-start,3))
    (c/'image-revisions.json').write_text(json.dumps(obj,indent=2)+'\n');print(json.dumps(obj),flush=True); return 0 if match else 1
