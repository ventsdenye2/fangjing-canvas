import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MockAgent,setGlobalDispatcher,getGlobalDispatcher} from 'undici';
import {runTripo} from './tripo.mjs';
import {createStudioServer} from './server/index.mjs';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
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

test('overseas v3 rig check, local-model rigging and retarget write back only their own results', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'fangjing-rig-'));
 const previous = getGlobalDispatcher();
 const priorProxy = Object.fromEntries(['HTTPS_PROXY', 'https_proxy'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
 delete process.env.HTTPS_PROXY;
 delete process.env.https_proxy;
 const mock = new MockAgent();
 mock.disableNetConnect();
 mock.enableNetConnect(/^127\.0\.0\.1:\d+$/);
 setGlobalDispatcher(mock);
 let server;
 try {
  await writeFile(join(dir, 'tripo.private.json'), JSON.stringify({region:'global',keys:{global:'fake-rig-key'},proxy:''}));
  const provider = mock.get('https://openapi.tripo3d.ai');
  const auth = {authorization:'Bearer fake-rig-key'};
  function interceptOperation(path, taskId, expected, type, output) {
   provider.intercept({path:'/v3/animations/' + path, method:'POST', headers:auth, body(value) {
    assert.deepEqual(JSON.parse(value), expected);
    return true;
   }}).reply(200, {code:0, data:{task_id:taskId}});
   provider.intercept({path:'/v3/tasks/' + taskId, method:'GET', headers:auth}).reply(200, {code:0, data:{task_id:taskId, type, status:'success', output}});
  }
  interceptOperation('rig-check', 'check-task', {input:'generated-task'}, 'animate_prerigcheck', {riggable:true,rig_type:'biped'});
  provider.intercept({path:'/v3/files', method:'POST', headers: {...auth,'content-type':/^multipart\/form-data; boundary=/}}).reply(200, {code:0,data:{file_token:'file_model'}});
  interceptOperation('rig', 'rig-task', {input:'file_model',out_format:'fbx',model:'v3.0-20260909',rig_type:'biped',spec:'mixamo'}, 'animate_rig', {model_url:'https://assets.example.org/rigged?sig=test'});
  interceptOperation('retarget', 'animation-task', {input:'rig-task',out_format:'glb',animations:['preset:idle','preset:walk'],animate_in_place:true}, 'animate_retarget', {model_url:'https://assets.example.org/animated.glb?sig=test'});
  const downloads = mock.get('https://assets.example.org');
  const download = (path, bytes) => downloads.intercept({path}).reply((opts) => {
   assert.ok(!JSON.stringify(opts.headers).includes('fake-rig-key'));
   return {statusCode:200, data:bytes};
  });
  download('/rigged?sig=test', 'Kaydara FBX Binary  \0');
  download('/animated.glb?sig=test', 'glTFanimation');

  server = await createStudioServer({dataDir:dir});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function action(type, args, status = 200) {
   const response = await fetch(`${origin}/api/actions`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type,...args})});
   const result = await response.json();
   assert.equal(response.status, status, result.error);
   return result.result;
  }
  const state = async () => (await fetch(`${origin}/api/state`)).json();
  async function completed({jobId}) {
   for (let i = 0; i < 200; i++) {
    const entry = (await state()).jobs.find(({id}) => id === jobId);
    if (entry.status === 'succeeded') return entry;
    if (entry.status === 'failed') assert.fail(entry.error);
    await delay(10);
   }
   assert.fail('Job did not finish');
  }
  const {assetIds:[assetId]} = await action('asset.import', {files:[{name:'original.glb',data:Buffer.from('glTFmodel').toString('base64')}]});
  const board = await action('board.create', {name:'Rig test board'});
  const originNode = {id:'model',type:'model3d',title:'Original',metadata:{content:`/api/resources/${assetId}`,resourceId:assetId,prompt:'original prompt'}};
  await action('board.node.upsert', {boardId:board.id,node:originNode});
  const context = {boardId:board.id,nodeId:originNode.id};
  const model = async () => (await state()).project.boards[0].nodes[0];

  await action('tripo.submit', {operation:'animations/rig-check',prompt:'not a model source'}, 400);
  await action('tripo.submit', {operation:'animations/rig',input:'generated-task',assetId}, 400);
  await action('tripo.submit', {operation:'animations/retarget',assetId,parameters:{animation:'preset:walk'}}, 400);
  await action('tripo.submit', {operation:'animations/retarget',input:'rig-task',parameters:{animation:'preset:walk',animations:['preset:idle']}}, 400);

  const check = await completed(await action('tripo.submit', {...context,operation:'animations/rig-check',input:'generated-task'}));
  assert.equal(check.result.riggable, true);
  assert.equal(check.result.rigType, 'biped');
  assert.equal((await model()).metadata.content, originNode.metadata.content);
  assert.deepEqual((await model()).metadata.tripoRigCheck, {riggable:true,rigType:'biped',taskId:'check-task'});
  const checkOutput = await fetch(`${origin}/api/resources/${check.assetIds[0]}`);
  assert.deepEqual(await checkOutput.json(), {riggable:true,rig_type:'biped'});

  const rig = await completed(await action('tripo.submit', {...context,operation:'animations/rig',assetId,parameters:{model:'v3.0-20260909',rig_type:'biped',spec:'mixamo',out_format:'fbx'}}));
  assert.equal((await model()).metadata.model3dSourceTaskId, 'rig-task');
  assert.equal((await model()).metadata.model3dTaskKind, 'rig');
  assert.equal((await model()).metadata.model3dRigType, 'biped');
  assert.equal((await model()).title, 'Original');
  const fbx = await fetch(`${origin}/api/resources/${rig.assetIds[0]}`);
  assert.equal(fbx.headers.get('content-type'), 'application/x-fbx');
  assert.match(fbx.headers.get('content-disposition'), /\.fbx$/);

  const animated = await completed(await action('tripo.submit', {...context,operation:'animations/retarget',parameters:{input:rig.taskId,out_format:'glb',animations:['preset:idle','preset:walk'],animate_in_place:true}}));
  assert.equal((await model()).metadata.model3dSourceTaskId, 'animation-task');
  assert.equal((await model()).metadata.model3dTaskKind, 'retarget');
  assert.equal((await model()).metadata.prompt, 'original prompt');
  const final = await state();
  assert.equal(final.project.boards[0].nodes.length, 1);
  assert.equal(final.project.assets.find(({id}) => id === rig.assetIds[0]).name, 'original · 绑定模型.fbx');
  assert.equal(final.project.assets.find(({id}) => id === animated.assetIds[0]).name, 'original · 绑定模型 · 动画模型.glb');
  assert.deepEqual(final.project.assets.find(({id}) => id === animated.assetIds[0]).metadata.animations, ['preset:idle','preset:walk']);
  const glb = await fetch(`${origin}/api/resources/${animated.assetIds[0]}`);
  assert.equal(glb.headers.get('content-type'), 'model/gltf-binary');
  assert.equal(await glb.text(), 'glTFanimation');
  mock.assertNoPendingInterceptors();
 } finally {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  setGlobalDispatcher(previous);
  Object.assign(process.env, priorProxy);
  await mock.close();
  await rm(dir, {recursive:true,force:true});
 }
});
