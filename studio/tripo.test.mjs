import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MockAgent,setGlobalDispatcher,getGlobalDispatcher} from 'undici';
import {runTripo} from './tripo.mjs';
test('v3 task IDs persist before polling, download has no authorization header',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fangjing-provider-'));const previous=getGlobalDispatcher();
 const mock=new MockAgent();mock.disableNetConnect();setGlobalDispatcher(mock);
 try{
 await writeFile(join(dir,'tripo.private.json'),JSON.stringify({region:'cn',keys:{cn:'example-test-value'},proxy:''}));
 const api=mock.get('https://openapi.tripo3d.com');
 api.intercept({path:'/v3/generation/text-to-model',method:'POST',headers:{authorization:'Bearer example-test-value'}}).reply(200,{code:0,data:{task_id:'test-model'}});
 api.intercept({path:'/v3/tasks/test-model',method:'GET'}).reply(200,{code:0,data:{status:'success',output:{model_url:'https://assets.example.org/test.glb'}}});
 mock.get('https://assets.example.org').intercept({path:'/test.glb'}).reply(opts=>{assert.ok(!JSON.stringify(opts.headers).includes('example-test-value'));return {statusCode:200,data:'glTFtest'};});
 let submitted;const results=await runTripo({prompt:'test'},{dataDir:dir,onTaskId:id=>{submitted=id;}});
 assert.equal(submitted,'test-model');assert.equal(results[0].mime,'model/gltf-binary');mock.assertNoPendingInterceptors();
 }finally{setGlobalDispatcher(previous);await mock.close();await rm(dir,{force:true,recursive:true});}
});
