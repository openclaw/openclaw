import importlib.util,json,pathlib,subprocess,sys,tempfile
root=pathlib.Path(__file__).resolve().parent
sys.path.insert(0,str(root))
import fixtures
with tempfile.TemporaryDirectory(prefix='draft-fixtures-',dir=root) as tmp:
    base=pathlib.Path(tmp);workspace=base/'workspace';workspace.mkdir()
    for variant in range(5):
        for kind in ['chat','code','long','invoice','repair','data']:
            dest=base/(kind+'-'+str(variant));prepared=fixtures.prepare(kind,variant,workspace,dest);gold=prepared['gold'];case=workspace/'case'
            assert prepared['prompt'].strip()
            for name,expected in gold['protected'].items():assert fixtures.digest(case/name)==expected
            if kind=='code':
                compile(gold['checks'],'gold','exec')
                fence=chr(96)*3
                answer=chr(10).join([fence+'python','def '+gold['function']+'(*args):','    return None',fence,''])
                (dest/'answer.txt').write_text(answer)
                result=fixtures.check(kind,workspace,dest)
                assert not result['passed'] and (dest/'check.py').exists(),result
                assert 'AssertionError' in result.get('stderr',''),result
            elif kind=='repair':
                compile((case/'solution.py').read_text(),'broken','exec')
                compile((case/'test_solution.py').read_text(),'tests','exec')
                p=subprocess.run([sys.executable,'-m','unittest','-v'],cwd=case,capture_output=True,text=True,timeout=10)
                assert p.returncode!=0 and 'AssertionError' in p.stderr,(kind,variant,p.stdout,p.stderr)
            elif kind in ['invoice','data']:
                keys=['receipt','subtotal_cents','discount_cents','tax_cents','total_cents','count']
                (case/'result.json').write_text(json.dumps({k:v for k,v in gold.items() if k in keys}))
                (dest/'answer.txt').write_text('Reference fixture output')
                result=fixtures.check(kind,workspace,dest);assert result['passed'],result
            else:
                assert gold.get('rubric') or len(gold.get('ids',[]))==6
print('30 fixture variants checked; malformed code and broken implementations fail their contracts.')
