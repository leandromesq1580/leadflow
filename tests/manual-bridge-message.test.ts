import test from 'node:test'
import assert from 'node:assert/strict'
import * as bridge from '../src/lib/wa-bridge'
test('shared manual text transport uses one POST, bounded timeout, no sequence enrollment envelope and no retry', async()=>{
 const original=globalThis.fetch;const calls:RequestInit[]=[]
 globalThis.fetch=async(url,init)=>{assert.equal(url,'http://fixture.invalid/send');calls.push(init!);throw Error('offline simulated timeout')}
 try{
  assert.equal(typeof bridge.postManualBridgeMessage,'function')
  await assert.rejects(bridge.postManualBridgeMessage({url:'http://fixture.invalid',key:'fixture-key'},'15555550101','Hello',75000),/offline/)
  assert.equal(calls.length,1);assert.equal(calls[0].method,'POST');assert.ok(calls[0].signal)
  assert.deepEqual(JSON.parse(String(calls[0].body)),{number:'15555550101',message:'Hello'})
 }finally{globalThis.fetch=original}
})
