import { create } from "zustand";
import type { DirectorAssetRef, DirectorObject } from "../schema/directorProject";
import { useDirectorStore } from "../store/directorStore";
import { flushStudioDirector, reloadStudioDirector } from "./studioSync";
import type { HostCanvasAsset } from "./hostBridge";
import type { VoxelRig } from "../../../../studio/geometry/rig.mjs";

export type Vec = [number, number, number];
export type VoxelNode = { id: string; name: string; assetId?: string; parentId?: string; visible: boolean; locked: boolean; position: Vec; rotation: Vec; scale: Vec };
export type VoxelAsset = { id: string; name: string; dimensions: Vec; origin: Vec; voxelSize: number; cells: Record<string, string>; rig?: VoxelRig; owners?: Record<string,number> };
export type VoxelModel = { id: string; name: string; project: { updatedAt: string; assets: VoxelAsset[]; nodes: VoxelNode[] }; scope?: { nodeIds?: string[]; bounds?: { min: Vec; max: Vec } } };
export type VoxelBrush = "paint" | "add" | "delete";
export type VoxelPick = { objectId: string; nodeId: string; cell: Vec; normal: Vec };
export type VoxelResolution = 32 | 64 | 128 | 256 | 512;
type StudioJob = { id: string; status: string; progress?: number; error?: string; modelId?: string; output?: { modelId?: string }; warnings?: string[] };
type StudioSummary = {
  revision: number;
  project: {
    assets: { id: string; name: string; url: string; mime: string; relativePath?: string }[];
    models: { id: string; name: string; instanceId?: string; project: { updatedAt: string } }[];
    scenes: { id: string; instances: { id: string; modelId?: string }[] }[];
  };
  jobs: StudioJob[];
};
type VoxelControls = {
  directorId: string | null;
  summary: StudioSummary | null;
  brush: VoxelBrush | null;
  target: "prefab" | "instance";
  color: string;
  pick: VoxelPick | null;
  error: string;
};
export const useVoxelStudio = create<VoxelControls>(() => ({
  directorId: null, summary: null, brush: null, color: "#cf6744", target: "instance", pick: null, error: "",
}));

export async function studioRequest<T>(path: string, body?: object) {
  const response = await fetch(path, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : { cache: "no-store" });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || "方境服务请求失败");
  return result as T;
}

export function studioAction<T>(type: string, fields: object = {}) {
  return studioRequest<{ result: T }>("/api/actions?summary=1", { type, ...fields }).then(response => response.result);
}

let refreshPromise: Promise<StudioSummary> | undefined;
export function refreshVoxelStudio() {
  if (!refreshPromise) {
    refreshPromise = studioRequest<StudioSummary>("/api/state?summary=1").then(summary => {
      const current = useVoxelStudio.getState().summary;
      if (!current || current.revision !== summary.revision) useVoxelStudio.setState({ summary });
      return summary;
    }).finally(() => { refreshPromise = undefined; });
  }
  return refreshPromise;
}

export function startVoxelStudio(directorId: string) {
  useVoxelStudio.setState({ directorId });
  const refresh = () => void refreshVoxelStudio().catch(() => {});
  refresh();
  const timer = window.setInterval(refresh, 1400);
  return () => {
    window.clearInterval(timer);
    useVoxelStudio.setState({ directorId: null, summary: null, brush: null, pick: null, error: "" });
  };
}

export const notifyVoxelError = (error: unknown) => useVoxelStudio.setState({ error: error instanceof Error ? error.message : String(error) });

export async function importVoxelSources(files: File[]) {
  const payload = await Promise.all(files.map(file => new Promise<{ name: string; relativePath: string; data: string; mime: string }>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve({
      name: file.name, relativePath: file.webkitRelativePath || file.name, data: String(reader.result).split(",")[1],
      mime: file.type || "application/octet-stream",
    });
    reader.readAsDataURL(file);
  })));
  return studioAction<{ assetIds: string[]; modelIds: string[] }>("asset.import", { files: payload });
}

export async function getSourceAssetIds(asset: DirectorAssetRef) {
  if (asset.studioAssetIds?.length) return asset.studioAssetIds;
  const stored = /\/api\/resources\/([a-z0-9-]+)$/i.exec(asset.url)?.[1];
  if (stored) return [stored];
  const response = await fetch(asset.url);
  if (!response.ok) throw new Error("无法读取原始模型");
  const blob = await response.blob();
  return (await importVoxelSources([new File([blob], asset.fileName, { type: blob.type })])).assetIds;
}

export function resolveVoxelCanvasOrigin(query: URLSearchParams, sourceNodeId: string | undefined, assetIds: string[], canvasAssets: HostCanvasAsset[]) {
  const boardId = query.get("boardId");
  const deskNodeId = query.get("instanceId");
  if (!boardId || !deskNodeId) return {};
  const models = canvasAssets.filter((asset) => asset.kind === "model");
  const byResource = models.filter((asset) => asset.resourceId && assetIds.includes(asset.resourceId));
  const source = models.find((asset) => asset.sourceNodeId === sourceNodeId)
    ?? (byResource.length === 1 ? byResource[0] : undefined);
  return { boardId, deskNodeId, sourceNodeId: source?.sourceNodeId ?? sourceNodeId };
}

export async function attachVoxelModel(modelId: string, { select = true, ...options }: { objectId?: string; name?: string; sourceAssetIds?: string[]; select?: boolean } = {}) {
  const directorId = useVoxelStudio.getState().directorId;
  if (!directorId || !await flushStudioDirector()) throw new Error("请先同步当前导演场景");
  const result = await studioAction<{ objectId?: string; id?: string }>("director.voxel.attach", { directorId, modelId, ...options });
  await Promise.all([reloadStudioDirector(), refreshVoxelStudio()]);
  const id = result.objectId ?? result.id ?? options.objectId;
  if (id && select) useDirectorStore.getState().selectObject(id);
}

export async function waitForVoxelJob(id: string, onProgress: (job: StudioJob) => void) {
  for (;;) {
    const job = (await refreshVoxelStudio()).jobs.find(candidate => candidate.id === id);
    if (!job) throw new Error("找不到体素化任务");
    onProgress(job);
    if (job.status === "success" || job.status === "completed" || job.status === "succeeded") {
      const modelId = job.modelId ?? job.output?.modelId;
      if (!modelId) throw new Error("体素化任务未返回模型");
      return modelId;
    }
    if (job.status === "failed" || job.status === "cancelled") throw new Error(job.error || "体素化任务已结束");
    await new Promise(resolve => setTimeout(resolve, 650));
  }
}

export function resolveInstanceModel(summary: StudioSummary | null, object: DirectorObject) {
  if (!object.voxel) return undefined;
  const { modelId, sceneId, instanceId } = object.voxel;
  return summary?.project.scenes.find(scene => scene.id === sceneId)?.instances.find(item => item.id === instanceId)?.modelId ?? modelId;
}

let editing = false;
export async function editVoxel(object: DirectorObject, pick: VoxelPick, brush: VoxelBrush) {
  const { target, color, summary } = useVoxelStudio.getState();
  if (!object.voxel || object.locked || editing) return;
  useVoxelStudio.setState({ pick, error: "" });
  const cell = brush === "add" ? pick.cell.map((coordinate, index) => coordinate + pick.normal[index]) : pick.cell;
  editing = true;
  try {
    if (!await flushStudioDirector()) throw new Error("请先同步当前导演场景");
    const { sceneId, instanceId, modelId } = object.voxel;
    await studioAction("model.paint", {
      modelId: target === "instance" ? resolveInstanceModel(summary, object) : modelId,
      ...(target === "instance" ? { sceneId, instanceId } : {}),
      nodeId: pick.nodeId,
      edits: [{ x: cell[0], y: cell[1], z: cell[2], color: brush === "delete" ? null : color }],
    });
    if (brush === "add") useVoxelStudio.setState({ pick: null });
    await refreshVoxelStudio();
  } finally {
    editing = false;
  }
}

export async function traverseStudioHistory(type: "history.undo" | "history.redo") {
  if (!await flushStudioDirector()) throw new Error("请先同步当前导演场景");
  await studioAction(type);
  await Promise.all([reloadStudioDirector(), refreshVoxelStudio()]);
}

export function downloadStudioResource(resource: { url?: string; id?: string; name?: string }) {
  const link = document.createElement("a");
  link.href = resource.url || "/api/resources/" + encodeURIComponent(resource.id ?? "");
  link.download = resource.name ?? "";
  link.click();
}
