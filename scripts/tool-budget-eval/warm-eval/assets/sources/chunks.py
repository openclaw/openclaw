import json
def chunks(s):
    # Split on character boundaries before the Linux single-argument limit, without losing bytes.
    out=[];cur=[];n=0
    for ch in s:
        k=len(json.dumps(ch,ensure_ascii=False).encode())-2
        if n+k>74000 and cur:out.append(''.join(cur));cur=[];n=0
        cur.append(ch);n+=k
    if cur:out.append(''.join(cur))
    assert ''.join(out)==s
    return out
