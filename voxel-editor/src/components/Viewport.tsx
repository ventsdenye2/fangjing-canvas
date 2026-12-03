import {BoxSelectionVisual} from '../core/box-selection-visual';
import type {BoxSelection,VoxelBox} from '../core/voxel-box';
import {faceCell,applyVoxelBrush,type VoxelPatch} from '../core/voxel-brush';
import {editingAssetId} from '../core/voxel-edit';
import {visibleAssetIds} from '../core/scene-visibility';
import type {ResourceLimits} from '../core/resource-limits';
import {useEffect,useRef,useState} from 'react';
import * as T from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {TransformControls} from 'three/examples/jsm/controls/TransformControls.js';
import {buildViewportScene} from '../core/viewport-scene';
import {MeshWorkerClient} from '../core/worker-mesh';
import {isEffectivelyLocked} from '../core/scene-ops';
import type {Project,SceneNode,VoxelAsset,Vec3} from '../core/types';
import type {BindingPreview} from './BindingPanel';
import {jointColor,jointPositions} from '../core/voxel-rig';
export interface ViewportProps {boxSelection?:BoxSelection|null;onBoxChange?:(bounds:VoxelBox)=>void;binding?:BindingPreview|null;bindingCell?:Vec3|null;onBindingCell?:(cell:Vec3|null)=>void;sceneBrush?:boolean;focusInitialSelection?:boolean;resourceLimits:ResourceLimits;project:Project;selection:string[];mode:'scene'|'voxel';tool:'translate'|'rotate'|'scale';brush:'add'|'remove'|'paint'|'pick';brushSize:number;color:string;snap:boolean;ortho:boolean;focusTick:number;source?:T.Object3D|null;onSelect:(id:string|null,multi:boolean)=>void;onTransform:(updates:Partial<SceneNode>[])=>void;onPaint:(patch:VoxelPatch)=>void;onColor:(color:string)=>void;onError:(message:string)=>void;}

function addBindingOverlay(target:T.Mesh,binding:BindingPreview){
 const positions=jointPositions(binding.rig),lines:number[]=[],colors:number[]=[];
 const shades=binding.rig.joints.map((_,index)=>new T.Color(jointColor(index)));
 binding.rig.joints.forEach(({parent},index)=>{
  if(parent===-1)return;
  lines.push(...positions[parent].toArray(),...positions[index].toArray());
  colors.push(...shades[parent].toArray(),...shades[index].toArray());
 });
 const geometry=new T.BufferGeometry();
 geometry.setAttribute('position',new T.Float32BufferAttribute(lines,3));
 geometry.setAttribute('color',new T.Float32BufferAttribute(colors,3));
 const skeleton=new T.LineSegments(geometry,new T.LineBasicMaterial({vertexColors:true,depthTest:false,depthWrite:false}));
 skeleton.renderOrder=5;skeleton.userData.editorGeometry=true;target.add(skeleton);
 const pointGeometry=new T.BufferGeometry().setFromPoints(positions);
 pointGeometry.setAttribute('color',new T.Float32BufferAttribute(shades.flatMap(color=>color.toArray()),3));
 const points=new T.Points(pointGeometry,new T.PointsMaterial({vertexColors:true,size:7,sizeAttenuation:false,depthTest:false,depthWrite:false}));
 points.renderOrder=6;points.userData.editorGeometry=true;target.add(points);
 const size=binding.asset.voxelSize*1.03;
 const marker=new T.Mesh(new T.BoxGeometry(size,size,size),new T.MeshBasicMaterial({color:'#fff2cb',wireframe:true,depthTest:false,depthWrite:false}));
 marker.userData.editorGeometry=true;marker.renderOrder=7;marker.visible=false;marker.raycast=()=>{};target.add(marker);
 return marker;
}

function moveBindingMarker(marker:T.Mesh|undefined,binding:BindingPreview|null|undefined,cell:Vec3|null|undefined){
 if(!marker)return;
 marker.visible=!!(binding?.tinted&&cell);
 if(binding&&cell)marker.position.fromArray(cell.map((value,index)=>binding.asset.origin[index]+(value+.5)*binding.asset.voxelSize));
}
function disposeMaterials(root:T.Object3D){const materials=new Set<T.Material>();root.traverse((o:any)=>{if(o.material)for(const m of Array.isArray(o.material)?o.material:[o.material])materials.add(m);if(o.userData.editorGeometry)o.geometry?.dispose();if(o instanceof T.InstancedMesh)o.dispose();});for(const m of materials)m.dispose();}
function disposeSource(root:T.Object3D){const geometry=new Set<T.BufferGeometry>(),materials=new Set<T.Material>(),textures=new Set<T.Texture>();root.traverse((o:any)=>{if(o.geometry)geometry.add(o.geometry);if(o.material)for(const m of Array.isArray(o.material)?o.material:[o.material]){materials.add(m);for(const value of Object.values(m))if(value instanceof T.Texture)textures.add(value);}});for(const g of geometry)g.dispose();for(const m of materials)m.dispose();for(const t of textures)t.dispose();}
function frameContent(s:any,selectedId?:string){if(!s?.content)return;let target=s.content as T.Object3D;if(selectedId)s.content.traverse((object:T.Object3D)=>{if(object.userData.nodeId===selectedId)target=object;});const box=new T.Box3().setFromObject(target);if(box.isEmpty())return;const center=box.getCenter(new T.Vector3()),size=box.getSize(new T.Vector3()).length();s.orbit.target.copy(center);s.camera.position.copy(center).add(new T.Vector3(-.75,.65,-1).multiplyScalar(Math.max(size,.5)));s.camera.far=Math.max(2000,size*20);s.camera.near=Math.max(.001,Math.min(.1,size/10000));if(s.camera instanceof T.OrthographicCamera)s.camera.zoom=15/Math.max(size,1);s.camera.updateProjectionMatrix();s.orbit.update();s.dirty=true;}
function applyViewportTheme(host: HTMLElement, scene: T.Scene, selection: T.Box3Helper, redraw: () => void) {
 let grid: T.GridHelper;
 function refresh() {
  const styles = getComputedStyle(host);
  const color = (name: string) => styles.getPropertyValue(name).trim();
  scene.background = new T.Color(color('--viewport-background'));
  if (grid) { scene.remove(grid); grid.dispose(); }
  grid = new T.GridHelper(40, 80, color('--viewport-axis'), color('--viewport-grid'));
  grid.position.y = -.01;
  scene.add(grid);
  if (selection.material instanceof T.LineBasicMaterial) selection.material.color.set(color('--accent'));
  redraw();
 }
 refresh();
 const observer = new MutationObserver(refresh);
 observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-canvas-theme'] });
 return () => { observer.disconnect(); grid.dispose(); };
}

export default function Viewport(props:ViewportProps){
 const host=useRef<HTMLDivElement>(null),latest=useRef(props);latest.current=props;
 const state=useRef<any>(null),[loading,setLoading]=useState(false),[stats,setStats]=useState({fps:0,triangles:0,calls:0}),[renderError,setRenderError]=useState('');
 useEffect(()=>{const el=host.current!;const scene=new T.Scene();
 const camera=new T.PerspectiveCamera(42,1,.01,2000);camera.position.set(-11,9,-14);
 const renderer=new T.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});renderer.setPixelRatio(Math.min(devicePixelRatio,2));renderer.outputColorSpace=T.SRGBColorSpace;el.appendChild(renderer.domElement);
 const orbit=new OrbitControls(camera,renderer.domElement);orbit.target.set(0,1.5,0);orbit.enableDamping=true;orbit.mouseButtons={LEFT:T.MOUSE.ROTATE,MIDDLE:T.MOUSE.DOLLY,RIGHT:null};
 scene.add(new T.HemisphereLight(0xffffff,0x596477,1.8));const sun=new T.DirectionalLight(0xfff1db,2.4);sun.position.set(-8,15,-8);scene.add(sun);
 const gizmo=new TransformControls(camera,renderer.domElement);gizmo.setSize(.8);scene.add(gizmo.getHelper());
 const pivot=new T.Object3D();scene.add(pivot);let moved:{object:T.Object3D;parent:T.Object3D}[]=[];
 const worker=new MeshWorkerClient();orbit.addEventListener('change',()=>{if(state.current)state.current.dirty=true;});gizmo.addEventListener('change',()=>{if(state.current)state.current.dirty=true;});const boxHelper=new T.Box3Helper(new T.Box3());boxHelper.visible=false;scene.add(boxHelper);
 const disposeTheme=applyViewportTheme(el,scene,boxHelper,()=>{if(state.current)state.current.dirty=true;});
 gizmo.addEventListener('objectChange',()=>{if(latest.current.tool==='scale'){const values=pivot.scale.toArray();const d=values.reduce((a,b)=>Math.abs(b-1)>Math.abs(a-1)?b:a,1);pivot.scale.setScalar(Math.max(.01,d));}});
 gizmo.addEventListener('dragging-changed',e=>{orbit.enabled=!e.value;const s=state.current;if(e.value){moved=[];const selectedSet=new Set(latest.current.selection);s.content?.traverse((o:T.Object3D)=>{if(!selectedSet.has(o.userData.nodeId))return;let parent=o.parent;let nested=false;while(parent){if(selectedSet.has(parent.userData.nodeId))nested=true;parent=parent.parent;}const n=latest.current.project.nodes.find(n=>n.id===o.userData.nodeId);if(!nested&&!isEffectivelyLocked(latest.current.project,o.userData.nodeId)&&o.parent)moved.push({object:o,parent:o.parent});});for(const item of moved)pivot.attach(item.object);}else{const updates:Partial<SceneNode>[]=[];for(const {object,parent} of moved){parent.attach(object);updates.push({id:object.userData.nodeId,position:object.position.toArray() as Vec3,rotation:[T.MathUtils.radToDeg(object.rotation.x),T.MathUtils.radToDeg(object.rotation.y),T.MathUtils.radToDeg(object.rotation.z)],scale:object.scale.toArray() as Vec3});}pivot.rotation.set(0,0,0);pivot.scale.set(1,1,1);moved=[];latest.current.onTransform(updates);}});
 const canvas=renderer.domElement,ray=new T.Raycaster(),mouse=new T.Vector2();
 const dragThreshold=4;
 let gesture:{id:number;x:number;y:number;dragged:boolean;content:T.Object3D|null;hit:T.Intersection|undefined}|null=null;
 const touches=new Set<number>();
 const hitModel=(e:PointerEvent)=>{
  const s=state.current;if(!s?.content||s.failed)return;
  const rect=canvas.getBoundingClientRect();if(!rect.width||!rect.height)return;
  mouse.set((e.clientX-rect.left)/rect.width*2-1,-(e.clientY-rect.top)/rect.height*2+1);ray.setFromCamera(mouse,s.camera);
  return ray.intersectObject(s.content,true).find(({object})=>{
   if(!(object instanceof T.Mesh))return false;
   for(let ancestor:T.Object3D|null=object;ancestor;ancestor=ancestor.parent)if(!ancestor.visible)return false;
   return true;
  });
 };
 const preventRightAction=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();};
 const down=(e:PointerEvent)=>{
  if(e.button===2){preventRightAction(e);return;}
  if(e.pointerType==='touch'){
   touches.add(e.pointerId);
   if(touches.size>1){if(gesture)gesture.dragged=true;return;}
  }
  if(e.button!==0||gesture)return;
  const hit=hitModel(e),overModel=!!hit&&!hit.object.userData.editorGeometry;
  if(e.pointerType==='touch')orbit.touches.ONE=overModel?T.TOUCH.ROTATE:T.TOUCH.PAN;
  else {
   // OrbitControls swaps rotate and pan when a selection modifier is held.
   const modified=e.ctrlKey||e.metaKey||e.shiftKey;
   orbit.mouseButtons.LEFT=overModel!==modified?T.MOUSE.ROTATE:T.MOUSE.PAN;
  }
  gesture={id:e.pointerId,x:e.clientX,y:e.clientY,dragged:false,content:state.current?.content??null,hit};
 };
 const gizmoDragging=()=>gizmo.dragging||!!state.current?.boxVisual?.gizmo.dragging;
 const move=(e:PointerEvent)=>{
  if(!gesture||gesture.id!==e.pointerId||gesture.dragged)return;
  if(gizmoDragging()||Math.hypot(e.clientX-gesture.x,e.clientY-gesture.y)>dragThreshold)gesture.dragged=true;
  else e.stopImmediatePropagation();
 };
 const markGizmo=(e:PointerEvent)=>{
  if(e.button===2){preventRightAction(e);return;}
  if(gesture?.id===e.pointerId&&gizmoDragging())gesture.dragged=true;
 };
 const cancelGesture=(e:PointerEvent)=>{
  touches.delete(e.pointerId);
  if(gesture?.id!==e.pointerId)return;
  gesture=null;
  if(gizmo.dragging)gizmo.pointerUp(null);
  const boxGizmo=state.current?.boxVisual?.gizmo;
  if(boxGizmo?.dragging)boxGizmo.pointerUp(null);
 };
 const click=(e:PointerEvent)=>{
  touches.delete(e.pointerId);
  if(gesture?.id!==e.pointerId)return;
  const last=gesture;gesture=null;
  if(e.button!==0||last.dragged||gizmo.dragging||gizmo.axis||Math.hypot(e.clientX-last.x,e.clientY-last.y)>dragThreshold)return;
  const p=latest.current,s=state.current;if(!s?.content||p.source||s.loading||s.failed||p.boxSelection)return;
  const hit=s.content===last.content?last.hit:hitModel(e);
 if(p.mode==='scene'&&!p.sceneBrush&&!p.binding?.tinted){if(hit?.instanceId!==undefined&&hit.object.userData.instanceNodeIds){p.onSelect(hit.object.userData.instanceNodeIds[hit.instanceId]??null,e.shiftKey);return;}let obj:T.Object3D|undefined=hit?.object;while(obj&&!obj.userData.nodeId)obj=obj.parent??undefined;p.onSelect(obj?.userData.nodeId??null,e.shiftKey);return;}
 const n=p.project.nodes.find(n=>n.id===p.selection[0]),a=p.project.assets.find(a=>a.id===editingAssetId(n,p.mode));if(!a||!n||isEffectivelyLocked(p.project,n.id))return;
 if(p.mode==='scene'&&hit){let target:T.Object3D|undefined=hit.object;while(target&&!target.userData.nodeId)target=target.parent??undefined;const hitId=hit.instanceId!==undefined?hit.object.userData.instanceNodeIds?.[hit.instanceId]:target?.userData.nodeId;if(hitId!==n.id){if(hitId)p.onSelect(hitId,false);return;}}
 if(!hit||!hit.face){if(p.binding?.tinted)p.onBindingCell?.(null);return;}
 const point=hit.object.worldToLocal(hit.point.clone()).toArray() as Vec3;
 const target=faceCell(a,point,hit.face.normal.toArray() as Vec3);if(!target)return;
 if(p.binding?.tinted){p.onBindingCell?.(target.cell);return;}
 if(p.brush==='pick'){p.onColor(a.cells[target.cell.join(',')]);return;}
 try{const patch=applyVoxelBrush(a,target.cell,target.step,p.brush,p.color,p.brushSize);if(patch)p.onPaint(patch);}catch(error){p.onError(error instanceof Error?error.message:String(error));}
 };
 canvas.addEventListener('pointerdown',down,true);
 canvas.addEventListener('pointermove',move,true);
 canvas.addEventListener('pointerup',markGizmo,true);
 canvas.addEventListener('pointerup',click);
 canvas.addEventListener('pointercancel',cancelGesture,true);
 canvas.addEventListener('lostpointercapture',cancelGesture);
 canvas.addEventListener('contextmenu',preventRightAction,true);
 const resize=()=>{const w=el.clientWidth,h=el.clientHeight;renderer.setSize(w,h);const c=state.current?.camera??camera;if(c instanceof T.PerspectiveCamera)c.aspect=w/h;else if(c instanceof T.OrthographicCamera){c.left=-10*w/h;c.right=10*w/h;}c.updateProjectionMatrix();if(state.current)state.current.dirty=true;};
 state.current={scene,renderer,camera,orbit,gizmo,pivot,worker,content:null,assets:[],requested:new Set<VoxelAsset>(),source:false,loading:false,boxHelper,initialized:false,dirty:true,failed:false};const obs=new ResizeObserver(resize);obs.observe(el);resize();let frame=0,last=performance.now(),frames=0;const draw=()=>{frame=requestAnimationFrame(draw);if(document.hidden)return;orbit.update();const s=state.current;if(s.dirty||gizmo.dragging){renderer.render(scene,s.camera);s.dirty=false;frames++;}const now=performance.now();if(now-last>=1000){setStats({fps:Math.round(frames*1000/(now-last)),triangles:renderer.info.render.triangles,calls:renderer.info.render.calls});frames=0;last=now;}};draw();
 return()=>{cancelAnimationFrame(frame);obs.disconnect();disposeTheme();boxHelper.dispose();canvas.removeEventListener('pointerdown',down,true);canvas.removeEventListener('pointermove',move,true);canvas.removeEventListener('pointerup',markGizmo,true);canvas.removeEventListener('pointerup',click);canvas.removeEventListener('pointercancel',cancelGesture,true);canvas.removeEventListener('lostpointercapture',cancelGesture);canvas.removeEventListener('contextmenu',preventRightAction,true);state.current.boxVisual?.dispose();orbit.dispose();gizmo.dispose();worker.dispose();if(state.current.content){if(state.current.source)disposeSource(state.current.content);else disposeMaterials(state.current.content);}renderer.dispose();canvas.remove();};},[]);
 useEffect(()=>{const s=state.current;if(!s)return;let alive=true;s.loading=true;s.failed=false;setRenderError('');setLoading(true);const selectedNode=props.project.nodes.find(n=>n.id===props.selection[0]);const selectedAsset=props.project.assets.find(a=>a.id===editingAssetId(selectedNode,props.mode));const visibleIds=visibleAssetIds(props.project);const assets=props.source?[]:props.mode==='voxel'?(selectedAsset?[selectedAsset]:[]):props.project.assets.filter(a=>visibleIds.has(a.id));
 const binding=!props.source&&props.binding?.asset===selectedAsset?props.binding:null;
 const tinted=binding?.tinted;
 void (async()=>{try{for(const a of assets)s.requested.add(a);const geometries=await Promise.all(assets.map(a=>s.worker.get(a)));if(!alive)return;const geo=new Map(assets.map((a,i)=>[a.id,geometries[i]]));let content:T.Object3D;
 if(props.source)content=props.source.clone(true);else if(props.mode==='voxel'){content=new T.Group();if(selectedAsset)content.add(new T.Mesh(geo.get(selectedAsset.id),new T.MeshStandardMaterial({vertexColors:true,roughness:1})));}
 else {content=buildViewportScene(props.project,(a:VoxelAsset)=>geo.get(a.id)!,props.selection);content.traverse((o:T.Object3D)=>{if(o.userData.kind==='spawn'||o.userData.kind==='trigger'){const marker=new T.Mesh(o.userData.kind==='spawn'?new T.ConeGeometry(.2,.6,8):new T.BoxGeometry(1,1,1),new T.MeshBasicMaterial({color:o.userData.kind==='spawn'?'#a5e3bb':'#f6bf74',wireframe:o.userData.kind==='trigger',transparent:true,opacity:.8}));marker.userData.editorGeometry=true;marker.position.y=o.userData.kind==='spawn'?.3:.5;o.add(marker);}});}
 let bindingTarget:T.Mesh|undefined;
 if(binding){
  content.traverse(o=>{if(o instanceof T.Mesh&&(props.mode==='voxel'||o.userData.nodeId===selectedNode?.id))bindingTarget=o;});
  if(bindingTarget&&tinted){s.requested.add(tinted);const geometry=await s.worker.get(tinted);if(!alive){disposeMaterials(content);return;}bindingTarget.geometry=geometry;assets.push(tinted);}
 }
 s.boxVisual?.dispose();s.boxVisual=null;s.gizmo.detach();if(s.content){s.scene.remove(s.content);if(!s.source)disposeMaterials(s.content);else if(s.source!==props.source)disposeSource(s.content);}s.content=content;s.source=props.source;s.assets=assets;s.scene.add(content);content.updateMatrixWorld(true);for(const a of s.requested as Set<VoxelAsset>)if(!assets.includes(a)){s.worker.release(a);s.requested.delete(a);}
 s.boxHelper.visible=false;if(props.mode==='scene'&&!props.source){let target:T.Object3D|undefined;content.traverse(o=>{if(o.userData.nodeId===props.selection[0])target=o;});if(target&&selectedNode&&!isEffectivelyLocked(props.project,selectedNode.id)){s.pivot.position.copy(target.getWorldPosition(new T.Vector3()));s.pivot.rotation.set(0,0,0);s.pivot.scale.set(1,1,1);if(!latest.current.boxSelection&&!props.sceneBrush&&!tinted)s.gizmo.attach(s.pivot);s.boxHelper.box.setFromObject(target);s.boxHelper.visible=!s.boxHelper.box.isEmpty()&&!latest.current.boxSelection;
 const box=latest.current.boxSelection;if(box&&box.nodeId===selectedNode.id&&selectedAsset&&target instanceof T.Mesh){s.boxVisual=new BoxSelectionVisual(target,selectedAsset,s.scene,s.camera,s.renderer.domElement,s.orbit,box,bounds=>latest.current.onBoxChange?.(bounds),()=>{s.dirty=true;});}}}
 if(!s.initialized||s.lastMode!==props.mode||s.lastSource!==props.source||s.lastFocusTick!==latest.current.focusTick){const firstSelection=props.focusInitialSelection&&!s.framedInitialSelection?props.selection[0]:undefined;frameContent(s,firstSelection);if(firstSelection)s.framedInitialSelection=true;s.initialized=true;}s.lastFocusTick=latest.current.focusTick;s.lastMode=props.mode;s.lastSource=props.source;s.dirty=true;
 s.bindingMarker=bindingTarget&&binding?addBindingOverlay(bindingTarget,binding):undefined;
 moveBindingMarker(s.bindingMarker,binding,latest.current.bindingCell);
 }catch(e){if(alive){const message=e instanceof Error?e.message:String(e);s.failed=true;setRenderError(message);latest.current.onError(message);}}finally{if(alive){s.loading=false;setLoading(false);}}})();return()=>{alive=false;};
 },[props.project,props.selection,props.mode,props.source,props.resourceLimits,props.sceneBrush,props.binding,!!props.boxSelection]);
 useEffect(()=>{const s=state.current;if(s){moveBindingMarker(s.bindingMarker,props.binding,props.bindingCell);s.dirty=true;}},[props.binding,props.bindingCell]);
 useEffect(()=>{if(props.boxSelection)state.current?.boxVisual?.update(props.boxSelection);},[props.boxSelection]);
 // All controls share the canvas so pointer capture cannot strand OrbitControls.
 useEffect(()=>{const s=state.current;if(!s)return;const active=!!props.boxSelection;s.gizmo.enabled=!active;if(active)s.gizmo.detach();s.dirty=true;},[!!props.boxSelection]);
 useEffect(()=>{const s=state.current;if(!s)return;s.gizmo.setMode(props.tool);s.gizmo.setTranslationSnap(props.snap?.25:null);s.gizmo.setRotationSnap(props.snap?Math.PI/12:null);s.gizmo.setScaleSnap(props.snap?.25:null);s.dirty=true;},[props.tool,props.snap]);
 useEffect(()=>{const s=state.current;if(!s)return;const old=s.camera;const c=props.ortho?new T.OrthographicCamera(-10,10,10,-10,.01,2000):new T.PerspectiveCamera(42,1,.01,2000);c.position.copy(old.position);c.quaternion.copy(old.quaternion);const w=host.current!.clientWidth,h=host.current!.clientHeight;if(c instanceof T.PerspectiveCamera)c.aspect=w/h;else{c.left=-10*w/h;c.right=10*w/h;}c.updateProjectionMatrix();s.camera=c;s.orbit.object=c;s.gizmo.camera=c;if(s.boxVisual)s.boxVisual.gizmo.camera=c;s.orbit.update();s.dirty=true;},[props.ortho]);
 useEffect(()=>{const s=state.current;if(s&&!s.loading){frameContent(s);s.lastFocusTick=props.focusTick;}},[props.focusTick]);
 return <div ref={host} className="viewport" aria-label="三维编辑视口">{loading&&<div className="viewport-loading">正在后台生成体素表面…</div>}{renderError&&<div className="viewport-loading error">当前内容无法显示：{renderError}</div>}<div className="viewport-stats" aria-label="视口性能">{stats.fps?stats.fps+' FPS':'静止 · 按需渲染'} · {stats.triangles.toLocaleString()} 三角面 · {stats.calls} 次绘制</div></div>;
}
