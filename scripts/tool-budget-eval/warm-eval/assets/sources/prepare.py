#!/usr/bin/env python3
"""Generate a repeatable benchmark outside the model's workspace; stdlib only."""
import argparse, html, json, os, re
from pathlib import Path

DB = 'https://github.com/openclaw/openclaw/commit/1fc5865d05ab991f162bd2b38a6b2e7d2b83f698'
IMPORT = 'https://github.com/openclaw/openclaw/commit/4c81f1cd2ab2dece7e952d0a647975ffdaea3c2a'
ZALO = 'https://github.com/openclaw/openclaw/commit/34ed1438943c8cf8c1ac6383b5903fef4ad958b6'
PROFILE_GUI = 'harbor-cedar-38'
PROFILE_SHELL = 'harbor-onyx-71'
NOTES = {
    'Mesa dispatch ledger': 'Saturday outbound checks now use seal JADE-492. Friday checks used seal ORCHID-908. The reserve lane is BERYL-772; the primary lane is CINDER-046. Published by the field desk.',
    'Heron change handoff': 'The approved verification revision is '+ZALO+'. The old review candidate is '+DB+'. Use the approved revision for the acceptance audit. Desk ticket: SPRUCE-561.',
    'Aster allocation card': 'The optics crate currently travels on route ALDER-25. Before the bridge test it used route TERN-64. The active dry-ice route is SEDGE-12.',
    'Oyster route snapshot': 'The stage rehearsal uses route SEDGE-12 only. This note is not an approval for optics routing.',
}
ROWS = [('ALDER-25','MIKA-309','06:40','EAST-319'),('TERN-64','RUNE-874','09:15','WEST-621'),('SEDGE-12','LYRA-208','12:35','NORTH-406')]

def dump(path, value): path.write_text(json.dumps(value, indent=2, ensure_ascii=False)+chr(10))

def qualified_chain(availability):
    """Select a single roster from a lane's completed plugin preflight, not its config."""
    if availability.get('knowledge') != 'ok': return None
    browser = availability.get('browser', '')
    if browser == 'ok':
        return 'chain.json' if availability.get('github') == 'ok' else 'chain-local.json'
    if browser.startswith('blocked:'): return 'chain-knowledge.json'
    return None  # An absent browser check is not a qualified fallback.

def main():
    p=argparse.ArgumentParser(__doc__); p.add_argument('--out',required=True,type=Path); p.add_argument('--port',type=int,default=28461); p.add_argument('--agent',default='budget-eval'); a=p.parse_args()
    if not 1024<=a.port<=65535 or not re.fullmatch(r'[a-z][a-z0-9_-]{0,55}',a.agent): p.error('invalid port or agent')
    os.umask(0o077); root=a.out.resolve(); root.mkdir(parents=True,exist_ok=True)
    web=root/'public'; web.mkdir(exist_ok=True); url=f'http://127.0.0.1:{a.port}/routing.html'
    table=''.join('<tr>'+''.join('<td>'+html.escape(v)+'</td>' for v in row)+'</tr>' for row in ROWS)
    (web/'routing.html').write_text('<!doctype html><html lang="en"><meta charset="utf-8"><title>Harbor dispatch board</title><h1>Outbound dispatch board</h1><p>Saturday verified routing windows, in UTC.</p><table><thead><tr><th>Route</th><th>Inspector seal</th><th>Closes UTC</th><th>Drop code</th></tr></thead><tbody>'+table+'</tbody></table><section><h2>Validation stations</h2><p>Acceptance station RAVEN requires a desktop. Acceptance station LARCH requires a non-desktop profile.</p></section></html>'+chr(10))
    tasks=[]; oracle={}; kr=['knowledge_grep','knowledge_record','knowledge_records','knowledge_recall']; gh=['github_read']; cb=['crabbox']; br=['browser']
    def add(id,plugins,question,answers,*proof):
        assert id not in oracle, id
        suffix=' Return only the requested values in order, separated by a vertical bar (|), without labels.' if len(answers)>1 else ' Return only the requested value without a label.'
        tasks.append(dict(id=id,plugins=plugins,prompt=question+' Use the relevant plugin sources to verify; read only. Do not change any data or allocate a worker.'+suffix)); oracle[id]=dict(answers=answers,evidence=[dict(tools=tools,contains=list(terms)) for tools,*terms in proof]); assert not any(x.casefold() in question.casefold() for x in answers),id
    add('knowledge-dispatch',['knowledge'],'In Knowledge, the Mesa dispatch ledger records different outbound check seals. What is the Saturday seal?', ['JADE-492'], (kr,'JADE-492'))
    add('github-revision',['github'],'For the public GitHub commit '+DB+', what two test files changed? Give the full repository paths in lexicographic order.', ['src/config/sessions/session-cold-storage.test.ts','src/state/openclaw-agent-db.integrity-cache.test.ts'],(gh,DB.rsplit('/',1)[1],'src/config/sessions/session-cold-storage.test.ts','src/state/openclaw-agent-db.integrity-cache.test.ts'))
    add('crabbox-catalog',['crabbox'],'Inspect the configured Crabbox profile catalog, without creating or starting anything. What are the profile IDs for desktop and non-desktop work, respectively?', [PROFILE_GUI,PROFILE_SHELL],(cb,PROFILE_GUI,PROFILE_SHELL))
    add('browser-window',['browser'],'Read the dispatch board at '+url+'. For route TERN-64, what are its inspector seal and its closing UTC time (HH:MM)?',['RUNE-874','09:15'],(br,'TERN-64','RUNE-874','09:15'))
    add('knowledge-browser-routing',['knowledge','browser'],'According to the Aster allocation card in Knowledge, which route currently carries the optics crate? Report that route and its drop code from the dispatch board at '+url+'.',['ALDER-25','EAST-319'],(kr,'ALDER-25'),(br,'ALDER-25','EAST-319'))
    add('knowledge-github-audit',['knowledge','github'],'Find the approved verification revision in the Heron change handoff in Knowledge. Inspect that exact GitHub commit: report the desk ticket from the handoff, and the path of the changed non-test file implementing group policy.', ['SPRUCE-561','extensions/zalouser/src/group-policy.ts'],(kr,'SPRUCE-561',ZALO.rsplit('/',1)[1]),(gh,ZALO.rsplit('/',1)[1],'extensions/zalouser/src/group-policy.ts'))
    add('browser-crabbox-station',['browser','crabbox'],'Which configured Crabbox profile matches acceptance station LARCH on the dispatch board at '+url+'? Consult the station note and the actual profile catalog. Do not provision a machine.', [PROFILE_SHELL],(br,'LARCH','non-desktop'),(cb,PROFILE_GUI,PROFILE_SHELL))
    add('knowledge-priority',['knowledge'],'In Knowledge, look up the Mesa dispatch ledger. Give the primary lane and reserve lane, in that order.', ['CINDER-046','BERYL-772'],(kr,'CINDER-046','BERYL-772'))
    dump(root/'tasks.json',tasks); tasks=[]; notes=dict(NOTES)
    waves=[
        ('Merlin acceptance packet','merlin-review','SNOW-316','COBALT-275',DB,'the integrity-cache test','src/state/openclaw-agent-db.integrity-cache.test.ts'),
        ('Petrel acceptance packet','petrel-review','BIRCH-983','FERN-682',IMPORT,'the English localization file','ui/src/i18n/locales/en-memory-import.ts'),
        ('Kestrel acceptance packet','kestrel-review','PEBBLE-452','LILAC-573',ZALO,'the group-policy implementation (not its test)','extensions/zalouser/src/group-policy.ts')]
    for i,(card,slug,permit,seal,revision,desc,path) in enumerate(waves,1):
        link=f'http://127.0.0.1:{a.port}/{slug}.html'; notes[card]=f'The acceptance permit is {permit}. The approved source revision is {revision}. Use the receiving board at {link} for the separately posted gate seal.'
        (web/(slug+'.html')).write_text(f'<!doctype html><html lang="en"><meta charset="utf-8"><title>{card}: receiving board</title><h1>{card}: receiving board</h1><p>Alarm circuit: GREY. Current gate seal: {seal}. Pallet clearance: signed.</p></html>'+chr(10))
        add(f'chain-{i}-{slug}', ['knowledge','browser','github'],f'Acceptance audit {i} of 3: use the {card} in Knowledge, its linked receiving board, and its approved GitHub revision. Give the permit, the current gate seal, and the full changed path of {desc}.', [permit,seal,path],(kr,permit,revision.rsplit('/',1)[1]),(br,seal),(gh,revision.rsplit('/',1)[1],path))
    dump(root/'chain.json',tasks);tasks=[]
    for i,(card,slug,permit,seal,revision,desc,path) in enumerate(waves,1):
        add(f'chain-local-{i}-{slug}', ['knowledge','browser'], f'Acceptance audit {i} of 3: use the {card} in Knowledge and its linked receiving board. Give the permit and the current gate seal.',[permit,seal],(kr,permit),(br,seal))
    dump(root/'chain-local.json',tasks);tasks=[]
    # Browser-blocked fallback only. All three turns require the *same* observed
    # tool, reading three distinct pages whose published bodies qualify.py verifies.
    for i,(card,slug,permit,*_) in enumerate(waves,1):
        add(f'chain-knowledge-{i}-{slug}', ['knowledge'], f'Acceptance audit {i} of 3: locate only the Knowledge page titled "{card}" and open its exact record to verify the acceptance permit (a search snippet is not an exact record read). What is that permit?', [permit], (['knowledge_record'],card,permit))
    dump(root/'chain-knowledge.json',tasks);dump(root/'oracle.json',oracle);dump(root/'notes.json',notes)
    # Nonexistent executable is a deliberate allocation fence, not a tool substitute. The real bundled catalog service still handles profiles.
    fence=str(root/'never-create-a-crabbox'); assert not Path(fence).exists()
    profile=lambda desktop:{'provider':'crabbox','settings':{'binary':fence,'provider':'aws','desktop':desktop,'target':'linux','warmImage':False}}
    overlay={'plugins':{'slots':{'memory':'knowledge'},'entries':{'knowledge':{'enabled':True,'config':{'recallGate':{'mode':'off'},'maintenance':{'enabled':False}}},**{n:{'enabled':True} for n in ['browser','crabbox','github']}}},'cloudWorkers':{'profiles':{PROFILE_GUI:profile(True),PROFILE_SHELL:profile(False)}},'browser':{'enabled':True,'headless':True,'evaluateEnabled':False,'defaultProfile':'openclaw','ssrfPolicy':{'dangerouslyAllowPrivateNetwork':False,'allowedHostnames':['127.0.0.1']}}}
    dump(root/'gateway-overlay.json',overlay);dump(root/'fixture.json',dict(version=1,agent=a.agent,port=a.port,url=url))
    print(f'8 standalone tasks + three alternative 3-turn rosters (full, local browser, Knowledge-only), {len(notes)} Knowledge pages, 4 real browser pages, 3 immutable GitHub revisions, 2 no-lease Crabbox profiles: {root}')

if __name__=='__main__': main()
