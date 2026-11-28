import { useEffect, useMemo, useRef, useState } from "react";
import type { ThreeEvent } from "@react-three/fiber";
import { Box3, BufferAttribute, BufferGeometry, Color, Euler, Matrix4, MathUtils, Quaternion, Vector3 } from "three";
// The shared surface mesher is browser-safe and independent of the studio server.
// @ts-expect-error the shared ESM mesher is consumed by both JavaScript and TypeScript applications
import { generateMergedFaces } from "../../../../studio/geometry/voxel-surface.mjs";
import type { DirectorObject } from "../schema/directorProject";
import { useDirectorStore } from "../store/directorStore";
import { editVoxel, notifyVoxelError, resolveInstanceModel, studioRequest, useVoxelStudio, type Vec, type VoxelAsset, type VoxelModel, type VoxelNode } from "../io/voxelStudio";

type Face = { origin: Vec; normal: Vec; u: Vec; v: Vec; color: string };
const corners = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]];
const degrees = (rotation: Vec) => rotation.map(MathUtils.degToRad) as Vec;

function buildSurface(asset: VoxelAsset) {
  const faces: Face[] = generateMergedFaces(asset);
  const positions = new Float32Array(faces.length * 18);
  const colors = new Float32Array(positions.length);
  const normals = new Float32Array(positions.length);
  const color = new Color();
  let offset = 0;
  for (const face of faces) {
    color.set(face.color);
    for (const [u, v] of corners) {
      for (let axis = 0; axis < 3; axis++) positions[offset + axis] = asset.origin[axis] + (face.origin[axis] + face.u[axis] * u + face.v[axis] * v) * asset.voxelSize;
      normals.set(face.normal, offset);
      color.toArray(colors, offset);
      offset += 3;
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(normals, 3));
  geometry.setAttribute("color", new BufferAttribute(colors, 3));
  return geometry;
}

const cachedModels = new Map<string, Promise<VoxelModel>>();
function loadModel(id: string, revision: string) {
  const key = id + ":" + revision;
  const cached = cachedModels.get(key);
  if (cached) return cached;
  for (const existing of cachedModels.keys()) {
    if (existing.startsWith(id + ":") || cachedModels.size >= 12) cachedModels.delete(existing);
  }
  const task = studioRequest<VoxelModel>("/api/models/" + encodeURIComponent(id)).catch(error => {
    cachedModels.delete(key);
    throw error;
  });
  cachedModels.set(key, task);
  return task;
}

function meshBounds(model: VoxelModel) {
  const project = model.project;
  const nodes = new Map(project.nodes.map(node => [node.id, node]));
  const transforms = new Map<string, Matrix4>();
  const bounds = new Box3();
  function matrix(node: VoxelNode): Matrix4 {
    const existing = transforms.get(node.id);
    if (existing) return existing;
    const local = new Matrix4().compose(new Vector3(...node.position), new Quaternion().setFromEuler(new Euler(...degrees(node.rotation))), new Vector3(...node.scale));
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent) local.premultiply(matrix(parent));
    transforms.set(node.id, local);
    return local;
  }
  for (const node of project.nodes) {
    const asset = project.assets.find(candidate => candidate.id === node.assetId);
    if (!asset) continue;
    const min = new Vector3(...asset.origin);
    const max = new Vector3(...asset.dimensions).multiplyScalar(asset.voxelSize).add(min);
    bounds.union(new Box3(min, max).applyMatrix4(matrix(node)));
  }
  return bounds;
}

function VoxelSurface({ asset, node, object }: { asset: VoxelAsset; node: VoxelNode; object: DirectorObject }) {
  const geometry = useMemo(() => buildSurface(asset), [asset]);
  const picked = useVoxelStudio(state => state.pick?.objectId === object.id && state.pick.nodeId === node.id ? state.pick : null);
  useEffect(() => () => geometry.dispose(), [geometry]);
  const markerPosition = picked?.cell.map((coordinate, i) => asset.origin[i] + (coordinate + 0.5) * asset.voxelSize) as Vec | undefined;
  const markerSize = asset.voxelSize * 1.025;

  function onClick(event: ThreeEvent<MouseEvent>) {
    if (event.delta > 5 || !event.face) return;
    event.stopPropagation();
    const store = useDirectorStore.getState();
    const alreadySelected = store.selectedObjectId === object.id;
    store.selectObject(object.id);
    const normal = event.face.normal.toArray().map(Math.round) as Vec;
    const point = event.object.worldToLocal(event.point.clone()).addScaledVector(event.face.normal, -asset.voxelSize * 1e-4);
    const cell = point.toArray().map((coordinate, i) => Math.max(0, Math.min(asset.dimensions[i] - 1, Math.floor((coordinate - asset.origin[i]) / asset.voxelSize)))) as Vec;
    const pick = { objectId: object.id, nodeId: node.id, cell, normal };
    useVoxelStudio.setState({ pick });
    const { brush } = useVoxelStudio.getState();
    if (brush && alreadySelected && !node.locked && !object.locked) void editVoxel(object, pick, brush).catch(notifyVoxelError);
  }
  return (
    <>
      <mesh geometry={geometry} onClick={onClick} name={"voxel:" + node.name}>
        <meshStandardMaterial vertexColors roughness={0.85} />
      </mesh>
      {markerPosition ? <mesh position={markerPosition} raycast={() => null} userData={{ hideFromViewportCapture: true }}>
        <boxGeometry args={[markerSize, markerSize, markerSize]} />
        <meshBasicMaterial color="#ffd29a" wireframe transparent opacity={0.9} depthTest={false} />
      </mesh> : null}
    </>
  );
}

export function VoxelSceneModel({ object, normalize }: { object: DirectorObject; normalize: (bounds: Box3) => { position: Vec; scale: number } }) {
  const selected = useDirectorStore(state => state.selectedObjectId === object.id);
  const modelId = useVoxelStudio(state => selected && state.target === "prefab" ? object.voxel?.modelId : resolveInstanceModel(state.summary, object));
  const revision = useVoxelStudio(state => state.summary?.project.models.find(model => model.id === modelId)?.project.updatedAt) ?? "";
  const [model, setModel] = useState<VoxelModel | null>(null);
  const fixedFrame = useRef<{ prefabId: string | undefined; transform: ReturnType<typeof normalize> }>();
  useEffect(() => {
    let active = true;
    if (modelId) void loadModel(modelId, revision).then(next => {
      if (!active) return;
      const prefabId = object.voxel?.modelId;
      if (!fixedFrame.current || fixedFrame.current.prefabId !== prefabId) {
        fixedFrame.current = { prefabId, transform: normalize(meshBounds(next)) };
      }
      setModel(next);
    }, error => { if (active) notifyVoxelError(error); });
    return () => { active = false; };
  }, [modelId, normalize, object.voxel?.modelId, revision]);
  const normalization = object.voxel?.normalization ?? fixedFrame.current?.transform;
  if (!model || !normalization) return null;
  const assets = new Map(model.project.assets.map(asset => [asset.id, asset]));
  const childNodes = new Map<string | undefined, VoxelNode[]>();
  for (const node of model.project.nodes) {
    const children = childNodes.get(node.parentId) ?? [];
    children.push(node);
    childNodes.set(node.parentId, children);
  }
  function draw(node: VoxelNode): JSX.Element | null {
    if (!node.visible) return null;
    const asset = node.assetId && assets.get(node.assetId);
    return <group key={node.id} position={node.position} rotation={degrees(node.rotation)} scale={node.scale}>
      {asset ? <VoxelSurface asset={asset} node={node} object={object} /> : null}
      {childNodes.get(node.id)?.map(draw)}
    </group>;
  }
  return <group position={normalization.position} scale={normalization.scale}>{childNodes.get(undefined)?.map(draw)}</group>;
}
