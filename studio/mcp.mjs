import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {readFile} from 'node:fs/promises';
import {basename,isAbsolute} from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {base,ensureService,request} from './client.mjs';
import {actionTypes} from './server/actions.mjs';

const mcp=new McpServer({name:'fangjing-canvas',version:'1.1.4'}, {instructions:'Open the canvas for the user. Consult existing project documents for context, then use document.save to maintain a concise private project summary of confirmed creative decisions, asset roles and unfinished work. Do this autonomously after meaningful changes. Never store credentials in documents. Generated and imported assets belong to the shared library. When submitting a Tripo job, pass name as a short, descriptive asset title based on the user’s prompt or the source asset and intended operation, using the user’s language. To rename an existing asset, inspect studio_library and use asset.rename with its assetId. Voxel conversion and model generation automatically add a linked result node in the active canvas. Read activeBoardId from studio_inspect. Pass boardId and the source nodeId when targeting a specific workflow. Avoid adding a second result node. For scene and voxel editing use the director on the same canvas.'});
const json=(data)=>({content:[{type:'text',text:JSON.stringify(data,(key,v)=>key==='cells'?{count:Object.keys(v).length}:v)}]});
function register(name,description,schema,fn){mcp.registerTool(name,{description,inputSchema:schema},async(args)=>{await ensureService();return fn(args);});}
const write=async a=>{const r=await request('/api/actions?summary=1',a);return json({revision:r.state?.revision,result:r.result});};
register('studio_open','Open the shared canvas. Show its URL. Only ask for a Tripo key when configured is false. The user enters it directly in canvas settings.',{},async()=>json({canvas:base+'/',dashboard:base+'/dashboard',tripo:await request('/api/tripo/settings')}));
register('studio_inspect','Read project, board graph, selection, scene instances, models and job progress. Model cell counts are summarized.',{},async()=>json(await request('/api/state?summary=1')));
register('studio_library','List the assets available for placement in the canvas or director.',{},async()=>json(await request('/api/library')));
register('studio_notes','List private project notes or read one by ID.',{id:z.string().optional()},async({id})=>json(await request(id ? '/api/docs/'+encodeURIComponent(id) : '/api/docs')));
register('studio_import','Import user-selected absolute file paths on this computer, including OBJ with MTL/textures, GLB and Fangjing projects.',{paths:z.array(z.string()).min(1)},async({paths})=>{
 const files=[];for(const path of paths){if(!isAbsolute(path))throw Error('Use an absolute path');files.push({name:basename(path),data:(await readFile(path)).toString('base64')});}
 return write({type:'asset.import',files});
});
register('studio_action','Execute an editor operation. Inspect state for IDs. Use studio_help for fields. Return jobs immediately and poll studio_inspect. One undo entry per edit.',{type:z.enum(actionTypes),args:z.record(z.string(),z.unknown()).optional()},async({type,args})=>write({...args,type}));
register('studio_help','List commands and argument examples.',{},async()=>json({actions:actionTypes,guide:await readFile(new URL('./actions.md',import.meta.url),'utf8')}));
const viewAxes={front:[0,1,2],side:[2,1,0],top:[0,2,1]};
const viewName=z.enum(['front','side','top']);
function pngChunk(name,data){
 const out=Buffer.alloc(data.length+12);
 out.writeUInt32BE(data.length);out.write(name,4);data.copy(out,8);
 out.writeUInt32BE(crc32(out.subarray(4,-4)),out.length-4);
 return out;
}
function projectionImage({width,height,raw}){
 const header=Buffer.alloc(13);
 header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
 const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),pngChunk('IDAT',deflateSync(raw)),pngChunk('IEND',Buffer.alloc(0))]);
 return {type:'image',mimeType:'image/png',data:png.toString('base64')};
}
register('studio_view','Inspect front, side and top voxel projections for grounding model-local edits. Omit views to return all three, or request a subset.',{
 modelId:z.string(),assetId:z.string().optional(),view:viewName.optional(),views:z.array(viewName).min(1).max(3).optional(),
},async({modelId,assetId,view,views})=>{
 if(view&&views)throw Error('Choose view or views');
 const model=await request('/api/models/'+encodeURIComponent(modelId));
 const asset=assetId?model.project.assets.find(x=>x.id===assetId):model.project.assets[0];
 if(!asset)throw Error('Missing asset');
 const projections=[...new Set(views??(view?[view]:Object.keys(viewAxes)))].map(name=>{
  const [right,up,near]=viewAxes[name];
  const width=asset.dimensions[right],height=asset.dimensions[up],stride=1+width*3;
  const raw=Buffer.alloc(stride*height,40);
  for(let y=0;y<height;y++)raw[y*stride]=0;
  return {name,right,up,near,width,height,stride,raw,depth:new Int16Array(width*height).fill(-1)};
 });
 for(const key in asset.cells){
  const cell=key.split(',').map(Number);
  const rgb=parseInt(asset.cells[key].slice(1),16);
  for(const {right,up,near,width,height,stride,raw,depth} of projections){
   const x=cell[right],y=height-1-cell[up],index=y*width+x;
   if(cell[near]<depth[index])continue;
   depth[index]=cell[near];
   raw.writeUIntBE(rgb,y*stride+1+3*x,3);
  }
 }
 const axes=projections.map(({name,right,up,near,width,height})=>({view:name,width,height,rightAxis:'xyz'[right],upAxis:'xyz'[up],nearAxis:'xyz'[near]}));
 const info={assetId:asset.id,dimensions:asset.dimensions,origin:asset.origin,voxelSize:asset.voxelSize,views:axes,...(axes.length===1?axes[0]:{})};
 return {content:[...projections.map(projectionImage),{type:'text',text:JSON.stringify(info)}]};
});
await mcp.connect(new StdioServerTransport());
