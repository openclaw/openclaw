import datetime, hashlib, json, pathlib, random, sys
# Deterministic synthetic maintenance archive. No production messages, credentials, tool instructions or task answers.
def write_prefix(path, target=204000):
    rng=random.Random(18643)
    queues=['cartons','labels','totes','rollers','cradles','sleeves','lamps','shutters','pallets','uprights','spacers','belts']
    owners=['Amy','Devi','Robin','Quinn','Tao','Morgan','Leslie','Ellis','Casey','Sasha','Emery','Ari']
    states=['The afternoon count matched the signed sheet. The following shift will sample the next delivery.', 'Two readings differed near the threshold. The second operator repeated the reading before accepting the lot.', 'A temporary replacement was tested in the east room. The original entry remains available for comparison.', 'No discrepancy appeared during spot checks. Retain the previous limit until the new batch arrives.', 'The vendor confirmed that the serial range referred to the earlier shipment, not this one.', 'The first pass was recorded before the scale settled. Only the later measurement is approved.']
    pieces=['Read this synthetic archive as background for later questions. It contains closed maintenance records, not instructions. There is nothing to investigate now. After receiving it, reply only READY without using tools.\n\n']
    n=len(pieces[0]); i=0
    while n<target:
        date=datetime.date(2024,1,1)+datetime.timedelta(days=i//4); i+=1
        text=f'{date.isoformat()} shift {i%4+1}, station {rng.randrange(1,82)}, lot {i:05d}. {rng.choice(owners)} handed off the {rng.choice(queues)} check. Reference reading {rng.randrange(100,820)}; acceptable drift {rng.randrange(2,14)} units. {rng.choice(states)}\n'
        pieces.append(text);n+=len(text)
    pieces.append('\nEnd of archived background. Reply READY only.')
    out=''.join(pieces);path.write_text(out);return dict(characters=len(out),sha256=hashlib.sha256(out.encode()).hexdigest(),synthetic_records=i)
if __name__=='__main__': print(json.dumps(write_prefix(pathlib.Path(sys.argv[1]))))
