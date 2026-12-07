import copy,fcntl,hashlib,json,os,pathlib,pty,re,select,signal,struct,subprocess,sys,termios,time,uuid

main_root=pathlib.Path(sys.argv[1]).resolve()
candidate_root=pathlib.Path(sys.argv[2]).resolve()
root=pathlib.Path(sys.argv[3]).resolve()
root.mkdir(parents=True,exist_ok=True)
logs=root/'preparation';logs.mkdir(exist_ok=True)
if (root/'prepared-builds.json').exists():raise SystemExit('Existing preparation receipt: reconcile before rerunning setup')
model_id='muse-glimmer-30b-q4_k_m'
ref='llama-cpp/'+model_id

def run(args,cwd,name,env=None,timeout=1800):
    with (logs/name).open('w') as output:
        result=subprocess.run(args,cwd=cwd,env=env,stdout=output,stderr=subprocess.STDOUT,timeout=timeout)
    if result.returncode:raise RuntimeError(name+' failed: '+str(result.returncode))

def source_identity(source,requested_commit,expected_tree):
    head=subprocess.check_output(['git','rev-parse','HEAD'],cwd=source,text=True).strip()
    tree=subprocess.check_output(['git','rev-parse','HEAD^{tree}'],cwd=source,text=True).strip()
    requested_tree=subprocess.check_output(['git','rev-parse',requested_commit+'^{tree}'],cwd=source,text=True).strip()
    if requested_tree!=expected_tree:raise RuntimeError('Requested commit does not match its pinned tree: '+str(source))
    dirty=subprocess.check_output(['git','status','--porcelain','--untracked-files=all'],cwd=source,text=True).strip()
    if dirty:raise RuntimeError('Build source is dirty: '+str(source))
    if tree!=expected_tree:raise RuntimeError('Build source tree does not match the requested revision: '+str(source))
    return {'transportHead':head,'tree':tree,'requestedCommit':requested_commit}

base_commit=os.environ['DRAFT_BASE_COMMIT']
candidate_commit=os.environ['DRAFT_CANDIDATE_COMMIT']
candidate_tree=os.environ['DRAFT_CANDIDATE_TREE']
if not all(re.fullmatch('[0-9a-f]{40}',value) for value in [base_commit,candidate_commit,candidate_tree]):
    raise RuntimeError('Expected full source commit and tree IDs')
base_tree=subprocess.check_output(['git','rev-parse',base_commit+'^{tree}'],cwd=main_root,text=True).strip()
sources={label:source_identity(source,commit,tree) for label,source,commit,tree in [('baseline',main_root,base_commit,base_tree),('draft',candidate_root,candidate_commit,candidate_tree)]}
if sources['baseline']['transportHead']!=base_commit:raise RuntimeError('Baseline checkout does not match the requested commit')
base_env={k:v for k,v in os.environ.items() if not k.startswith('OPENCLAW_')}
base_env['CI']='1'
for label,source in [('baseline',main_root),('draft',candidate_root)]:
    run(['corepack','pnpm','install','--frozen-lockfile'],source,label+'-install.log',base_env)
    run(['corepack','pnpm','build:runtime'],source,label+'-build.log',base_env)
    if source_identity(source,sources[label]['requestedCommit'],sources[label]['tree'])!=sources[label]:
        raise RuntimeError('Build source changed during preparation: '+label)

recipe={'model':{'id':model_id,'name':'Muse Glimmer 30B (Q4_K_M)','api':'openai-completions','reasoning':True,'input':['text'],'cost':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0},'contextWindow':65536,'contextTokens':65536,'maxTokens':16384,'params':{'modelPath':'hf:meta-models/Muse-Glimmer-30B-GGUF/Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf#70bf1b61ac09f91b24d39038091b41c582bc5d7a','contextSize':65536},'compat':{'supportsTools':True,'supportsUsageInStreaming':True,'toolSchemaProfile':'llamacpp'}},'embedding':'hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf'}
(root/'models').mkdir(exist_ok=True)
(home:=root/'home').mkdir(exist_ok=True)
profiles={}
for label in ['baseline','draft']:
    state=root/('state-'+uuid.uuid4().hex)
    workspace=root/('workspace-'+uuid.uuid4().hex)
    state.mkdir();workspace.mkdir()
    config_path=state/'openclaw.json'
    token=uuid.uuid4().hex+uuid.uuid4().hex
    config={'gateway':{'mode':'local','bind':'loopback','port':18792,'auth':{'mode':'token','token':token}},'agents':{'defaults':{'workspace':str(workspace),'skipBootstrap':True,'model':{'primary':ref}}},'models':{'mode':'merge','providers':{'llama-cpp':{'baseUrl':'http://127.0.0.1:19472/v1','api':'openai-completions','params':{'modelCacheDir':str(root/'models')},'localService':{'command':str(state/'setup-placeholder')},'models':[recipe['model']]}}},'memory':{'search':{'provider':'local','local':{'modelPath':recipe['embedding']}}}}
    config_path.write_text(json.dumps(config,indent=2));config_path.chmod(0o600)
    env={**base_env,'HOME':str(home),'OPENCLAW_STATE_DIR':str(state),'OPENCLAW_CONFIG_PATH':str(config_path),'OPENCLAW_NO_RESPAWN':'1','TERM':'xterm-256color','FORCE_COLOR':'1'}
    env.pop('CI',None)
    profiles[label]={'state':state,'workspace':workspace,'config':config_path,'env':env,'token':token}

ansi=re.compile(re.escape(bytes([27])+b'[')+rb'[0-?]*[ -/]*[@-~]')
def setup(label,source,accept):
    profile=profiles[label]
    pid,fd=pty.fork()
    if pid==0:
        os.chdir(source)
        os.execvpe('corepack',['corepack','pnpm','openclaw','models','auth','login','--provider','llama-cpp','--method','local'],profile['env'])
    fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',50,160,0,0))
    buffer=b'';answered=False;reaped=False;deadline=time.monotonic()+2400
    try:
        with (logs/('setup-'+label+'.ansi')).open('wb') as output:
            while time.monotonic()<deadline:
                ready,_,_=select.select([fd],[],[],1)
                if ready:
                    try:chunk=os.read(fd,65536)
                    except OSError:break
                    if not chunk:break
                    chunk=chunk.replace(profile['token'].encode(),b'*'*len(profile['token']))
                    output.write(chunk);output.flush();buffer=(buffer+chunk)[-131072:]
                    clean=ansi.sub(b'',buffer)
                    flat=b' '.join(clean.split())
                    if not answered and b'Muse Glimmer 30B' in flat and b'Yes' in flat and b'No' in flat:
                        if accept and b'matching speed-up model' not in flat:raise RuntimeError('Candidate setup did not offer a qualified companion')
                        (logs/('confirmation-'+label+'.txt')).write_bytes(clean)
                        os.write(fd,(bytes([27])+b'[D'+bytes([13])) if accept else bytes([13]))
                        answered=True
                done,status=os.waitpid(pid,os.WNOHANG)
                if done:
                    reaped=True
                    code=os.waitstatus_to_exitcode(status)
                    if not answered or (accept and code):raise RuntimeError('Setup failed: '+label+' exit '+str(code))
                    return code
        while time.monotonic()<deadline:
            done,status=os.waitpid(pid,os.WNOHANG)
            if done:
                reaped=True;break
            time.sleep(0.1)
        else:raise TimeoutError('Managed setup exceeded its bounded deadline')
        code=os.waitstatus_to_exitcode(status)
        if not answered or (accept and code):raise RuntimeError('Setup failed: '+label+' exit '+str(code))
        return code
    finally:
        try:os.close(fd)
        except OSError:pass
        if not reaped:
            try:os.killpg(pid,signal.SIGTERM)
            except ProcessLookupError:pass
            stop_deadline=time.monotonic()+10
            while time.monotonic()<stop_deadline:
                done,_=os.waitpid(pid,os.WNOHANG)
                if done:break
                time.sleep(0.1)
            else:
                try:os.killpg(pid,signal.SIGKILL)
                except ProcessLookupError:pass
                os.waitpid(pid,0)
        for name in ['setup-'+label+'.ansi','confirmation-'+label+'.txt']:
            file=logs/name
            if file.exists():file.write_bytes(file.read_bytes().replace(profile['token'].encode(),b'*'*len(profile['token'])))

setup('baseline',main_root,False)
setup('draft',candidate_root,True)

import configparser
candidate=json.loads(profiles['draft']['config'].read_text())
provider=candidate['models']['providers']['llama-cpp']
service=provider['localService']
command=pathlib.Path(service['command']).resolve()
if not command.is_relative_to(root):raise RuntimeError('Managed binary is outside the task-owned test root')
args=service['args']
preset=pathlib.Path(args[args.index('--models-preset')+1])
preset_text=preset.read_text()
parsed=configparser.ConfigParser(interpolation=None)
parsed.read_string('[_header]'+chr(10)+preset_text)
section=parsed[model_id]
assert section.get('spec-type')=='draft-dflash2',dict(section)
assert section.get('spec-draft-n-max')=='15',dict(section)
assert section.get('spec-draft-ngl')=='99',dict(section)
assert '; OpenClaw managed draft companion' in preset_text
for name in parsed.sections():
    if name!=model_id:assert 'spec-draft-model' not in parsed[name],name
for model in provider['models']:
    assert not any('draft' in key.lower() for key in model.get('params',{})),model

def digest(file):
    digest=hashlib.sha256()
    with pathlib.Path(file).open('rb') as stream:
        for chunk in iter(lambda:stream.read(1024*1024),b''):digest.update(chunk)
    return digest.hexdigest()

assert digest(section['model'])=='4cc57c0f51040a226e5a72cc47b7613f7772950e460a665f7083de89f183f60e'
assert digest(section['spec-draft-model'])=='93dbfb6f88e4645dec1347cf93f9d6fc80b90d413038722385b2a8e53565c949'
(logs/'candidate-models.ini').write_text(preset_text)
run([str(command),'--version'],root,'native-version.log',profiles['draft']['env'],60)
run([str(command),'--list-devices'],root,'native-devices.log',profiles['draft']['env'],60)
assert 'CUDA0: NVIDIA L40S' in (logs/'native-devices.log').read_text()

baseline=copy.deepcopy(candidate)
baseline['agents']['defaults']['workspace']=str(profiles['baseline']['workspace'])
baseline_preset=profiles['baseline']['state']/'models-main.ini'
baseline_preset.write_text('version = 1'+chr(10))
baseline_service=baseline['models']['providers']['llama-cpp']['localService']
baseline_service['args'][baseline_service['args'].index('--models-preset')+1]=str(baseline_preset)
profiles['baseline']['config'].write_text(json.dumps(baseline,indent=2))
profiles['baseline']['config'].chmod(0o600)

prepared={}
for label,source in [('baseline',main_root),('draft',candidate_root)]:
    identity=source_identity(source,sources[label]['requestedCommit'],sources[label]['tree'])
    if identity!=sources[label]:raise RuntimeError('Build source changed during setup: '+label)
    prepared[label]={'root':str(source),'command':'corepack','args':['pnpm','--dir',str(source),'openclaw'],'configPath':str(profiles[label]['config']),'stateDir':str(profiles[label]['state']),'workspace':str(profiles[label]['workspace']),'home':str(home),'source':identity}
(root/'prepared-builds.json').write_text(json.dumps(prepared,indent=2))
(logs/'setup-evidence.json').write_text(json.dumps({'candidateSetup':'real CLI local method with confirmation accepted','baselineSetup':'real CLI confirmation declined; benchmark uses the documented custom-managed-server route','binary':str(command),'binarySha256':digest(command),'sharedTarget':section['model'],'sharedDraft':section['spec-draft-model'],'candidatePreset':str(preset),'baselinePreset':str(baseline_preset),'noNewModelSetting':True,'arms':prepared},indent=2))
print('Managed setup and exact model/runtime binding prepared for both arms.',flush=True)
