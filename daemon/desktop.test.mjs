// Launch the REAL Node sidecar in desktop mode on an ephemeral loopback port.
// No OS input and no Hugging Face network requests: all execution stays dry-run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

async function ephemeralPort() {
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
  return port;
}

test('desktop sidecar: automatic session pairing, owner-only safety switch, fail-closed stop, clean shutdown', {timeout:15000}, async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'canopy-desktop-'));
  const port=await ephemeralPort();
  const token=crypto.randomBytes(32).toString('hex');
  const owner=crypto.randomBytes(32).toString('hex');
  const session=crypto.randomBytes(16).toString('hex');
  const child=spawn(process.env.CANOPY_SIDECAR||process.execPath,[fileURLToPath(new URL('./index.mjs',import.meta.url)),'serve'],{
    env:{...process.env,CANOPY_PORT:String(port),CANOPY_DATA_DIR:dir,CANOPY_DESKTOP:'1',CANOPY_DRY_RUN:'1',
      CANOPY_TOKEN:token,CANOPY_OWNER_TOKEN:owner,CANOPY_SESSION_ID:session},
    stdio:'ignore',windowsHide:true,
  });
  const base=`http://127.0.0.1:${port}`;
  const call=async (route,{method='GET',auth=true,ownerAuth=false,body,origin}={})=>{
    const headers={...(auth?{Authorization:`Bearer ${token}`}:{Just:'a test'}),
      ...(ownerAuth?{'X-Canopy-Owner':owner}:{}),...(body?{'Content-Type':'application/json'}:{}),
      ...(origin?{Origin:origin}:{})};
    const r=await fetch(base+route,{method,headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(2500)});
    return {status:r.status,json:await r.json().catch(()=>null),headers:r.headers};
  };
  try {
    let ready=false;
    for(let i=0;i<80;i++) {
      if(child.exitCode!==null) throw new Error(`Sidecar exited before pairing: ${child.exitCode}`);
      try { if((await call('/api/status',{auth:false})).json?.instanceId===session) {ready=true;break;} }catch{}
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.ok(ready,'sidecar should become ready and publish its session marker');
    assert.equal((await call('/api/status',{auth:false})).json.paired,false);
    assert.equal((await call('/api/status')).json.paired,true);
    assert.equal((await call('/api/status')).json.dryRun,true);
    assert.equal((await call('/api/history',{auth:false})).status,401);
    assert.equal((await call('/api/history',{origin:'https://not-canopy.test'})).headers.get('access-control-allow-origin'),null);
    assert.equal((await call('/api/settings',{method:'POST',body:{dryRun:false}})).status,403);
    assert.equal((await call('/api/exec',{method:'POST',body:{action:{kind:'hotkey',keys:['ctrl','delete']}}})).status,403);
    assert.equal((await call('/api/shutdown',{method:'POST',body:{}})).status,403);
    assert.equal((await call('/api/hf/connect',{method:'POST',body:{token:'hf_'+ 'a'.repeat(30)}})).status,403);
    const pending=await call('/api/run',{method:'POST',body:{cmd:'press Ctrl+Delete',approved:false,rules:['delete']}});
    assert.equal(pending.json.status,'pending');
    assert.ok(pending.json.reasons.includes('File deletion'));
    assert.equal((await call('/api/stop',{method:'POST',body:{}})).json.killed,true);
    assert.equal((await call('/api/run',{method:'POST',body:{cmd:'press Ctrl+Delete',approved:true}})).json.status,'blocked');
    assert.equal((await call('/api/settings',{method:'POST',ownerAuth:true,body:{dryRun:false}})).json.dryRun,false);
    assert.equal((await call('/api/settings',{method:'POST',body:{dryRun:true}})).json.dryRun,true);
    const rehearsed=await call('/api/run',{method:'POST',body:{cmd:'open notepad'}});
    assert.equal(rehearsed.json.status,'dry-run');
    assert.equal(await fs.stat(path.join(dir,'token.json')).catch(()=>null),null,'desktop token never persisted');
    assert.equal((await call('/api/shutdown',{method:'POST',ownerAuth:true,body:{}})).status,200);
    let exitTimer;
    try {
      await Promise.race([once(child,'exit'),new Promise((_,reject)=>{ exitTimer=setTimeout(()=>reject(new Error('sidecar did not exit')),3000); })]);
    } finally { clearTimeout(exitTimer); }
    assert.ok((await fs.readdir(dir)).includes('canopy.sqlite'));
    const db=await fs.readFile(path.join(dir,'canopy.sqlite'));
    assert.equal(db.includes(token),false,'session token must never enter SQLite');
    assert.equal(db.includes(owner),false,'owner token must never enter SQLite');
  } finally {
    if(child.exitCode===null) child.kill();
    await fs.rm(dir,{recursive:true,force:true});
  }
});
