import type {VoxelPatch} from './voxel-brush';
import type {Project,SceneNode,VoxelAsset} from './types';
import {isEffectivelyLocked} from './scene-ops';
import {assignVoxelOwners} from './voxel-rig';
export function editingAssetId(node:SceneNode|undefined,mode:'scene'|'voxel'){return mode==='voxel'?(node?.prefabAssetId??node?.assetId):node?.assetId;}
export function replaceAssetFields(project:Project,nodeId:string,mode:'scene'|'voxel',change:Partial<VoxelAsset>):boolean{
 const node=project.nodes.find(n=>n.id===nodeId);if(!node||isEffectivelyLocked(project,nodeId))return false;
 const asset=project.assets.find(a=>a.id===editingAssetId(node,mode));if(!asset)return false;
 // Never edit the prefab in place, even if this is its only scene instance.
 if(mode==='scene'&&(!node.prefabAssetId||project.nodes.some(n=>n.id!==node.id&&n.assetId===asset.id))){
  const copy={...asset,...change,id:crypto.randomUUID(),name:node.name+' · 场景独立模型',instanceOnly:true};
  node.prefabAssetId??=asset.id;node.assetId=copy.id;project.assets.push(copy);
 }else Object.assign(asset,change);
 return true;
}

/** Scene edits detach automatically, retaining a link to the original prefab. */
export function editVoxels(project:Project,nodeId:string,mode:'scene'|'voxel',cells:Record<string,string>,bounds?:Pick<VoxelPatch,'origin'|'dimensions'>,options?:{knownChange:boolean}):boolean{
 const asset=project.assets.find(a=>a.id===editingAssetId(project.nodes.find(n=>n.id===nodeId),mode));if(!asset)return false;
 if(!options?.knownChange&&Object.keys(asset.cells).length===Object.keys(cells).length&&Object.keys(cells).every(k=>cells[k]===asset.cells[k]))return false;
 const owners=asset.rig?assignVoxelOwners(asset,asset.rig,cells,bounds?.origin):undefined;
 return replaceAssetFields(project,nodeId,mode,{...bounds,cells,...(owners&&{owners})});
}
