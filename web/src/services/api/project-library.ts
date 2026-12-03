import { create } from "zustand";
import { getImageBlob } from "@/services/image-storage";
import { getMediaBlob } from "@/services/file-storage";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { CanvasNodeData } from "@/types/canvas";
import { fjAction, fjRequest } from "./fangjing";
import type { Model3dTaskKind } from "./model3d-ops";

export type LibraryKind = "image" | "video" | "audio" | "text" | "model3d" | "voxel" | "file" | "director" | "skeleton" | "animation";
export type LibraryItem = { id: string; kind: LibraryKind; name: string; url?: string; mime?: string; size?: number; resourceId?: string; modelId?: string; metadata?: { rigInfo?: NonNullable<CanvasNodeData["metadata"]>["rigInfo"]; identities?: string[]; tags?: string[]; fangjingDirectorId?: string; width?: number; height?: number; taskId?: string; model3dTaskKind?: Model3dTaskKind; rigType?: string } };
type LibrarySnapshot = { revision: number; items: LibraryItem[] };

export const useProjectLibrary = create<{ items: LibraryItem[]; online: boolean }>(() => ({ items: [], online: false }));
export const browserAssetIdentity = (id: string) => `browser:asset:${id}`;

const fileExtensions: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "video/mp4": "mp4", "video/webm": "webm",
    "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "model/gltf-binary": "glb", "model/gltf+json": "gltf", "application/x-fbx": "fbx", "model/fbx": "fbx", "model/3mf": "3mf", "text/plain": "txt",
};

export async function publishLibraryBlob(blob: Blob, title: string, identity?: string, metadata?: Record<string, unknown>, fileName?: string) {
    if (!blob.size) return undefined;
    const name = fileName || (fileExtensions[blob.type] && !title.toLowerCase().endsWith(`.${fileExtensions[blob.type]}`) ? `${title}.${fileExtensions[blob.type]}` : title);
    const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
    const result = await fjAction<{ assetIds: string[] }>("asset.import", { files: [{ name, identity, metadata, mime: blob.type || undefined, data: url.slice(url.indexOf(",") + 1) }] });
    return result.result.assetIds[0];
}

async function storedBlob(kind: string, storageKey?: string, url?: string, mime?: string) {
    const local = storageKey && await (kind === "image" ? getImageBlob(storageKey) : getMediaBlob(storageKey));
    if (local) return local;
    if (!url || url.startsWith("/api/resources/") || url.startsWith("/api/models/")) return undefined;
    const response = await fetch(url);
    if (!response.ok) return undefined;
    const blob = await response.blob();
    return !blob.type && mime ? new Blob([blob], { type: mime }) : blob;
}

function legacyAsset(legacy: Asset) {
    if (legacy.kind === "text") return Promise.resolve(new Blob([legacy.data.content], { type: "text/plain" }));
    if (legacy.kind === "image") return storedBlob(legacy.kind, legacy.data.storageKey, legacy.data.dataUrl, legacy.data.mimeType);
    return storedBlob(legacy.kind, legacy.data.storageKey, legacy.data.url, legacy.data.mimeType);
}

function nodeIdentity(boardId: string, nodeId: string, slot: string, key?: string, url?: string) {
    if (key) return `browser:storage:${key}`;
    if (!url || url.startsWith("blob:") || url.startsWith("/api/")) return undefined;
    let hash = 0;
    for (let i = 0; i < url.length; i += 1) hash = Math.imul(31, hash) + url.charCodeAt(i) | 0;
    return `browser:node:${boardId}:${nodeId}:${slot}:${hash}:${url.length}`;
}

export function startProjectLibrary() {
    if (!["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)) return () => {};
    let active = true;
    let revision = -1;
    let running = false;
    let queued = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempted = new Set<string>();
    const migratedBoards = new Set<string>();
    const ids = new Map<string, string>();

    function receive(snapshot: LibrarySnapshot) {
        if (!active || snapshot.revision < revision) return;
        revision = snapshot.revision;
        for (const item of snapshot.items) if (item.resourceId) for (const identity of item.metadata?.identities ?? []) ids.set(identity, item.resourceId);
        useProjectLibrary.setState({ items: snapshot.items, online: true });
        schedule();
    }

    async function ensure(identity: string, load: () => Promise<Blob | undefined>, title: string, metadata?: Record<string, unknown>) {
        if (ids.has(identity)) return ids.get(identity);
        if (attempted.has(identity)) return undefined;
        attempted.add(identity);
        try {
            const blob = await load();
            if (blob && active) {
                const id = await publishLibraryBlob(blob, title, identity, metadata);
                if (id) ids.set(identity, id);
                return id;
            }
        } catch (error) {
            console.warn("Project library migration could not read an asset", title, error);
            if (!useProjectLibrary.getState().online) attempted.delete(identity);
        }
    }

    async function migrateNode(boardId: string, node: CanvasNodeData) {
        const metadata = node.metadata;
        if (!metadata) return node;
        const next = { ...metadata };
        if (metadata.generatedOutput) {
            const output = await migrateNode(boardId, metadata.generatedOutput);
            if (output !== metadata.generatedOutput) next.generatedOutput = output;
            const ids = [output.metadata?.resourceId, ...(output.metadata?.images?.map(({ resourceId }) => resourceId) || []), ...(output.metadata?.texts?.map(({ resourceId }) => resourceId) || [])].filter((id): id is string => !!id);
            const added = ids.filter((id) => !metadata.generatedAssetIds?.includes(id));
            if (added.length) next.generatedAssetIds = [...new Set([...(metadata.generatedAssetIds ?? []), ...added])];
        }
        const mediaKind = ["image", "video", "audio", "model3d", "text"].includes(node.type) ? node.type : metadata.mimeType?.startsWith("image/") ? "image" : null;
        if (mediaKind && !metadata.fangjingModelId && (!metadata.resourceId || (!metadata.content?.startsWith("/api/") && !!metadata.storageKey))) {
            const isText = mediaKind === "text";
            const source = isText && metadata.status === "success" && metadata.generationMode === "text" ? metadata.content : !isText ? metadata.content : undefined;
            const identity = nodeIdentity(boardId, node.id, "content", metadata.storageKey, source);
            if (identity) {
                const id = await ensure(identity, () => isText ? Promise.resolve(new Blob([source ?? ""], { type: "text/plain" })) : storedBlob(mediaKind, metadata.storageKey, source, metadata.mimeType), node.title || node.id, {
                    width: metadata.naturalWidth, height: metadata.naturalHeight,
                    ...(mediaKind === "model3d" && metadata.model3dSourceTaskId ? {
                        taskId: metadata.model3dSourceTaskId, model3dTaskKind: metadata.model3dTaskKind, rigType: metadata.model3dRigType,
                    } : {}),
                });
                if (id) { next.resourceId = id; if (!isText) next.content = `/api/resources/${id}`; }
            }
        }
        if (metadata.texts?.some(({ resourceId, status }) => !resourceId && status === "success")) {
            next.texts = await Promise.all(metadata.texts.map(async (text) => {
                const identity = !text.resourceId && text.status === "success" ? nodeIdentity(boardId, node.id, text.id, undefined, text.content) : undefined;
                if (!identity) return text;
                const id = await ensure(identity, () => Promise.resolve(new Blob([text.content], { type: "text/plain" })), node.title || text.id);
                return id ? { ...text, resourceId: id } : text;
            }));
            if (next.texts.every((text, index) => text === metadata.texts?.[index])) next.texts = metadata.texts;
        }
        if (metadata.images?.some(({ resourceId }) => !resourceId)) {
            next.images = await Promise.all(metadata.images.map(async (image) => {
                if (image.resourceId) return image;
                const identity = nodeIdentity(boardId, node.id, image.id, image.storageKey, image.content);
                if (!identity) return image;
                const id = await ensure(identity, () => storedBlob("image", image.storageKey, image.content, image.mimeType), node.title || image.id, { width: image.naturalWidth, height: image.naturalHeight });
                return id ? { ...image, resourceId: id, content: `/api/resources/${id}` } : image;
            }));
            if (next.images.every((image, index) => image === metadata.images?.[index])) next.images = metadata.images;
        }
        if (!metadata.model3dConvertedResourceId || (!metadata.model3dConvertedUrl?.startsWith("/api/") && !!metadata.model3dConvertedKey)) {
            const identity = nodeIdentity(boardId, node.id, "converted", metadata.model3dConvertedKey, metadata.model3dConvertedUrl);
            if (identity) {
                const extension = metadata.model3dConvertedFormat || "glb";
                const id = await ensure(identity, () => storedBlob("model3d", metadata.model3dConvertedKey, metadata.model3dConvertedUrl, metadata.model3dConvertedMime), `${node.title || node.id}.${extension}`);
                if (id) { next.model3dConvertedResourceId = id; next.model3dConvertedUrl = `/api/resources/${id}`; }
            }
        }
        return Object.entries(next).some(([key, value]) => metadata[key as keyof typeof metadata] !== value) ? { ...node, metadata: next } : node;
    }

    async function migrate() {
        if (!active || !useProjectLibrary.getState().online) return;
        const assets = useAssetStore.getState();
        const canvas = useCanvasStore.getState();
        if (!assets.hydrated || !canvas.hydrated) return;
        for (const asset of assets.assets) {
            const dimensions = asset.kind === "text" ? {} : { width: asset.data.width, height: asset.data.height };
            await ensure(browserAssetIdentity(asset.id), () => legacyAsset(asset), asset.title, { title: asset.title, tags: asset.tags, source: asset.source, note: asset.note, ...dimensions });
        }
        for (const board of canvas.projects) {
            if (!active) return;
            const changes = new Map<CanvasNodeData, CanvasNodeData>();
            for (const node of board.nodes) {
                const migrated = await migrateNode(board.id, node);
                if (migrated !== node) changes.set(node, migrated);
            }
            const current = useCanvasStore.getState().openProject(board.id);
            if (!active || !current) continue;
            const nodes = current.nodes.map((node) => changes.get(node) ?? node);
            if (current.nodes.some((node) => changes.has(node))) useCanvasStore.getState().updateProject(board.id, { nodes });
            if (!migratedBoards.has(board.id)) {
                migratedBoards.add(board.id);
                try {
                    await fjAction("board.update", { boardId: board.id, name: current.title, nodes, edges: current.connections, viewport: current.viewport, ifMissing: true });
                } catch { migratedBoards.delete(board.id); }
            }
        }
    }

    function schedule() {
        if (!active) return;
        if (running) { queued = true; return; }
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            running = true;
            void migrate().finally(() => {
                running = false;
                if (queued) { queued = false; schedule(); }
            });
        }, 300);
    }

    const unsubscribeAssets = useAssetStore.subscribe(schedule);
    const unsubscribeCanvas = useCanvasStore.subscribe(schedule);
    const events = new EventSource("/api/library/events");
    events.addEventListener("change", (event: MessageEvent<string>) => receive(JSON.parse(event.data) as LibrarySnapshot));
    events.onerror = () => useProjectLibrary.setState({ online: false });
    void fjRequest<LibrarySnapshot>("/api/library").then(receive).catch(() => {});
    return () => {
        active = false;
        clearTimeout(timer);
        unsubscribeAssets();
        unsubscribeCanvas();
        events.close();
    };
}
