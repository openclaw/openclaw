import hashlib
import json
from pathlib import Path

F = "src/worker/worker.fresh-owner-settled-answer.test.ts"
PIN = "e033ae5c1b813ddfb172e321def784129d4bc927"
PLAN = "9bf0fb0db3551a5a066fd740f9da76d94992a110a3537c6e916e5294d41baa94"
IMAGE = "sha256:d8e19ba36e1441fcd3f8a6d3d84c1eeb713ed5f1f46476918b9c3c1c6e765ead"
FIXTURE = "74b5e2349330d4ac1db64e9a88030568e99307838b102e1fc30c25d4f6e8ed60"
LOCK = "295f7048f08323653002d5de898f944dd83fd25b167ae6793a3372296aff32f1"
ARGV = ["node","scripts/run-vitest.mjs","--isolated-image",IMAGE,"run","--configLoader",
        "runner","--maxWorkers=1","--no-file-parallelism","--reporter=verbose",F]
TITLE = "observes a fresh owner's durable answer only after the original execution settled"
REPO_DIGEST = "mcr.microsoft.com/playwright@sha256:47b510dd9230bf0b9bfc9b20102241e577ea7a99334ab4c3ca19f19770e9b8ea"

def need(value, why):
    if not value: raise ValueError(why)

def data(path):
    need(path.resolve() == path and path.is_file(), "missing or aliased file "+path.name)
    return json.loads(path.read_bytes())

def sha(path):
    need(path.resolve() == path and path.is_file(), "missing or aliased bytes "+path.name)
    with path.open("rb") as fp: return hashlib.file_digest(fp,"sha256").hexdigest()

def fresh(path, obj):
    with path.open("x") as fp: json.dump(obj,fp,indent=2); fp.write("\n")

