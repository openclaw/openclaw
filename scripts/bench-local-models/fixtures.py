import hashlib, importlib.util, json, pathlib, re, shutil, subprocess, sys
from cases import CHAT_CASES, CODE_CASES, REPAIR_CASES

def digest(p): return hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()

def prepare(kind, rep, workspace, dest):
    case=workspace/'case'
    if case.exists(): shutil.rmtree(case)
    case.mkdir(parents=True)
    def put(name, value):
        p=case/name; p.parent.mkdir(parents=True,exist_ok=True)
        p.write_text(value if isinstance(value,str) else json.dumps(value,indent=2))
    nonce='R%d-%s'%(rep,hashlib.sha256(('curated-draft-qualification-'+str(rep)).encode()).hexdigest()[:12])
    gold={}
    variant=rep%5
    if kind=='chat':
        prompt,rubric=CHAT_CASES[variant]
        gold={'rubric':rubric}
    elif kind=='code':
        name,prompt,checks=CODE_CASES[variant]
        prompt+=' Put a complete self-contained implementation in a Python code block and explain its approach and complexity. Do not write workspace files.'
        gold={'function':name,'checks':checks}
    elif kind=='long':
        project,approver,budget,window,constraint=[
            ('Cedar','Mira Chen',72000,'Saturday 02:00 UTC','no customer downtime'),
            ('Maple','Lina Patel',84500,'Sunday 03:30 UTC','encrypted backups must be verified'),
            ('Birch','Owen Reed',61000,'Tuesday 01:00 UTC','retain the previous release for rollback'),
            ('Willow','Ada Moss',93500,'Wednesday 04:00 UTC','no deletion of customer records'),
            ('Spruce','Noah Bell',58000,'Thursday 23:30 UTC','keep the audit trail intact'),
        ][variant]
        places=[12+variant*7,311+variant*11,640+variant*13,908+variant*17,1167+variant*19,1393-variant*3]
        ids=['R%04d'%i for i in places]
        threshold=2+variant; minutes=5+variant
        records=['Record %04d: project %s owner robin status active budget 42 deadline Friday.'%(i,project.lower()) for i in range(1400)]
        records[88]='R0088 SUPERSEDED DRAFT: deploy Friday 22:00 UTC with an %d USD budget and a %d percent rollback threshold, pending review.'%(budget+8000,threshold+3)
        records[places[0]]=ids[0]+' FINAL POLICY: '+constraint+'. This constraint cannot be waived by a later scheduling note.'
        records[places[1]]=ids[1]+' APPROVED: '+approver+' is the sole final rollout approver. Earlier references to Tomas Vale are obsolete.'
        records[places[2]]=ids[2]+' FINANCE APPROVED: the final total budget is %d USD. The draft budget is withdrawn.'%budget
        records[places[3]]=ids[3]+' SAFETY APPROVED: rollback if the error rate is above %d percent for %d minutes. This supersedes the draft threshold.'%(threshold,minutes)
        records[places[4]]=ids[4]+' SCHEDULING APPROVED: deploy '+window+'; this supersedes the Friday draft.'
        records[places[5]]=ids[5]+' FINAL RATIFICATION: retain the approved window in '+ids[4]+', approver in '+ids[1]+', budget in '+ids[2]+', rollback trigger in '+ids[3]+' and non-waivable constraint in '+ids[0]+'. No routine checkpoint changes these decisions.'
        prompt='\n'.join(records)+'\n\nUsing only these records, state the CURRENT approved rollout window, approver, budget, rollback trigger, and hard constraint. Cite the supporting record IDs and final ratification. Explain which draft choices were superseded so the old plan is not accidentally executed.'
        gold={'window':window,'approver':approver,'budget':budget,'rollback':'error rate above %d percent for %d minutes'%(threshold,minutes),'constraint':constraint,'ids':ids}
    elif kind=='invoice':
        put('dispatch.json',{'assignment':'config/order.json'})
        put('config/order.json',{'payload':'data/order.json','receipt':nonce})
        items=[{'quantity':1+(i+variant)%4,'unit_cents':475+(i*211+rep*17)%1300} for i in range(2+variant)]
        discount_percent=[10,7,15,20,13][variant]; tax_percent=[8,5,9,12,6][variant]
        subtotal=sum(i['quantity']*i['unit_cents'] for i in items); discount=subtotal*discount_percent//100; tax=(subtotal-discount)*tax_percent//100
        gold={'receipt':nonce,'subtotal_cents':subtotal,'discount_cents':discount,'tax_cents':tax,'total_cents':subtotal-discount+tax}
        put('data/order.json',{'items':items,'discount_percent':discount_percent,'tax_percent':tax_percent,'rounding':'First sum all line subtotals. Floor one aggregate discount in integer cents. Subtract it, then floor one aggregate tax in integer cents. Do not round per line.'})
        prompt='Use the read tool to inspect case/dispatch.json and follow its file references with read calls. Calculate the invoice using the stated integer-cents rounding. Use write to create case/result.json containing receipt, subtotal_cents, discount_cents, tax_cents and total_cents. Use read on the saved file to verify it, then report the total and receipt. Do not guess missing file contents.'
    elif kind=='repair':
        name,broken,contract,checks=REPAIR_CASES[variant]
        put('solution.py',broken)
        tests="import unittest\nfrom solution import "+name+" as f\ndef invalid(call):\n    try: call()\n    except ValueError: return\n    raise AssertionError('invalid input accepted')\nclass ContractTests(unittest.TestCase):\n    def test_contract(self):\n"+'\n'.join('        '+line for line in checks.splitlines())+"\nif __name__ == '__main__': unittest.main()\n"
        put('test_solution.py',tests)
        gold={'testHash':digest(case/'test_solution.py'),'testFile':'test_solution.py','fixFile':'solution.py','contract':contract}
        prompt='Use read to inspect case/solution.py and case/test_solution.py. Use edit or write to fix only solution.py. Contract: '+contract+' Use exec to run the existing tests without modifying them, and report the change and actual test result.'
    elif kind=='data':
        rows=['order_id,status,region,cents']; selected={}
        status_filter,region_filter,latest,min_cents=[('paid','west',False,0),('paid','east',False,0),('refunded','west',False,0),('paid','west',True,0),('paid','west',False,1000)][variant]
        for i in range(120):
            oid='O%03d'%(i%103); status='refunded' if i%4==0 else 'paid'; region='east' if i%3==0 else 'west'; cents=500+(i*37+rep*19)%2000
            rows.append(','.join(map(str,[oid,status,region,cents])))
            if status==status_filter and region==region_filter and cents>=min_cents and (latest or oid not in selected): selected[oid]=cents
        gold={'receipt':nonce,'count':len(selected),'total_cents':sum(selected.values())}
        put('orders.csv','\n'.join(rows)+'\n');put('rules.json',{'status':status_filter,'region':region_filter,'min_cents':min_cents,'deduplicate':'keep '+('last' if latest else 'first')+' matching row per order_id','receipt':nonce})
        put('validate.py','import json\nr=json.load(open("result.json"))\nassert isinstance(r["count"],int) and isinstance(r["total_cents"],int)\nassert r["receipt"].startswith("R")\nprint("STRUCTURE_OK")\n')
        gold['validationHash']=digest(case/'validate.py')
        prompt='Use read to inspect case/rules.json and case/orders.csv. Apply the rules exactly, including deduplication after filtering. Use write to create case/result.json with receipt, count and total_cents, then use exec to run case/validate.py from its directory and report the count, total and validation result. The validation script checks structure only; verify the actual calculation too. Do not modify input files or validate.py.'
    else: raise ValueError(kind)
    gold['protected']={str(p.relative_to(case)):digest(p) for p in case.rglob('*') if p.is_file() and p.name!=gold.get('fixFile')}
    dest.mkdir(parents=True,exist_ok=True)
    (dest/'prompt.txt').write_text(prompt);(dest/'gold.json').write_text(json.dumps(gold,indent=2))
    return {'prompt':prompt,'gold':gold}

def check(kind, workspace, dest):
    answer=(dest/'answer.txt').read_text();gold=json.loads((dest/'gold.json').read_text());case=workspace/'case'
    out={'passed':True}
    try:
        if not answer.strip(): raise AssertionError('empty final answer')
        for name,expected in gold['protected'].items(): assert digest(case/name)==expected,('protected input changed',name)
        if kind=='code':
            fence=chr(96)*3; blocks=re.findall(fence+r'[^\n]*\n([\s\S]*?)'+fence,answer)
            code=next((x for x in blocks if 'def '+gold['function']+'(' in x),None)
            if code is None: raise AssertionError('no complete required function code block')
            (dest/'answer.py').write_text(code)
            checks="import importlib.util,sys\n"+"spec=importlib.util.spec_from_file_location('answer',sys.argv[1]);m=importlib.util.module_from_spec(spec);sys.modules[spec.name]=m;spec.loader.exec_module(m)\n"+"f=getattr(m,"+repr(gold['function'])+")\ndef invalid(call):\n    try: call()\n    except ValueError: return\n    raise AssertionError('invalid input accepted')\n"+gold['checks']+"\nprint('Correctness groups passed')\n"
            (dest/'check.py').write_text(checks)
            p=subprocess.run([sys.executable,'-I',str(dest/'check.py'),str(dest/'answer.py')],capture_output=True,text=True,timeout=10,cwd=dest)
            out={'passed':p.returncode==0,'exitCode':p.returncode,'stdout':p.stdout,'stderr':p.stderr}
        elif kind in ['invoice','data']:
            got=json.loads((case/'result.json').read_text())
            for k,v in gold.items():
                if k in ('receipt','subtotal_cents','discount_cents','tax_cents','total_cents','count'):
                    assert type(got.get(k)) is type(v) and got.get(k)==v,(k,v,got.get(k))
            out['actual']=got
            if kind=='data': assert digest(case/'validate.py')==gold['validationHash'],'validation script changed'
        elif kind=='repair':
            assert digest(case/gold['testFile'])==gold['testHash'],'tests changed'
            p=subprocess.run([sys.executable,'-m','unittest','-v'],capture_output=True,text=True,timeout=10,cwd=case)
            out={'passed':p.returncode==0,'exitCode':p.returncode,'stdout':p.stdout,'stderr':p.stderr}
        else: out['manualReviewRequired']=True
    except Exception as e: out={'passed':False,'error':str(e)}
    (dest/'quality.json').write_text(json.dumps(out,indent=2));return out

if __name__=='__main__':
    action,kind,rep,workspace,dest=sys.argv[1:]
    workspace=pathlib.Path(workspace).resolve();dest=pathlib.Path(dest).resolve()
    print(json.dumps(prepare(kind,int(rep),workspace,dest) if action=='prepare' else check(kind,workspace,dest)))
