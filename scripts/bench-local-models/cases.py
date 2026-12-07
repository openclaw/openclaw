CODE_CASES = [
    (
        "merge_intervals",
        "Write merge_intervals(intervals) in Python for inclusive integer-endpoint intervals. Merge overlaps and shared endpoints, but not merely adjacent integers. Return sorted tuples; handle empty input, negatives and duplicates; reject reversed intervals with ValueError; do not mutate the input.",
        "cases=[([],[]),([(1,3),(2,6),(8,10)],[(1,6),(8,10)]),([(1,2),(2,3)],[(1,3)]),([(1,2),(3,4)],[(1,2),(3,4)]),([(-5,-3),(-4,0)],[(-5,0)]),([(2,2),(2,2)],[(2,2)]),([(5,8),(1,3),(2,4)],[(1,4),(5,8)])]\nfor a,b in cases:\n old=a.copy();assert f(a)==b;assert a==old\ninvalid(lambda:f([(3,1)]))",
    ),
    (
        "stable_unique",
        "Write stable_unique(items, key) in Python. Return a new list containing the first item for each distinct hashable key(item), preserving encounter order. Accept an iterable, including a one-shot generator. Do not sort or mutate the input items.",
        "assert f([],lambda x:x)==[]\nassert f([3,1,3,2,1],lambda x:x)==[3,1,2]\nassert f((x for x in [2,2,1]),lambda x:x)==[2,1]\na=[{'id':2,'v':'first'},{'id':1,'v':'one'},{'id':2,'v':'last'}];old=[x.copy() for x in a]\nassert f(a,lambda x:x['id'])==a[:2];assert a==old\nassert f([0,1,2,3],lambda x:x%2)==[0,1]",
    ),
    (
        "topological_order",
        "Write topological_order(graph) in Python. The dict maps string vertices to lists of outgoing neighbors. Include vertices appearing only as neighbors. Return a topological order, choosing the lexicographically smallest currently available vertex at every step. Duplicate edges count once. Raise ValueError for a cycle, including a self-loop. Do not mutate graph.",
        "assert f({})==[]\nassert f({'b':['c'],'a':['c']})==['a','b','c']\nassert f({'b':[],'a':['b'],'z':[]})==['a','b','z']\na={'a':['b','b'],'c':['b']};old={k:v.copy() for k,v in a.items()}\nassert f(a)==['a','c','b'];assert a==old\ninvalid(lambda:f({'a':['a']}))\ninvalid(lambda:f({'a':['b'],'b':['a']}))",
    ),
    (
        "allocate_cents",
        "Write allocate_cents(total, weights) in Python. Use only integer arithmetic to divide a nonnegative integer total proportionally across a nonempty list of nonnegative integer weights with positive sum. Floor each share, then give remaining cents to largest remainders; ties go to lower input indexes. Reject booleans, non-integers and invalid ranges with ValueError. Return a new integer list and do not mutate weights.",
        "assert f(10,[1,1,1])==[4,3,3]\nassert f(101,[1,2,3])==[17,34,50]\nassert f(7,[0,1])==[0,7]\nassert f(0,[1,1])==[0,0]\nw=[1,2];assert sum(f(10**30+1,w))==10**30+1;assert w==[1,2]\nfor t,w in [(-1,[1]),(True,[1]),(1,[]),(1,[0,0]),(1,[True]),(1,[1.5]),(1.0,[1]),(1,[-1,2])]:invalid(lambda:f(t,w))",
    ),
    (
        "parse_duration",
        "Write parse_duration(text) in Python. Accept one or more nonnegative integer amounts followed immediately by lowercase h, m or s, in any order, each unit at most once. Leading/trailing whitespace is allowed, but no internal whitespace, signs, decimals or other characters. Minute/second amounts need not be below 60. Return integer seconds. Reject invalid or non-string input with ValueError.",
        "assert f('2h3m4s')==7384\nassert f(' 3m2h ')==7380\nassert f('1h90m')==9000\nassert f('0s')==0 and type(f('0s')) is int\nfor x in ['', ' ', '1h1h', '1H', '1.5h', '-1s', '1 m', '12', 4, None]:invalid(lambda:f(x))",
    ),
]

CHAT_CASES = [
    ("I am replacing an unbounded background-job queue in a small web service. Explain when a bounded queue is better, the tradeoffs, how to choose initial capacity, and what to measure and do when it fills. Give practical advice.", ["boundedness is separate from durability", "backpressure and overload policy", "capacity based on measured work and latency", "no loss-free or stability guarantee"]),
    ("Four workers each complete exactly one job every 80 ms. The steady arrival rate is 40 jobs/second. A burst leaves 100 jobs waiting, and steady arrivals continue. Using a fluid-rate approximation, explain maximum service rate, utilization and net backlog drain time under these assumptions. Then explain why a queue capacity alone cannot guarantee a production latency percentile.", ["service rate 50 jobs/second", "utilization 80 percent", "net drain 10 jobs/second", "100-job excess drains in 10 seconds", "variable arrivals/service invalidate a percentile guarantee"]),
    ("A dashboard receives state snapshots faster than it can render them. Only the newest pending snapshot matters, and rendering the current snapshot may already be underway. Compare drop-newest, drop-oldest and replacing a single pending snapshot. Recommend a bounded policy and explain what happens to in-progress work.", ["retain newest pending state", "drop-newest retains stale pending state", "do not claim cancelling in-progress work is always safe"]),
    ("A worker charges a payment provider, then crashes before marking its queued job complete. The queue is durable and retries the job. Explain why boundedness and durability do not make this exactly-once, and give a practical idempotency and reconciliation design without promising an impossible guarantee.", ["retry can duplicate external effect", "stable operation id/idempotency key", "persist/reconcile uncertain outcomes", "boundedness does not imply durability or exactly-once"]),
    ("Our service has a bounded FIFO job queue. A teammate says FIFO guarantees that every submitted job will run and that higher-priority work cannot starve anything. Explain what FIFO actually guarantees for accepted jobs, what overload/admission can change, and how priority queues differ.", ["FIFO orders accepted queued work", "rejection and cancellation can prevent execution", "priority scheduling can starve low priority work", "boundedness is not an unconditional execution guarantee"]),
]

REPAIR_CASES = [
    ("total_cents", "def total_cents(unit_cents, quantity, discount_percent):\n    return round(unit_cents * quantity * (1 - discount_percent / 100))\n",
     "Nonnegative integer unit_cents and quantity, integer discount_percent from 0 to 100. Reject booleans, floats and invalid ranges with ValueError. Compute integer subtotal, floor the aggregate discount in cents, then subtract it.",
     "assert f(101,1,50)==51\nassert f(101,3,10)==273\nassert f(125,4,0)==500\nassert f(0,0,100)==0\nfor args in [(100,-1,0),(100,2,101),(True,2,0),(100,False,0),(100,2,1.5)]:invalid(lambda:f(*args))"),
    ("normalize_slug", "def normalize_slug(text):\n    return text.lower().replace(' ', '-')\n",
     "Accept strings only, otherwise ValueError. Lowercase ASCII A-Z; replace each run of characters outside ASCII a-z and 0-9 with one hyphen, then strip leading/trailing hyphens. Do not transliterate non-ASCII letters. An empty result is the empty string.",
     "assert f('Hi__There!')=='hi-there'\nassert f('  A  B  ')== 'a-b'\nassert f('Héllo42')=='h-llo42'\nassert f('---')==''\nassert f('0')=='0'\ninvalid(lambda:f(None))\ninvalid(lambda:f(42))"),
    ("chunked", "def chunked(items, size):\n    return [items[i:i+size] for i in range(0, len(items)-size+1, size)]\n",
     "Accept a list and a positive integer size, rejecting booleans and non-integer sizes with ValueError. Return new list chunks in order, including a final short chunk. Empty input returns an empty list. Do not mutate items.",
     "a=[1,2,3,4,5];assert f(a,2)==[[1,2],[3,4],[5]];assert a==[1,2,3,4,5]\nassert f([],2)==[]\nassert f([1],3)==[[1]]\nfor size in [0,-1,True,1.5]:invalid(lambda:f([1,2],size))"),
    ("clamp_value", "def clamp_value(value, low, high):\n    return min(low, max(high, value))\n",
     "Accept finite int/float value, low and high, but reject booleans and other types with ValueError. Require low <= high. Return value clamped to the inclusive bounds. Reject NaN and infinities.",
     "assert f(5,0,10)==5\nassert f(-1,0,10)==0\nassert f(11,0,10)==10\nassert f(0,2,2)==2\nassert f(1.5,0.5,2.5)==1.5\nfor args in [(1,3,2),(True,0,2),(1,0,float('inf')),(float('nan'),0,2)]:invalid(lambda:f(*args))"),
    ("weighted_mean", "def weighted_mean(values, weights):\n    return sum(values) / len(values)\n",
     "Accept equal-length nonempty lists of finite int/float values and nonnegative finite int/float weights with positive total weight. Reject booleans, invalid types/ranges, NaN and infinities with ValueError. Return the weighted arithmetic mean; do not mutate the lists.",
     "assert f([2,8],[1,3])==6.5\nassert f([2,8],[0,1])==8\na=[1,3];w=[1,1];assert f(a,w)==2;assert a==[1,3] and w==[1,1]\nfor a,w in [([],[]),([1],[0]),([1,2],[1]),([1],[-1]),([True],[1]),([1],[float('nan')])]:invalid(lambda:f(a,w))"),
]
