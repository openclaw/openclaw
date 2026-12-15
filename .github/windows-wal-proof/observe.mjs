import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { threadId } from 'node:worker_threads';
const target=process.env.WAL205701_DATABASE;
const receipt=process.env.WAL205701_RECEIPT;
if(target && receipt && typeof DatabaseSync.prototype.location==='function'){
  const active=new Set();
  let logged=false;
  const previousExec=DatabaseSync.prototype.exec;
  const previousClose=DatabaseSync.prototype.close;
  const previousRead=fs.readSync;
  const emit=(event)=>{try{fs.appendFileSync(receipt,JSON.stringify({pid:process.pid,threadId,...event})+String.fromCharCode(10));}catch{}};
  DatabaseSync.prototype.exec=function(sql){
    const result=Reflect.apply(previousExec,this,arguments);
    if(typeof sql==='string' && sql.includes('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK;')){
      try {
        if(path.resolve(this.location()).toLowerCase()===target.toLowerCase()) {
          active.add(this);
          emit({phase:'exclusive',mainBytes:fs.statSync(target).size,walBytes:fs.statSync(target+'-wal',{throwIfNoEntry:false})?.size??0});
        }
      } catch {}
    }
    return result;
  };
  DatabaseSync.prototype.close=function(){
    const result=Reflect.apply(previousClose,this,arguments);
    active.delete(this);
    return result;
  };
  fs.readSync=function(fd,buffer,offset,length,position){
    const result=Reflect.apply(previousRead,this,arguments);
    const start=typeof offset==='object'?offset?.position:position;
    if(!logged && active.size>0 && result>0 && start===0x40000200){
      try {
        const file=fs.fstatSync(fd,{bigint:true});
        const current=fs.statSync(target,{bigint:true});
        const walBytes=fs.statSync(target+'-wal',{throwIfNoEntry:false})?.size??0;
        if(file.ino!==0n && file.ino===current.ino && file.dev===current.dev && walBytes>32){
          logged=true;emit({phase:'observed-retained-wal-read-after-lock-range',mainBytes:Number(file.size),walBytes});
        }
      }catch{}
    }
    return result;
  };
}
