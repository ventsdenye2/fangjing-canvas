import { readFile, writeFile, rename, mkdir, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fetch, ProxyAgent, FormData } from 'undici';

const hosts = {global:'https://openapi.tripo3d.ai/v3',cn:'https://openapi.tripo3d.com/v3'};
const operations = new Set(['models/texture','models/convert','animations/rig-check','animations/rig','animations/retarget','mesh/segment','mesh/complete','mesh/decimate','mesh/uv','generation/image-to-multiview','generation/edit-multiview','generation/text-to-image','generation/image-to-image']);
const animationOperations = new Set(['animations/rig-check', 'animations/rig', 'animations/retarget']);
const validText = (value) => typeof value === 'string' && Boolean(value.trim());
const invalidAnimation = (message) => { throw Object.assign(Error(message), { status: 400 }); };

export function prepareTripoAnimation(input, files) {
  const { operation, parameters = {} } = input;
  if (!animationOperations.has(operation)) return null;
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) invalidAnimation('Invalid Tripo animation parameters');
  const source = input.input ?? parameters.input;
  if (input.input !== undefined && parameters.input !== undefined && input.input !== parameters.input) invalidAnimation('Provide one Tripo model source');
  if (source !== undefined && !validText(source)) invalidAnimation('Invalid Tripo model source');
  if (files.length + Number(Boolean(source)) !== 1) invalidAnimation('Provide one Tripo model source');
  const retarget = operation === 'animations/retarget';
  const file = files[0];
  if (retarget && (!source || !/^[\w-]+$/.test(source.trim()) || /^file_/i.test(source.trim()))) invalidAnimation('Retargeting requires a Tripo task ID for an already rigged model');
  if (file && !/\.(glb|fbx|obj|stl)$/i.test(file.name)) invalidAnimation('Rigging requires a GLB, FBX, OBJ, or STL model');
  const body = { input: source?.trim() };
  if (operation === 'animations/rig-check') return { body, file };
  if (parameters.out_format !== undefined && !['glb', 'fbx'].includes(parameters.out_format)) invalidAnimation('Tripo animation output must be GLB or FBX');
  if (parameters.out_format !== undefined) body.out_format = parameters.out_format;
  if (retarget) {
    const { animation, animations } = parameters;
    if (animation !== undefined && animations !== undefined) invalidAnimation('Provide one animation or one animation list');
    if (validText(animation)) body.animation = animation.trim();
    else if (Array.isArray(animations) && animations.length >= 1 && animations.length <= 5 && animations.every(validText)) body.animations = animations.map((value) => value.trim());
    else invalidAnimation('Provide one to five Tripo animation presets');
    for (const key of ['export_with_geometry', 'animate_in_place']) {
      if (parameters[key] === undefined) continue;
      if (typeof parameters[key] !== 'boolean') invalidAnimation(`Expected a boolean for ${key}`);
      body[key] = parameters[key];
    }
  } else {
    for (const [key, value] of Object.entries({ model: parameters.model ?? input.model, rig_type: parameters.rig_type, spec: parameters.spec })) {
      if (value === undefined) continue;
      if (!validText(value)) invalidAnimation(`Expected a nonempty value for ${key}`);
      body[key] = value.trim();
    }
  }
  return { body, file };
}
async function settings(dir) {
  try { return JSON.parse(await readFile(join(dir,'tripo.private.json'),'utf8')); }
  catch (error) { if(error.code!=='ENOENT') throw error; return {region:'global',keys:{},proxy:''}; }
}
function summary(s) { return {region:s.region,configured:Boolean(s.keys[s.region]),proxy:s.proxy}; }
function connection(s) {
  const proxy=s.proxy || (s.region==='global' && (process.env.HTTPS_PROXY || process.env.https_proxy));
  return proxy ? new ProxyAgent(proxy) : undefined;
}
async function api(s,dispatcher,path,opts={}) {
  if(!s.keys[s.region]) throw Error('请在 Dashboard 的 Tripo 设置中填写当前区域的 API Key。');
  const response=await fetch(hosts[s.region]+path,{...opts,dispatcher,redirect:'error',signal:opts.signal??AbortSignal.timeout(20000),headers:{...opts.headers,Authorization:'Bearer '+s.keys[s.region]}});
  const body=await response.json().catch(()=>({}));
  if(!response.ok || body.code!==0) throw Error('Tripo HTTP '+response.status+' / '+(body.code??'unknown')+' '+String(body.message??'Request failed').replaceAll(s.keys[s.region],'[redacted]').slice(0,200));
  return body.data;
}
export async function handleTripoSettings(req,res,pathname,{dataDir}) {
  const send=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  try {
    const s=await settings(dataDir);
    if(pathname==='/api/tripo/settings' && req.method==='GET') return send(200,summary(s));
    if(pathname==='/api/tripo/settings' && req.method==='PUT') {
      if(!req.headers['content-type']?.startsWith('application/json')) return send(415,{error:'JSON required'});
      let raw=''; for await(const part of req){raw+=part;if(raw.length>8192)return send(413,{error:'Request too large'});}
      const body=JSON.parse(raw);
      if(body.region!==undefined){if(!Object.hasOwn(hosts,body.region))throw Error('Unknown region');s.region=body.region;}
      if(body.proxy!==undefined){const url=body.proxy?new URL(body.proxy):null;if(url&&(!['http:','https:'].includes(url.protocol)||url.username||url.password))throw Error('Use an HTTP proxy address without embedded credentials');s.proxy=url?.origin??'';}
      if(body.apiKey!==undefined){if(typeof body.apiKey!=='string'||/[\r\n]/.test(body.apiKey))throw Error('Invalid key');s.keys[s.region]=body.apiKey.trim();}
      await mkdir(dataDir,{recursive:true,mode:0o700});
      const dest=join(dataDir,'tripo.private.json'),tmp=dest+'.'+randomUUID();
      await writeFile(tmp,JSON.stringify(s),{mode:0o600,flag:'wx'});await rename(tmp,dest);await chmod(dest,0o600);
      return send(200,summary(s));
    }
    if(pathname==='/api/tripo/test' && req.method==='POST') {
      const dispatcher=connection(s);
      try {await api(s,dispatcher,'/account/balance');return send(200,{ok:true});} finally {await dispatcher?.close();}
    }
    send(405,{error:'Unsupported request'});
  }catch(error){send(400,{ok:false,error:error.message});}
}
export async function runTripo(input,{progress=()=>{},signal,dataDir,onTaskId=()=>{},onSubmit=()=>{}}) {
  const s=await settings(dataDir);const dispatcher=connection(s);
  try {
    let id=input.taskId;
    if(!id){
      const images=[];
      if((input.files?.length??0)>4)throw Error('Tripo accepts at most four reference files');
      if(input.operation && !operations.has(input.operation))throw Error('Unknown Tripo operation');
      const animation = prepareTripoAnimation(input, input.files ?? []);
      for(const file of input.files??[]) {
        const form=new FormData();form.append('file',new Blob([file.bytes],{type:file.mime||'application/octet-stream'}),file.name);
        images.push((await api(s,dispatcher,'/files',{method:'POST',body:form,signal})).file_token);
      }
      if(images.length>4)throw Error('Tripo accepts at most four reference images');
      let body={model:input.model||'v3.1-20260211',texture:input.texture??true,pbr:input.pbr??true};
      if(input.faceLimit)body.face_limit=input.faceLimit;
      let route='text-to-model';
      if(animation){body=animation.body;if(animation.file)body.input=images[0];if(!body.input)throw Error('Tripo did not return a model file token');}
      else if(input.operation){body={...input.parameters};if(images.length||input.input)body.input=images[0]||input.input;if(input.prompt)body.prompt=input.prompt;}
      else if(images.length>1){route='multiview-to-model';body.inputs=images.map((token,i)=>({[(input.views??[])[i]??['front','left','back','right'][i]]:token}));}
      else if(images.length||input.input){route='image-to-model';body.input=images[0]||input.input;}
      else {if(!input.prompt?.trim())throw Error('请填写模型描述或提供参考图');body.prompt=input.prompt.trim();}
      if(!s.keys[s.region])throw Error('请先在 Dashboard 中保存当前区域的 API Key');
      await onSubmit();
      id=(await api(s,dispatcher,'/'+(input.operation||'generation/'+route),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal})).task_id;
      if(!id)throw Error('Tripo did not return a task ID');await onTaskId(id);
    }
    for(;;){
      const task=await api(s,dispatcher,'/tasks/'+encodeURIComponent(id),{signal});
      if(task.status==='success'){
        const output=task.output||{};
        if(input.operation==='animations/rig-check'){
          if(typeof output.riggable!=='boolean')throw Error('Tripo rig check returned no riggability result');
          return {name:'rig-check-'+id+'.json',bytes:Buffer.from(JSON.stringify(output)),mime:'application/json',metadata:{taskId:id,operation:input.operation,riggable:output.riggable,rigType:output.rig_type}};
        }
        const urls=output.model_url?[['model',output.model_url]]:Object.entries(output).filter(([key,value])=>typeof value==='string' && /(?:image|view)_url$/.test(key));
        if(!urls.length)throw Error('Tripo task completed without a downloadable output');
        const artifacts=[];
        for(const [kind,href] of urls){
          const url=new URL(href);if(url.protocol!=='https:')throw Error('Invalid Tripo asset address');
          const response=await fetch(url,{dispatcher,signal});if(!response.ok)throw Error('Asset download HTTP '+response.status);
          const bytes=Buffer.from(await response.arrayBuffer());
          const glb=bytes.toString('ascii',0,4)==='glTF';
          const fbx=bytes.toString('ascii',0,18)==='Kaydara FBX Binary';
          const taskKind=input.operation==='animations/rig'?'rig':input.operation==='animations/retarget'?'retarget':undefined;
          const urlExtension=url.pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1].toLowerCase();
          const ext=glb?'glb':fbx?'fbx':taskKind && !['glb','fbx','zip'].includes(urlExtension) ? (input.parameters?.out_format??'glb') : urlExtension||'bin';
          const mime=ext==='glb'?'model/gltf-binary':ext==='fbx'?'application/x-fbx':response.headers.get('content-type')||'application/octet-stream';
          const metadata={taskId:id,...taskKind&&{operation:input.operation,model3dTaskKind:taskKind}};
          if(taskKind==='rig')metadata.rigType=input.parameters?.rig_type??'biped';
          if(taskKind==='retarget')metadata.animations=input.parameters?.animations??[input.parameters?.animation];
          artifacts.push({name:'tripo-'+id+'-'+kind+'.'+ext,bytes,mime,metadata});
        }
        return artifacts;
      }
      if(['failed','expired','cancelled','banned'].includes(task.status))throw Error('Tripo '+task.status);
      await progress((Number(task.progress)||0)/100);await delay(3000,null,{signal});
    }
  }finally{await dispatcher?.close();}
}
