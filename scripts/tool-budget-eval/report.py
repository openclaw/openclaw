import csv,json,sys
from pathlib import Path
root=Path(sys.argv[1]).resolve()
spec=json.loads((Path(__file__).resolve().parent/'experiment.json').read_text())
fields=['suite','phase','model','budget_bytes','context','repetition','question_id','status','valid_measurement','answer','correct','right_tool_first','first_attempted_tool','first_successful_tool','requests','input_tokens','cached_input_tokens','cache_write_tokens','output_tokens','estimated_model_usd','cost_status','error','evidence']
rows=[]
for suite,control in [('knowledge',root/'controller'),('warm',root/'warm-runtime/controller')]:
    for file in sorted((control/'runs').glob('*/*.result.json')):
        if file.name=='block-result.json':continue
        r=json.loads(file.read_text())
        a=r.get('accounting',{})
        status=r.get('runStatus',r.get('status','unknown'))
        attempted=status not in ('not-started','not-recorded','setup-error')
        answer=r.get('answerText',r.get('answer'))
        if isinstance(answer,(dict,list)):answer=json.dumps(answer,ensure_ascii=False)
        error=r.get('harnessError') or r.get('error') or r.get('validity',{}).get('reasons')
        rows.append(dict(suite=suite,phase=r.get('phase','task'),model=r.get('model'),budget_bytes=r.get('budget'),context=r.get('context',r.get('runtimeWarmth','')),repetition=r.get('repetition'),question_id=r.get('questionId',r.get('taskId','')),status=status,valid_measurement=r.get('validity',{}).get('validMeasurement'),answer=answer,correct=r.get('correctness',{}).get('pass') if attempted else None,right_tool_first=r.get('right_tool_first',{}).get('pass') if attempted else None,first_attempted_tool=(r.get('first_attempted_tool') or {}).get('name'),first_successful_tool=(r.get('first_successful_domain_tool') or {}).get('target'),requests=r.get('requestCount',a.get('requests')),input_tokens=a.get('input'),cached_input_tokens=a.get('cacheRead'),cache_write_tokens=a.get('cacheWrite'),output_tokens=a.get('output'),estimated_model_usd=a.get('costUsd'),cost_status=a.get('costStatus','unknown'),error=json.dumps(error,ensure_ascii=False) if error else '',evidence=str(file.relative_to(root))))
for name,selected in [('results.csv',[r for r in rows if r['phase']!='primer']),('primers.csv',[r for r in rows if r['phase']=='primer'])]:
    with (root/name).open('w',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=fields);writer.writeheader();writer.writerows(selected)
measured=[r for r in rows if r['phase']!='primer']
valid=[r for r in measured if r['valid_measurement']]
run=json.loads((root/'controller/run.json').read_text()) if (root/'controller/run.json').exists() else {}
lines=['TOOL-BUDGET EVALUATION',f'Base: {spec["baseCommit"]}',f'Run complete: {run.get("complete",False)}',f'Valid measured rows: {len(valid)}/{spec["expectedMeasuredTrials"]}',f'Correct among valid rows: {sum(r["correct"] is True for r in valid)}',f'Primer rows retained: {sum(r["phase"]=="primer" for r in rows)}','Costs are per-request list-price estimates; unknown is blank, never zero.','Primer usage is separate. Genuine wrong answers remain in the data.','New Knowledge questions; recovered original warm fixtures and exact primer chunks.','Full provider captures, histories and oracles remain under each controller directory.']
if run.get('error'):lines+=['Failure: '+run['error']]
(root/'summary.txt').write_text('\n'.join(lines)+'\n')
print('Reports: '+str(root/'results.csv')+', '+str(root/'primers.csv')+', '+str(root/'summary.txt'))
