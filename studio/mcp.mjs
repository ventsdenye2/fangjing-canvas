import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {readFile} from 'node:fs/promises';
import {basename,isAbsolute} from 'node:path';
import {deflateSync} from 'node:zlib';
import {base,ensureService,request} from './client.mjs';
import {actionTypes} from './server/actions.mjs';

const mcp=new McpServer({name:'fangjing-canvas',version:'1.0.0'});
const json=(data)=>({content:[{type:'text',text:JSON.stringify(data,(key,v)=>key==='cells'?{count:Object.keys(v).length}:v)}]});
function register(name,description,schema,fn){mcp.registerTool(name,{description,inputSchema:schema},async(args)=>{await ensureService();return fn(args);});}
const write=async a=>{const r=await request('/api/actions',a);return json({revision:r.state?.revision,result:r.result});};
register('studio_open','Start the shared local workspace. Show dashboard URL to user. If no key, prompt the user to enter Tripo API Key directly in its settings.',{},async()=>json({dashboard:base+'/dashboard',tripo:await request('/api/tripo/settings')}));
register('studio_inspect','Read project, board graph, selection, scene instances, models and job progress. Model cell counts are summarized.',{},async()=>json(await request('/api/state?summary=1')));
register('studio_import','Import user-selected absolute file paths on this computer, including OBJ with MTL/textures, GLB and Fangjing projects.',{paths:z.array(z.string()).min(1)},async({paths})=>{
 const files=[];for(const path of paths){if(!isAbsolute(path))throw Error('Use an absolute path');files.push({name:basename(path),data:(await readFile(path)).toString('base64')});}
 return write({type:'asset.import',files});
});
register('studio_action','Execute an editor operation. Inspect state for IDs. Use studio_help for fields. Return jobs immediately and poll studio_inspect. One undo entry per edit.',{type:z.enum(actionTypes),args:z.record(z.string(),z.unknown()).optional()},async({type,args})=>write({...args,type}));
register('studio_help','List commands and argument examples.',{},async()=>json({actions:actionTypes,guide:await readFile(new URL('./actions.md',import.meta.url),'utf8')}));
register('studio_view','Inspect a voxel asset visually from front, side or top. Coordinates in the image are model-local cells. Use to ground regional edits.',{modelId:z.string(),assetId:z.string().optional(),view:z.enum(['front','side','top'])},async({modelId,assetId,view})=>{
 const model=await request('/api/models/'+encodeURIComponent(modelId));const a=assetId?model.project.assets.find(x=>x.id===assetId):model.project.assets[0];if(!a)throw Error('Missing asset');
 const [u,v,d]=view==='top'?[0,2,1]:view==='side'?[2,1,0]:[0,1,2];const width=a.dimensions[u],height=a.dimensions[v],stride=1+width*3,raw=Buffer.alloc(stride*height,40),depth=new Float64Array(width*height).fill(-Infinity);
 for(let y=0;y<height;y++)raw[y*stride]=0;
 for(const [key,color] of Object.entries(a.cells)){const p=key.split(',').map(Number),x=p[u],y=height-1-p[v],index=y*width+x;if(p[d]<depth[index])continue;depth[index]=p[d];Buffer.from(color.slice(1,7),'hex').copy(raw,y*stride+1+3*x);}
 const {crc32}=await import('node:zlib');function chunk(name,data){const out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length);out.write(name,4);data.copy(out,8);out.writeUInt32BE(crc32(out.subarray(4,-4)),out.length-4);return out;}
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=2;
 const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
 return {content:[{type:'image',mimeType:'image/png',data:png.toString('base64')},{type:'text',text:JSON.stringify({assetId:a.id,dimensions:a.dimensions,rightAxis:'xyz'[u],upAxis:'xyz'[v],nearAxis:'xyz'[d]})}]};
});
await mcp.connect(new StdioServerTransport());
