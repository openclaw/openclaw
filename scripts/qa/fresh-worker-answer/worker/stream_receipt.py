import hashlib,re,os
from urllib.parse import urlsplit,unquote
from pathlib import Path
class Logs:
 def __init__(self,c,phase):
  self.c=Path(c);self.phase=phase;self.files={};self.hashes={};self.buf={};self.bytes={};self.redacts={}
  self.hidden=set()
  for k,v in os.environ.items():
   if k.lower() in ('https_proxy','http_proxy','all_proxy'):
    try:
     u=urlsplit(v)
     if u.username or u.password:
      self.hidden.add(v.encode())
      for s in [u.password,unquote(u.password or '')]:
       if s:self.hidden.add(s.encode())
    except ValueError:pass
  for stream in ('stdout','stderr'):
   self.files[stream]=(self.c/(phase+'.'+stream+'.log')).open('xb'); self.hashes[stream]=hashlib.sha256();self.buf[stream]=b'';self.bytes[stream]=0;self.redacts[stream]=0
 def line(self,k,x):
  old=x
  for secret in sorted(self.hidden,key=len,reverse=True):x=x.replace(secret,b'<redacted>')
  x=re.sub(rb'(?i)(https?://)[^/\s@]+:[^/\s@]+@',rb'\1<redacted>@',x)
  x=re.sub(rb'(?i)(authorization:\s*(?:bearer|basic)\s+|(?:_authToken|access_token|refresh_token|api_key)=)[^ &\r\n]+',rb'\1<redacted>',x)
  if old!=x:self.redacts[k]+=1
  self.files[k].write(x)
 def push(self,k,x):
  self.hashes[k].update(x);self.bytes[k]+=len(x);seq=(self.buf[k]+x).split(b'\n');self.buf[k]=seq.pop()
  for ln in seq:self.line(k,ln+b'\n')
 def close(self):
  import json
  out={}
  for k in self.files:
   self.line(k,self.buf[k]);self.files[k].close();file=self.c/(self.phase+'.'+k+'.log')
   out[k]=dict(bytesObserved=self.bytes[k],sha256Observed=self.hashes[k].hexdigest(),bytesRetained=file.stat().st_size,sha256Retained=hashlib.sha256(file.read_bytes()).hexdigest(),sensitiveLinesMasked=self.redacts[k])
  (self.c/(self.phase+'-streams.json')).write_text(json.dumps(out,indent=2)+'\n')


def container_exit(rd, stream_bytes):
    """The stock launcher writes one newline-terminated console.error after attach/inspect/wait."""
    matches = []
    for channel, (_, lines) in reporter_capture(rd, {"streamBytes":stream_bytes}, normalize_crlf=False).items():
        for i, line in enumerate(lines):
            if "[vitest:isolated] exit=" not in line:
                continue
            m = re.fullmatch(r"\[vitest:isolated\] exit=(0|[1-9][0-9]{0,2}); container absence confirmed", line)
            if channel != "stderr" or i == len(lines)-1 or not m or int(m[1]) > 255:
                return None
            matches.append(int(m[1]))
    return matches[0] if len(matches) == 1 else None


def reporter_capture(rd, terminal, *, normalize_crlf=True):
    """Return intact UTF-8 lines from each complete retained stream, never from diagnostic previews."""
    import json
    records=json.loads((rd/"test-streams.json").read_bytes())
    streams={}
    for channel in ("stdout","stderr"):
        raw=(rd/("test."+channel+".log")).read_bytes()
        r=records[channel]; digest=hashlib.sha256(raw).hexdigest()
        if not (r["bytesObserved"]==r["bytesRetained"]==len(raw)==terminal["streamBytes"][channel]
                and r["sha256Observed"]==r["sha256Retained"]==digest and r["sensitiveLinesMasked"]==0):
            raise ValueError(channel+" incomplete or altered")
        text=raw.decode("utf-8")
        streams[channel]=(digest,(text.replace("\r\n","\n") if normalize_crlf else text).split("\n"))
    return streams
