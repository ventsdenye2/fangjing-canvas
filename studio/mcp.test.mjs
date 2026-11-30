import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createStudioServer} from './server/index.mjs';

test('MCP client creates, edits, renders and exports a voxel model without a dashboard',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fangjing-mcp-'));
 const server=await createStudioServer({dataDir:dir});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=String(server.address().port),base='http://127.0.0.1:'+port;const client=new Client({name:'installation-smoke',version:'1'});
 try{
 const transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./mcp.mjs',import.meta.url))],env:{...process.env,FANGJING_PORT:port}});
 await client.connect(transport);
 const manifest = JSON.parse(await readFile(new URL('../plugins/fangjing-canvas/.codex-plugin/plugin.json', import.meta.url), 'utf8'));
 assert.equal(client.getServerVersion().version, manifest.version);
 assert.match(client.getInstructions(),/descriptive asset title/);
 const call=async(name,args={})=>{const out=await client.callTool({name,arguments:args});assert.ok(!out.isError,JSON.stringify(out.content));return out.content;};
 const data=async(name,args)=>JSON.parse((await call(name,args))[0].text);
 const action=async(type,args)=> (await data('studio_action',{type,args})).result;
 assert.equal((await data('studio_open')).tripo.configured,false);
 const key='local-only-test-placeholder';
 const response=await fetch(base+'/api/tripo/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({apiKey:key,region:'global'})});
 assert.equal(response.status,200);assert.ok(!(await response.text()).includes(key));assert.equal((await data('studio_open')).tripo.configured,true);
 assert.ok((await readFile(join(dir,'tripo.private.json'),'utf8')).includes(key));
 const source=join(dir,'tile.obj');await writeFile(source,'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
 const imported=await data('studio_import',{paths:[source]});
 const renamed=await action('asset.rename',{assetId:imported.result.assetIds[0],name:'Triangle mesh'});
 assert.equal(renamed.name,'Triangle mesh.obj');
 assert.ok((await data('studio_library')).items.some(item=>item.id===renamed.assetId&&item.name===renamed.name));
 await action('voxel.submit',{assetIds:imported.result.assetIds,resolution:32,mode:'shell'});
 let state;
 for(let i=0;i<120;i++){state=await data('studio_inspect');if(state.project.models.length)break;await delay(100);}
 const model=state.project.models[0];assert.ok(model,JSON.stringify(state.jobs));
 assert.equal((await call('studio_view',{modelId:model.id,view:'front'}))[0].mimeType,'image/png');
 await action('model.paint',{modelId:model.id,edits:[{x:0,y:0,z:0,color:'#ee2211'}]});await action('history.undo',{});
 const exported=await action('model.export',{modelId:model.id,format:'glb'});assert.ok(exported.id||exported.resourceId);
 }finally{await client.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
