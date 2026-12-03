import BoxSelectionPanel from './components/BoxSelectionPanel';
import BindingPanel, { type BindingPreview } from './components/BindingPanel';
import {extractVoxelBox,initialVoxelBox,type BoxSelection} from './core/voxel-box';
import {sceneVisibility} from './core/scene-visibility';
import {useEffect,useRef,useState} from 'react';
import type {TutorialAdapter} from './tutorial/contract';
import {produce,setAutoFreeze} from 'immer';
setAutoFreeze(false);
import {Box,FolderOpen,Save,FilePlus,Download,Upload,Undo2,Redo2,Move,RotateCw,Maximize,Magnet,Grid2X2,Focus,Plus,Minus,Paintbrush,Pipette,Eye,EyeOff,Lock,Unlock,Copy,Trash2,Layers,Settings,X,Check,MousePointer2,Flag,Package,ChevronDown,ArrowDownToLine,CircleHelp} from 'lucide-react';
import type {Project,SceneNode,VoxelAsset,VoxelRig,Vec3,UpdateState} from './core/types';
import {createDemo,createEmpty,uid} from './core/demo';
import {assetStats} from './core/asset-stats';
import {ProjectHistory} from './core/history';
import {duplicateNodes,removeNodes,groupNodes,ungroupNodes,isEffectivelyLocked} from './core/scene-ops';
import {saveDraft,loadDraft} from './core/autosave';
import {decodeSourceFiles} from './core/source-codec';
import {parseBinvoxAsync,cancelVoxelProcessing} from './core/worker-mesh';
import {validateProject} from './core/archive';
import {openProjectInBackground} from './core/archive-client';
import {importModel,applySourceColors} from './core/model-import';
import {convertEmbeddedSource} from './core/editor-host-convert';
import {exportInBackground} from './core/export-client';
import {unzipSync} from 'fflate';
import Viewport from './components/Viewport';
import ResourceSettings from './components/ResourceSettings';
import VirtualList from './components/VirtualList';
import {editingAssetId,editVoxels,replaceAssetFields} from './core/voxel-edit';
import {isVoxelRig} from './core/voxel-rig';
import Help from './components/Help';
import UpdatePanel from './components/UpdatePanel';
import ColorPicker from './components/ColorPicker';
import {rememberColor,readColorHistory} from './core/color';
import {getResourceLimits,setResourceLimits,assertBudget} from './core/resource-limits';

const meshNode=(asset:VoxelAsset):SceneNode=>({id:uid(),name:asset.name,assetId:asset.id,kind:'mesh',position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],visible:true,locked:false,tags:[]});
function download(name:string,bytes:Uint8Array){const a=document.createElement('a');const url=URL.createObjectURL(new Blob([bytes as BlobPart]));a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);}
async function output(name:string,bytes:Uint8Array){if(window.desktop)return await window.desktop.saveFile(name,bytes);download(name,bytes);return true;}
export default function App({tutorial}:{tutorial?:TutorialAdapter}={}){
 const embedded=!tutorial&&window.parent!==window;
 const [project,setProject]=useState<Project>(embedded?createEmpty:createDemo),[selection,setSelection]=useState<string[]>(embedded?[]:['node-stairs']);
 const [mode,setMode]=useState<'scene'|'voxel'>('scene'),[tool,setTool]=useState<'translate'|'rotate'|'scale'>('translate'),[brush,setBrush]=useState<'add'|'remove'|'paint'|'pick'>('paint');
 const [boxSelection,setBoxSelection]=useState<BoxSelection|null>(null);
 const [bindingRig,setBindingRig]=useState<VoxelRig|null>(null),[bindingPreview,setBindingPreview]=useState<BindingPreview|null>(null),[bindingCell,setBindingCell]=useState<Vec3|null>(null);
 const [updateState,setUpdateState]=useState<UpdateState|null>(null);
 useEffect(()=>{const off=window.desktop?.onUpdateState?.(setUpdateState);void window.desktop?.getUpdateState?.().then(setUpdateState).catch(()=>{});return off;},[]);
 const [booted,setBooted]=useState(false),[externalTick,setExternalTick]=useState(0);
 const projectEpoch=useRef(0),externalOpening=useRef(false),handledExternalTick=useRef(-1);
 useEffect(()=>window.desktop?.onProjectAvailable?.(()=>setExternalTick(v=>v+1)),[]);
 const [sceneBrush,setSceneBrush]=useState(false),[help,setHelp]=useState(false);
 const [color,setColor]=useState('#a5e3bb'),[brushSize,setBrushSize]=useState(1),[snap,setSnap]=useState(true),[ortho,setOrtho]=useState(false),[focusTick,focus]=useState(0);
 const [status,setStatus]=useState(embedded?'正在载入画布模型…':'示例工程 · 可直接编辑'),[error,setError]=useState(''),[busy,setBusy]=useState(''),[resolution,setResolution]=useState<32|64|128|256|512>(64);
 const [voxelFill,setVoxelFill]=useState<'shell'|'solid'>('shell');
 const [imported,setImported]=useState<Awaited<ReturnType<typeof importModel>>|null>(null),[exportOpen,setExportOpen]=useState(false),[settings,setSettings]=useState(false),[binvox,setBinvox]=useState(''),[draft,setDraft]=useState<Project|null>(null),[assetFilter,setAssetFilter]=useState(''),[binvoxStatus,setBinvoxStatus]=useState(window.desktop?'正在检测内置转换程序…':'网页预览不运行本地 binvox');
 useEffect(()=>window.desktop?.onHelp?.(()=>setHelp(true)),[]);
 const [limits,updateLimits]=useState(getResourceLimits);
 const [colorHistory,setColorHistory]=useState<string[]>(()=>{if(tutorial)return [];try{return readColorHistory(localStorage.getItem('fangjing.color-history.v1'));}catch{return [];}});
 const remember=(c:string)=>setColorHistory(previous=>rememberColor(previous,c));
 const pickColor=(c:string)=>{setColor(c);remember(c);};
 useEffect(()=>{if(tutorial)return;try{localStorage.setItem('fangjing.color-history.v1',JSON.stringify(colorHistory));}catch{setStatus('历史颜色暂时只保留在本次会话，无法写入本地设置');}},[colorHistory,tutorial]);
 const history=useRef(new ProjectHistory()),input=useRef<HTMLInputElement>(null),openInput=useRef<HTMLInputElement>(null),ready=useRef(false),cancel=useRef<AbortController|null>(null),current=useRef(project);current.current=project;
 const selected=project.nodes.find(n=>n.id===selection[0]),asset=project.assets.find(a=>a.id===editingAssetId(selected,mode));
 useEffect(()=>setBoxSelection(null),[project,selection,mode,imported]);
 useEffect(()=>setBindingCell(null),[selected?.id,mode,imported]);
 const activeBox=boxSelection&&mode==='scene'&&selection.length===1&&boxSelection.nodeId===selected?.id&&!!selected&&!isEffectivelyLocked(project,selected.id)&&!!sceneVisibility(project).get(selected.id)&&!imported?boxSelection:null;
 const prefabs=project.assets.filter(a=>!a.instanceOnly);
 const selectionLocked=selected?isEffectivelyLocked(project,selected.id):false;
 const commit=(fn:(p:Project)=>void)=>{const old=current.current;const next=produce(old,p=>{fn(p as Project);p.updatedAt=new Date().toISOString();});history.current.push(old);current.current=next;setProject(next);setStatus(tutorial?'教程编辑已更新 · 请保存工程包以保留修改':embedded?'已修改 · 等待保存到画布':'正在保存草稿…');};
 const replace=(p:Project,validated=false)=>{if(!validated)validateProject(p);projectEpoch.current++;setDraft(null);setAssetFilter('');ready.current=true;setStatus('已打开工程：'+p.name);history.current.clear();setProject(p);current.current=p;setSelection([]);setMode('scene');setSceneBrush(false);setImported(null);setBindingRig(null);focus(v=>v+1);};
 const embeddedSession=useRef<{id:string;original:Project}|null>(null);
 const loadEmbedded=useRef(replace);loadEmbedded.current=replace;
 const editorBusy=useRef(busy);editorBusy.current=busy;
 useEffect(()=>{
  if(!embedded)return;
  const origin=window.location.origin;
  const receive=(event:MessageEvent)=>{
   if(event.source!==window.parent||event.origin!==origin||typeof event.data?.sessionId!=='string')return;
   const message=event.data;
   if(message.type==='fangjing:voxel-editor:open'){
    if(embeddedSession.current?.id===message.sessionId)return;
    try{
     const incoming=message.project as Project;
     const rig=isVoxelRig(message.bindingRig)?message.bindingRig:null;
     loadEmbedded.current(incoming);
     setBindingRig(rig);
     embeddedSession.current={id:message.sessionId,original:incoming};
     const visibility=sceneVisibility(incoming);
     const first=incoming.nodes.find(node=>node.kind==='mesh'&&visibility.get(node.id)&&!isEffectivelyLocked(incoming,node.id));
     if(first){setSelection([first.id]);setBrush('paint');setSceneBrush(!rig);}
     setError(message.bindingRig&&!rig?'关联骨架的数据无效。':'');
    }catch(error){setError(error instanceof Error?error.message:'无法读取体素工程。');}
   }else if(message.type==='fangjing:voxel-editor:get-project'&&embeddedSession.current?.id===message.sessionId&&typeof message.requestId==='string'){
    const response=editorBusy.current?{error:'编辑器正在处理模型，请稍候再保存。'}:{project:current.current};
    window.parent.postMessage({type:'fangjing:voxel-editor:project',sessionId:message.sessionId,requestId:message.requestId,...response},origin);
   }
  };
  window.addEventListener('message',receive);
  window.parent.postMessage({type:'fangjing:voxel-editor:ready'},origin);
  return()=>window.removeEventListener('message',receive);
 },[embedded]);
 useEffect(()=>{
  const session=embeddedSession.current;
  if(embedded&&session)window.parent.postMessage({type:'fangjing:voxel-editor:dirty',sessionId:session.id,dirty:project!==session.original,busy:!!busy},window.location.origin);
 },[embedded,project,busy]);
 const update=(updates:Partial<SceneNode>[])=>{if(!updates.length)return;if(updates.some(u=>u.position||u.rotation||u.scale))tutorial?.onAction('transform');commit(p=>{for(const u of updates){const n=p.nodes.find(n=>n.id===u.id);if(n&&!isEffectivelyLocked(p,n.id))Object.assign(n,u);}});};
 const undo=()=>{const p=history.current.undo(current.current);if(p){setProject(p);current.current=p;setStatus('已撤销');}};
 const redo=()=>{const p=history.current.redo(current.current);if(p){setProject(p);current.current=p;setStatus('已重做');}};
 const save=()=>task('保存工程包…',async()=>{cancel.current=new AbortController();if(await output(project.name+'.vxlproj',await exportInBackground(project,'project',cancel.current.signal))){setStatus('工程包已保存');tutorial?.onAction('save');}});
 const remove=()=>{commit(p=>removeNodes(p,selection));setSelection([]);};
 const duplicate=()=>{let ids:string[]=[];commit(p=>{ids=duplicateNodes(p,selection);});if(ids.length)setSelection(ids);};
 useEffect(()=>{
  if(embedded){setBooted(true);return;}
  if(tutorial){ready.current=true;setBooted(true);return;}
  const epoch=projectEpoch.current;
  void(async()=>{try{
   if(window.desktop){const settings=await window.desktop.getSettings();setBinvox(settings.binvoxPath);updateLimits(setResourceLimits(settings.resourceLimits));}
   const file=await window.desktop?.takePendingProject?.();
   if(file){
    setBusy('打开指定工程…');
    const loaded=await openProjectInBackground(file.data);
    if(projectEpoch.current===epoch)replace(loaded,true);
   }else{
    const saved=await loadDraft();
    if(projectEpoch.current!==epoch)return;
    if(saved){validateProject(saved);setDraft(saved);}
    ready.current=true;
   }
  }catch(e){
   if(projectEpoch.current===epoch){ready.current=false;setError('启动读取失败：'+String(e)+'。未加载指定文件，请使用顶部“打开”重试；原文件和草稿未被替换。');}
  }finally{setBusy('');setBooted(true);}})();
  window.desktop?.checkBinvox().then(s=>{setBinvoxStatus(s.message);if(!s.available)setSettings(true);}).catch(e=>setBinvoxStatus(String(e)));
 },[]);
 useEffect(()=>{if(tutorial||embedded)return;const t=setTimeout(()=>{if(ready.current&&!draft)saveDraft(project).then(()=>setStatus('草稿已自动保存')).catch(e=>setStatus('自动保存失败（'+(e instanceof Error?e.message:String(e))+'），请保存工程包'));},1200);return()=>clearTimeout(t);},[project,draft,embedded]);
 useEffect(()=>{const handler=(e:KeyboardEvent)=>{if(e.key==='F1'){e.preventDefault();setHelp(true);return;}if(help){if(e.key==='Escape')setHelp(false);return;}if((e.target as HTMLElement).matches('input,textarea,select'))return;if(e.ctrlKey||e.metaKey){if(e.key==='s'){e.preventDefault();void save();}if(e.key==='z'){e.preventDefault();e.shiftKey?redo():undo();}if(e.key==='y'){e.preventDefault();redo();}if(e.key==='d'){e.preventDefault();if(mode==='scene')duplicate();}}else if(e.key==='Delete'&&mode==='scene')remove();else if(e.key.toLowerCase()==='f')focus(v=>v+1);};window.addEventListener('keydown',handler);return()=>window.removeEventListener('keydown',handler);});
 const task=async(label:string,fn:()=>Promise<void>)=>{if(busy)return;setError('');setBusy(label);try{await fn();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy('');}};
 useEffect(()=>{
  if(!booted||busy||externalOpening.current||handledExternalTick.current===externalTick||!window.desktop?.takePendingProject)return;
  handledExternalTick.current=externalTick;
  externalOpening.current=true;
  let received=false;
  void task('检查待打开工程…',async()=>{
   const file=await window.desktop!.takePendingProject!();
   if(!file)return;
   received=true;
   if(!confirm('打开「'+file.name+'」将替换当前画面。未导出的修改可先取消并保存。继续打开？'))return;
   cancel.current=new AbortController();
   replace(await openProjectInBackground(file.data,cancel.current.signal),true);
  }).finally(()=>{externalOpening.current=false;if(received)setExternalTick(v=>v+1);});
 },[booted,externalTick,busy]);
 const installUpdate=()=>task('保存工程并准备更新…',async()=>{
  cancel.current=new AbortController();
  const snapshot=current.current;
  const bytes=await exportInBackground(snapshot,'project',cancel.current.signal);
  if(!await output(snapshot.name+'.vxlproj',bytes)){setStatus('已取消更新：工程尚未保存');return;}
  await window.desktop?.installUpdate?.();
 });
 const extractBox=(copy:boolean)=>void task(copy?'复制框选体素…':'拆分框选体素…',async()=>{
  if(!activeBox)return;
  let result:{nodeId:string;count:number}|undefined;
  commit(p=>{result=extractVoxelBox(p,activeBox.nodeId,activeBox.bounds,copy);});
  if(result){setBoxSelection(null);setSelection([result.nodeId]);setSceneBrush(false);setStatus((copy?'已复制':'已拆分')+result.count+' 个体素，新模型已加入资产库并保持原位置');}
 });
 const addAsset=(a:VoxelAsset,source?:Project['sources'][number])=>{const n=meshNode(a);commit(p=>{p.assets.push(a);p.nodes.push(n);if(source&&!p.sources.some(s=>s.id===source.id))p.sources.push(source);});setSelection([n.id]);setMode('scene');setSceneBrush(false);setImported(null);focus(v=>v+1);};
 const importFiles=(files:File[])=>task('读取模型与贴图…',async()=>{if(files.length===1&&files[0].name.toLowerCase().endsWith('.zip')){assertBudget(files[0].size,getResourceLimits().sourceBytes,'导入 ZIP 大小（字节）');const buffer=await files[0].arrayBuffer();let sum=0;const entries=unzipSync(new Uint8Array(buffer),{filter:e=>{sum+=e.originalSize;assertBudget(sum,getResourceLimits().sourceBytes,'导入 ZIP 解压大小（字节）');return !e.name.endsWith('/');}});files=Object.entries(entries).map(([name,bytes])=>new File([bytes as BlobPart],name));}const b=files.find(f=>f.name.toLowerCase().endsWith('.binvox'));if(b){addAsset(await parseBinvoxAsync(new Uint8Array(await b.arrayBuffer()),b.name.replace(/\.binvox$/i,'')));return;}const model=await importModel(files);setImported(model);tutorial?.onAction('import');if(model.warnings.length)setError(model.warnings.join('；'));focus(v=>v+1);});
 const convert=()=>task(embedded?'体素转换与颜色采样…':'binvox 转换与颜色采样…',async()=>{if(!imported)return;if(tutorial){const a=tutorial.convertExample();a.sourceId=imported.source.id;addAsset(a,imported.source);setStatus('教程：已载入预制体素样例，未运行 binvox；分辨率档位不改变此样例');tutorial.onAction('convert');return;}if(embedded){
  const controller=new AbortController();cancel.current=controller;
  const {project:converted,warnings}=await convertEmbeddedSource(imported.source,resolution,voxelFill,controller.signal);
  controller.signal.throwIfAborted();
  const asset=converted.assets[0];
  if(!asset)throw Error('源模型没有生成体素。');
  addAsset({...asset,sourceId:imported.source.id},imported.source);
  if(warnings.length)setError(warnings.join('；'));
  return;
 }if(!window.desktop)throw Error('浏览器预览支持编辑和导出；运行 binvox 请打开桌面版。也可以导入已有 .binvox 文件。');if(!binvox){setSettings(true);throw Error('请先在设置中选择官方 binvox 可执行文件。');}cancel.current=new AbortController();const r=await window.desktop.convert({obj:imported.obj,resolution});cancel.current.signal.throwIfAborted();let a=await parseBinvoxAsync(new Uint8Array(r.data),imported.source.name,cancel.current.signal);a=await applySourceColors(a,imported.sampleColor,cancel.current.signal);a.sourceId=imported.source.id;a.resolution=resolution;addAsset(a,imported.source);});
 const reopenSource=()=>task('读取源模型…',async()=>{const source=project.sources.find(s=>s.id===asset?.sourceId);if(!source)throw Error('此资产没有源模型，可直接修整体素。');const files=await decodeSourceFiles(source.files);setImported(await importModel(files));});
 const open=()=>task('打开工程…',async()=>{cancel.current=new AbortController();if(window.desktop){const f=await window.desktop.openProject();if(f)replace(await openProjectInBackground(f.data,cancel.current.signal),true);}else openInput.current?.click();});
 const exportFile=(kind:'forgeax'|'glb'|'project')=>task('准备交付文件…',async()=>{cancel.current=new AbortController();let bytes:Uint8Array,name:string;if(kind==='forgeax'){bytes=await exportInBackground(project,'forgeax',cancel.current.signal);name=project.name+'-天工-0.4.19.zip';}else if(kind==='glb'){bytes=await exportInBackground(project,'glb',cancel.current.signal);name=project.name+'.glb';}else{bytes=await exportInBackground(project,'project',cancel.current.signal);name=project.name+'.vxlproj';}if(await output(name,bytes)){setStatus('已导出 '+name);setExportOpen(false);if(kind==='forgeax')tutorial?.onAction('export');}});
 const group=()=>{let id:string|undefined;commit(p=>{id=groupNodes(p,selection);});if(id)setSelection([id]);else setError('请选择至少两个未锁定的根物件进行分组。');};
 const ungroup=()=>{let ids:string[]=[];commit(p=>{ids=ungroupNodes(p,selection);});if(ids.length)setSelection(ids);else setError('请选择未锁定的分组；无法保留的剪切变换不会被解组。');};
 const marker=(kind:'spawn'|'trigger')=>{const id=uid();commit(p=>p.nodes.push({id,name:kind==='spawn'?'出生点':'触发区域',kind,position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],visible:true,locked:false,tags:[]}));setSelection([id]);};
 const select=(id:string|null,multi=false)=>{setSelection(id?(multi?selection.includes(id)?selection.filter(v=>v!==id):[...selection,id]:[id]):[]);};
 const renderField=(field:'position'|'rotation'|'scale',title:string)=><div className="transform-field"><span>{title}</span><div>{(['X','Y','Z'] as const).map((axis,i)=><label key={axis}><small>{axis}</small><input aria-label={title+' '+axis} type="number" step={field==='rotation'?15:.25} disabled={selectionLocked} value={selected?.[field][i]??0} onChange={e=>{if(!selected)return;const v=Number(e.target.value);if(!Number.isFinite(v)||(field==='scale'&&v<=0))return;const vec=[...selected[field]] as Vec3;if(field==='scale')vec.fill(v);else vec[i]=v;update([{id:selected.id,[field]:vec}]);}}/></label>)}</div></div>;
 return <div className="app-shell">
 <header><div className="brand"><Box/><strong>方境 <span>Voxel Studio</span></strong></div><input className="project-name" aria-label="工程名称" value={project.name} onChange={e=>commit(p=>{p.name=e.target.value;})}/><nav><button onClick={()=>{if(confirm('新建空白工程？当前工程请先保存。'))replace(createEmpty());}}><FilePlus/>新建</button><button onClick={()=>void open()}><FolderOpen/>打开</button><button onClick={()=>void save()}><Save/>{embedded?'下载工程包':'保存'}</button><button className="primary" onClick={()=>setExportOpen(true)}><Download/>导出天工</button><button className="icon-button" aria-label="设置" onClick={()=>setSettings(true)}><Settings/></button><button aria-label="Help 使用教程" onClick={()=>setHelp(true)}><CircleHelp/>Help</button>{updateState&&['available','downloaded'].includes(updateState.status)&&<button onClick={()=>setSettings(true)}><Download/>{updateState.status==='downloaded'?'更新已就绪':'发现新版'}</button>}</nav></header>
 <main><aside className="left-panel"><div className="panel-title"><Package/>资产库 <span>{prefabs.length}</span></div><div className="asset-actions"><button className="outline" onClick={()=>{if(tutorial)void tutorial.loadExample().then(importFiles).catch(e=>setError(String(e)));else input.current?.click();}}><Upload/>导入模型</button><input placeholder="查找资产…" aria-label="查找资产" value={assetFilter} onChange={e=>setAssetFilter(e.target.value)}/></div><VirtualList className="asset-list" itemHeight={61} items={prefabs.filter(a=>a.name.includes(assetFilter))} activeId={selected?.prefabAssetId??asset?.id} renderItem={a=><button key={a.id} className={'asset-row '+(asset?.id===a.id?'active':'')} draggable onDragStart={e=>e.dataTransfer.setData('assetId',a.id)} onDoubleClick={()=>{const n=meshNode(a);commit(p=>p.nodes.push(n));setSelection([n.id]);}} onClick={()=>{const n=project.nodes.find(n=>(mode==='voxel'?(n.prefabAssetId??n.assetId):n.assetId)===a.id)||project.nodes.find(n=>n.prefabAssetId===a.id);if(n)select(n.id);}}><span className="asset-icon" style={{color:assetStats(a).firstColor}}><Box/></span><span>{a.name}<small>{assetStats(a).count.toLocaleString()} 体素</small></span><Plus size={14} onClick={e=>{e.stopPropagation();const n=meshNode(a);commit(p=>p.nodes.push(n));setSelection([n.id]);}}/></button>}/>
 <div className="panel-title scene-title"><Layers/>场景树<span>{project.nodes.length}</span></div><div className="tree-actions"><button title="将所选根物件分组" onClick={group}><Layers/>分组</button><button title="解散所选分组" onClick={ungroup}><Layers/>解组</button><button title="添加出生点" onClick={()=>marker('spawn')}><Flag/></button><button title="添加触发区域" onClick={()=>marker('trigger')}><Box/></button></div><VirtualList className="scene-tree" itemHeight={37} items={project.nodes} activeId={selection[0]} renderItem={n=><div className={'tree-row '+(selection.includes(n.id)?'selected':'')} key={n.id} style={{paddingLeft:n.parentId?24:10}}><button className="tree-label" onClick={e=>select(n.id,e.shiftKey)}>{n.kind==='group'?<Layers/>:n.kind==='spawn'?<Flag/>:<Box/>}<span>{n.name}</span></button><button title={n.visible?'隐藏':'显示'} onClick={()=>commit(p=>{p.nodes.find(v=>v.id===n.id)!.visible=!n.visible;})}>{n.visible?<Eye/>:<EyeOff/>}</button><button title={n.locked?'解锁':'锁定'} onClick={()=>commit(p=>{p.nodes.find(v=>v.id===n.id)!.locked=!n.locked;})}>{n.locked?<Lock/>:<Unlock/>}</button></div>}/><div className="left-footer"><button onClick={()=>{replace(createDemo());setSelection(['node-stairs']);}}>打开示例关卡</button></div></aside>
 <section className="canvas-panel" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();const a=project.assets.find(a=>a.id===e.dataTransfer.getData('assetId'));if(a){const n=meshNode(a);commit(p=>p.nodes.push(n));setSelection([n.id]);}else if(e.dataTransfer.files.length){if(tutorial)setError('教程仅使用内置树样例；真实模型转换请使用桌面版。');else void importFiles([...e.dataTransfer.files]);}}}><div className="viewport-toolbar"><div className="segmented"><button className={mode==='scene'?'active':''} onClick={()=>{setMode('scene');setSceneBrush(false);}}><Box/>关卡</button><button disabled={!asset} className={mode==='voxel'?'active':''} onClick={()=>{setMode('voxel');setSceneBrush(false);}}><Package/>模型</button></div><div className="segmented tool-modes">{([['translate',Move,'移动'],['rotate',RotateCw,'旋转'],['scale',Maximize,'缩放']] as const).map(([t,Icon,label])=><button key={t} title={label} disabled={mode==='voxel'} className={tool===t&&!sceneBrush&&mode==='scene'?'active':''} onClick={()=>{setBoxSelection(null);setTool(t);setSceneBrush(false);}}><Icon/><span>{label}</span></button>)}</div><button title="网格吸附 0.25 m / 15°" className={snap?'active':''} onClick={()=>setSnap(!snap)}><Magnet/></button><button title={ortho?'切换透视':'切换正交'} className={ortho?'active':''} onClick={()=>setOrtho(!ortho)}><Grid2X2/></button><button title="聚焦全部 F" onClick={()=>focus(v=>v+1)}><Focus/></button></div>
 <Viewport boxSelection={activeBox} onBoxChange={bounds=>setBoxSelection(v=>v?{...v,bounds}:null)} binding={bindingPreview?.asset===asset?bindingPreview:null} bindingCell={bindingCell} onBindingCell={setBindingCell} sceneBrush={sceneBrush} focusInitialSelection={embedded} resourceLimits={limits} project={project} selection={selection} mode={mode} tool={tool} brush={brush} brushSize={brushSize} color={color} snap={snap} ortho={ortho} focusTick={focusTick} source={imported?.object} onSelect={select} onTransform={update} onPaint={patch=>{if(asset&&selected&&!selectionLocked){let changed=false;commit(p=>{changed=editVoxels(p,selected.id,mode,patch.cells,patch,{knownChange:true});});if(changed){if(brush==='paint'||brush==='add')remember(color);tutorial?.onAction('paint');}}}} onColor={pickColor} onError={setError}/>
 {imported&&<div className="import-preview"><strong>源模型预览 · {imported.source.name}</strong><span>1 单位 = 1 米 · 保留原始轴向与轴心</span><div><label>分辨率 <select value={resolution} onChange={e=>setResolution(Number(e.target.value) as 32|64|128|256|512)}><option>32</option><option>64</option><option>128</option><option>256</option><option>512</option></select></label>{embedded&&<label>填充 <select value={voxelFill} onChange={e=>setVoxelFill(e.target.value==='solid'?'solid':'shell')}><option value="shell">表面壳</option><option value="solid">实心</option></select></label>}<button className="primary" onClick={()=>void convert()} disabled={!!busy}>转换为体素</button><button onClick={()=>setImported(null)}>取消</button></div></div>}
 <div className="viewport-footer"><MousePointer2/> {activeBox?'拖控制轴调整选框':mode==='scene'?(sceneBrush?'单击应用笔刷':'单击选择 · Shift 多选'):'单击编辑预制体'} · 左拖模型旋转 · 左拖空白平移 · 滚轮缩放<span><button title="撤销 Ctrl+Z" onClick={undo} disabled={!history.current.past.length}><Undo2/></button><button title="重做 Ctrl+Shift+Z" onClick={redo} disabled={!history.current.future.length}><Redo2/></button></span></div></section>
 <aside className="right-panel"><div className="panel-title"><Settings/>属性 <span>{selection.length>1?selection.length+' 项':''}</span></div>{selected?<><div className="object-name"><Box/><input aria-label={mode==='voxel'?'预制体名称':'物件名称'} value={mode==='voxel'&&asset?asset.name:selected.name} disabled={selectionLocked} onChange={e=>{if(mode==='voxel'&&asset)commit(p=>{p.assets.find(a=>a.id===asset.id)!.name=e.target.value;});else update([{id:selected.id,name:e.target.value}]);}}/></div>{mode==='scene'&&!activeBox&&<section className="inspector-section"><h3><ChevronDown/>变换</h3>{renderField('position','位置')}{renderField('rotation','旋转')}{renderField('scale','缩放')}<button className="wide" disabled={selectionLocked} onClick={()=>{if(!asset)return;update([{id:selected.id,position:[selected.position[0],-asset.origin[1]*selected.scale[1],selected.position[2]]}]);}}><ArrowDownToLine/>落到地面</button><div className="button-row"><button onClick={duplicate} disabled={selectionLocked}><Copy/>复制</button><button onClick={remove} disabled={selectionLocked}><Trash2/>删除</button></div><label className="stack-label">标签<input aria-label="标签" value={selected.tags.join(',')} disabled={selectionLocked} onChange={e=>update([{id:selected.id,tags:e.target.value.split(',').filter(Boolean)}])}/></label></section>}
 {asset&&<>{mode==='scene'&&selection.length===1&&!activeBox&&<section className="inspector-section"><button className="wide" disabled={selectionLocked||!!imported||!sceneVisibility(project).get(selected!.id)} onClick={()=>{setSceneBrush(false);setBoxSelection({nodeId:selected!.id,bounds:initialVoxelBox(asset),tool:'translate'});}}>3D 框选拆分</button></section>}{activeBox&&<BoxSelectionPanel asset={asset} value={activeBox} onChange={setBoxSelection} onExtract={extractBox} onClose={()=>setBoxSelection(null)}/>}<section className="inspector-section"><h3><ChevronDown/>历史颜色</h3>{colorHistory.length?<div className="swatches" aria-label="历史颜色">{colorHistory.map(c=><button key={c} title={c} aria-label={'历史颜色 '+c} style={{background:c}} className={color===c?'chosen':''} onClick={()=>pickColor(c)}/>)}</div>:<p className="muted history-empty">选色、吸色或涂色后会记录在这里，最多保留 16 色。</p>}<div className="brush-buttons">{([['add',Plus,'增加'],['remove',Minus,'删除'],['paint',Paintbrush,'涂色'],['pick',Pipette,'吸色']] as const).map(([b,Icon,label])=><button key={b} className={brush===b&&(mode==='voxel'||sceneBrush)?'active':''} onClick={()=>{setBoxSelection(null);setBrush(b);if(mode==='scene')setSceneBrush(true);}} title={label}><Icon/><span>{label}</span></button>)}</div><ColorPicker value={color} onChange={setColor} onRemember={remember}/><label className="stack-label">{brush==='add'?'增加：每次在命中面外放置 1 格':'笔刷尺寸'}<select disabled={brush==='add'} value={brush==='add'?1:brushSize} onChange={e=>setBrushSize(Number(e.target.value))}><option value={1}>1 × 1 × 1</option><option value={3}>3 × 3 × 3</option><option value={5}>5 × 5 × 5</option></select></label><p className="muted">{asset.dimensions.join(' × ')} · 每格 {asset.voxelSize.toFixed(3)} m</p><div className="asset-edit-scope"><strong>{mode==='voxel'?'预制体编辑：'+asset.name:'单一物件编辑：'+selected.name}</strong><p>{mode==='voxel'?project.nodes.filter(n=>n.assetId===asset.id).length+' 个物件直接引用此预制体，修改会同步给它们。已在关卡中独立修改的物件保持原样。':'涂色、增删体素只影响当前物件，首次修改自动隔离；不改变预制体和其他物件。'}</p></div><button className="wide" onClick={()=>void reopenSource()} disabled={!asset.sourceId}><RotateCw/>从源模型重新转换</button></section></>}
 {asset&&(asset.rig||bindingRig)&&!imported&&<BindingPanel key={`${selected.id}:${mode}`} asset={asset} source={bindingRig} locked={selectionLocked} box={activeBox?.bounds} cell={bindingCell} onPreview={setBindingPreview} onApply={(rig,owners)=>commit(p=>{replaceAssetFields(p,selected.id,mode,{rig,owners});})} onError={setError}/>}
 {selected.kind!=='mesh'&&<p className="muted pad">{selected.kind==='group'?'分组节点保留层级。其子物件可在场景树单独选择。':'标记随工程和天工交付包保存，具体玩法行为在天工中接入。'}</p>}</>:<div className="empty-inspector"><MousePointer2/><p>选择物件查看属性</p><small>拖入模型，开始搭建你的关卡</small></div>}</aside></main>
 <footer className="statusbar"><span><Check/>{status}</span><span>{project.nodes.filter(n=>n.kind==='mesh').length} 个物件 <i/>天工 0.4.19</span></footer>
 <input hidden multiple ref={input} type="file" accept=".glb,.obj,.mtl,.png,.jpg,.jpeg,.webp,.binvox,.zip" onChange={e=>{if(e.target.files)void importFiles([...e.target.files]);e.target.value='';}}/><input hidden ref={openInput} type="file" accept=".vxlproj,.zip" onChange={e=>{const f=e.target.files?.[0];if(f)void task('读取工程…',async()=>{cancel.current=new AbortController();assertBudget(f.size,getResourceLimits().projectBytes,'工程文件大小（字节）');replace(await openProjectInBackground(new Uint8Array(await f.arrayBuffer()),cancel.current.signal),true);});e.target.value='';}}/>
 {error&&<div className="toast" role="alert"><span>{error}</span><button aria-label="关闭错误" onClick={()=>setError('')}><X/></button></div>}
 {busy&&<div className="busy-overlay"><div><div className="spinner"/><strong>{busy}</strong><p>大模型可能需要更长时间，请稍候。</p>{(busy.includes('转换')||busy.includes('交付')||busy.includes('保存')||busy.includes('工程'))&&<button onClick={()=>{cancel.current?.abort(new Error('转换已取消'));cancelVoxelProcessing();void window.desktop?.cancelConversion();}}>取消任务</button>}</div></div>}
 {draft&&<Modal title="发现上次的编辑草稿" onClose={()=>setDraft(null)}><p>恢复「{draft.name}」继续编辑，或保留当前画面。这里是本机自动草稿，不是从资源管理器选择的工程文件。</p><div className="button-row"><button className="primary" onClick={()=>{replace(draft);setDraft(null);}}>恢复草稿</button><button onClick={()=>setDraft(null)}>使用当前工程</button></div></Modal>}
 {settings&&<Modal title="设置" onClose={()=>setSettings(false)}>{updateState&&<UpdatePanel state={updateState} busy={!!busy} onCheck={()=>void task('检查更新…',async()=>{await window.desktop?.checkForUpdates?.();})} onDownload={()=>void window.desktop?.downloadUpdate?.().catch(e=>setError(String(e)))} onInstall={()=>void installUpdate()} onDownloads={()=>void window.desktop?.openUpdateDownloads?.().catch(e=>setError(String(e)))}/>}
 {embedded?<p>模型与贴图通过方镜本地服务转换，编辑内容保留在本次窗口中。</p>:<><p>安装包已内置 binvox，通常无需配置。转换完全在本机进行。</p><p className="readiness">{binvoxStatus}</p><label className="stack-label">binvox 路径<input readOnly value={binvox||'尚未配置'}/></label><button className="primary" disabled={!window.desktop} onClick={()=>void task('选择 binvox…',async()=>{const p=await window.desktop!.chooseBinvox();if(p){setBinvox(p);const check=await window.desktop!.checkBinvox();setBinvoxStatus(check.message);}})}>选择 binvox</button><p className="muted">{window.desktop?'Windows 选择 binvox.exe；Mac 选择有执行权限的 binvox。':'当前为网页预览，运行转换请使用桌面版。'}<br/>M 系列 Mac 使用官方 Intel 程序，需要 Rosetta 2。若内置程序不可用，可从 https://www.patrickmin.com/binvox/ 下载后点“选择 binvox”。</p></>}
 <ResourceSettings value={limits} onSave={async value=>{const saved=window.desktop?await window.desktop.setResourceLimits(value):value;updateLimits(setResourceLimits(saved,!embedded));if(!embedded&&!ready.current){const recovered=await loadDraft();if(recovered){validateProject(recovered);setDraft(recovered);}ready.current=true;setError('');}}}/></Modal>}
 {help&&<Help onClose={()=>setHelp(false)}/>}
 {exportOpen&&<Modal title="导出与交付" onClose={()=>setExportOpen(false)}><p>保留独立物件与层级，继续在天工中搭建玩法。</p><button className="export-choice" onClick={()=>void exportFile('forgeax')}><Package/><span><strong>天工 0.4.19 交付包</strong><small>原生 Pack 作者源、标记与导入说明</small></span><Download/></button><button className="export-choice" onClick={()=>void exportFile('project')}><Save/><span><strong>可编辑工程包</strong><small>源模型、体素颜色、关卡与实例</small></span><Download/></button><button className="export-choice" onClick={()=>void exportFile('glb')}><Box/><span><strong>通用 GLB 场景</strong><small>模型节点与基础颜色，适合预览和交换</small></span><Download/></button><p className="muted">建议同时交付工程包与天工包。天工内的玩法改动不会反向同步到本工具。</p></Modal>}
 </div>;
}
function Modal({title,onClose,children}:{title:string;onClose:()=>void;children:React.ReactNode}){return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}><div className="modal" role="dialog" aria-modal="true" aria-label={title}><div className="modal-title"><h2>{title}</h2><button aria-label="关闭" onClick={onClose}><X/></button></div>{children}</div></div>;}
