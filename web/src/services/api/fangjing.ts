import type { CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

export type Vec = [number, number, number];
export type Bounds = { min: Vec; max: Vec };
export type VoxelAsset = { id: string; name: string; dimensions: Vec; voxelSize: number; origin: Vec; cells: Record<string, string> };
export type VoxelNode = { id: string; name: string; assetId?: string; parentId?: string; visible: boolean; locked: boolean; position: Vec; rotation: Vec; scale: Vec };
export type FjModel = { id: string; name: string; instanceId?: string; project: { assets: (Omit<VoxelAsset, "cells"> & { cellCount: number })[]; nodes: VoxelNode[]; updatedAt?: string }; scope?: { nodeIds?: string[]; bounds?: Bounds } | null };
export type Instance = { id: string; modelId?: string; name?: string; kind?: string; parentId?: string; visible?: boolean; locked?: boolean; position: Vec; rotation: Vec; scale: Vec };
export type FjScene = { id: string; name: string; instances: Instance[] };
export type FjAsset = { id: string; name: string; mime: string; size: number; resourceId: string; url?: string; metadata?: { taskId?: string; rigType?: string } };
export type Board = { id: string; name: string; nodes: CanvasNodeData[]; edges: CanvasConnection[]; viewport?: ViewportTransform; canvas?: { nodes?: CanvasNodeData[]; connections?: CanvasConnection[]; viewport?: ViewportTransform } };
export type Selection = { kind: string; id: string; modelId?: string; sceneId?: string; instanceId?: string; nodeId?: string; bounds?: Bounds };
export type Job = { id: string; kind?: string; status: string; name?: string; error?: string; progress?: number; modelId?: string; assetIds?: string[]; warnings?: string[]; taskId?: string; result?: { assetIds?: string[]; riggable?: boolean; rigType?: string } };
export type FjState = {
    revision: number;
    project: { id: string; name: string; assets: FjAsset[]; models: FjModel[]; scenes: FjScene[]; boards: Board[]; documents?: FjDocument[]; selection?: Selection | null };
    jobs: Job[];
    versions: { id: string; name: string }[];
    canUndo: boolean;
    canRedo: boolean;
    setup: { tripoConfigured: boolean };
};
export type FjDocument = { id: string; title: string; content?: string };
export type TripoSettings = { configured: boolean; region: "global" | "cn"; proxy: string | null };

export async function fjRequest<T>(path: string, method = "GET", data?: object, signal?: AbortSignal): Promise<T> {
    const response = await fetch(path, { method, headers: data ? { "Content-Type": "application/json" } : undefined, body: data ? JSON.stringify(data) : undefined, signal });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) throw new Error(typeof payload?.error === "string" ? payload.error : payload?.message || `本地服务请求失败 (${response.status})`);
    return payload as T;
}

export function fjAction<T = unknown>(type: string, fields: object = {}) {
    return fjRequest<{ state: FjState; result: T }>("/api/actions?summary=1", "POST", { type, ...fields });
}

export function watchFangjing(onState: (state: FjState) => void, onConnection?: (connected: boolean) => void, boardId?: string) {
    let events: EventSource;
    function connect(focusedAt: number) {
        events?.close();
        const query = new URLSearchParams({ summary: "1" });
        if (boardId) {
            query.set("boardId", boardId);
            query.set("focusedAt", String(focusedAt));
        }
        events = new EventSource("/api/events?" + query);
        events.addEventListener("change", (event: MessageEvent<string>) => onState(JSON.parse(event.data) as FjState));
        events.onopen = () => onConnection?.(true);
        events.onerror = () => onConnection?.(false);
    }
    const focus = () => connect(Date.now());
    connect(document.visibilityState === "visible" ? Date.now() : 0);
    if (boardId) window.addEventListener("focus", focus);
    return () => {
        window.removeEventListener("focus", focus);
        events.close();
    };
}

export async function importFangjingFiles(files: File[]) {
    const payload = await Promise.all(
        files.map(async (file) => {
            const url = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result));
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(file);
            });
            return { name: file.name, relativePath: file.webkitRelativePath || undefined, mime: file.type || undefined, data: url.slice(url.indexOf(",") + 1) };
        }),
    );
    return fjAction<{ assetIds: string[]; modelIds?: string[] }>("asset.import", { files: payload });
}
