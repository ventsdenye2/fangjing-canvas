import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { fjAction, fjRequest, watchFangjing, type Board, type FjState } from "@/services/api/fangjing";
import { publishLibraryBlob } from "@/services/api/project-library";
import { getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import { isMotionConnectionKind } from "@/lib/canvas/canvas-node-geometry";
import type { CanvasNodeMetadata } from "@/types/canvas";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import CanvasProjectPage from "./project";
import { rememberFangjingBoard } from "./fangjing-entry";

function boardProject(board: Board, local?: CanvasProject): CanvasProject {
    const now = new Date().toISOString();
    return {
        createdAt: now,
        updatedAt: now,
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "lines",
        showImageInfo: false,
        ...local,
        id: board.id,
        title: board.name,
        nodes: board.canvas?.nodes || board.nodes,
        connections: board.canvas?.connections || board.edges,
        viewport: board.canvas?.viewport || board.viewport || local?.viewport || { x: 0, y: 0, k: 1 },
    };
}

export function FangjingCanvasProject() {
    const { id = "" } = useParams();
    const hydrated = useCanvasStore((state) => state.hydrated);
    const local = useCanvasStore((state) => state.projects.some((project) => project.id === id));
    const [checked, setChecked] = useState("");
    useEffect(() => {
        if (!hydrated || local) return;
        if (import.meta.env.VITE_GITHUB_PAGES === "true") {
            setChecked(id);
            return;
        }
        let active = true;
        void fjRequest<FjState>("/api/state?summary=1")
            .then((state) => {
                if (!active) return;
                const board = state.project.boards.find((item) => item.id === id);
                if (board) {
                    const store = useCanvasStore.getState();
                    store.replaceProjects([boardProject(board), ...store.projects.filter((item) => item.id !== id)], store.deletedProjects);
                }
            })
            .catch(() => undefined)
            .finally(() => {
                if (active) setChecked(id);
            });
        return () => {
            active = false;
        };
    }, [hydrated, id, local]);
    if (!hydrated || (!local && checked !== id)) return <main className="p-8">正在读取画布…</main>;
    return <CanvasProjectPage key={id} />;
}

const resourceUrls = new Map<string, string>();

function resourceUrl(key?: string, current = "") {
    if (key && current.startsWith("/api/resources/")) resourceUrls.set(key, current);
    return current.startsWith("blob:") || !current ? (key && resourceUrls.get(key)) || "" : current;
}

function rigContent(source: NonNullable<CanvasNodeMetadata["rigSource"]>) {
    return source.resourceId ? `/api/resources/${encodeURIComponent(source.resourceId)}` : source.content;
}

function pendingMedia(project: Pick<CanvasProject, "nodes">) {
    const pending = new Map<string, { name: string; mime?: string }>();
    function add(key: string | undefined, content: string | undefined, name: string, mime?: string) {
        if (key && !resourceUrl(key, content)) pending.set(key, { name, mime });
    }
    function addNode(node: CanvasProject["nodes"][number]) {
        const data = node.metadata;
        if (!data) return;
        add(data.storageKey, isMotionConnectionKind(node.type) ? rigContent(data) : data.content, node.title, data.mimeType);
        if (data.rigSource) add(data.rigSource.storageKey, rigContent(data.rigSource), `${node.title}-source`, data.rigSource.mimeType);
        add(data.model3dPreviewKey, data.model3dPreview, `${node.title}-preview`, "image/png");
        for (const [index, image] of (data.images || []).entries()) add(image.storageKey, image.content, `${node.title}-${index + 1}`, image.mimeType);
        if (data.generatedOutput) addNode(data.generatedOutput);
    }
    project.nodes.forEach(addNode);
    return pending;
}

async function persistMedia(pending: ReturnType<typeof pendingMedia>) {
    for (const [key, { name, mime }] of pending) {
        const blob = await (key.startsWith("image:") ? getImageBlob(key) : getMediaBlob(key));
        if (!blob) continue;
        const type = mime || blob.type;
        const safe = name.replace(/[\\/:*?"<>|]/g, "_") || "asset";
        const id = await publishLibraryBlob(type === blob.type ? blob : new Blob([blob], { type }), safe, `browser:storage:${key}`);
        if (id) resourceUrls.set(key, `/api/resources/${id}`);
    }
}

function portableNode(node: CanvasProject["nodes"][number]): CanvasProject["nodes"][number] {
    if (!node.metadata) return node;
    const metadata = { ...node.metadata };
    metadata.content = resourceUrl(metadata.storageKey, isMotionConnectionKind(node.type) ? rigContent(metadata) : metadata.content) || undefined;
    if (metadata.rigSource) {
        metadata.rigSource = { ...metadata.rigSource, content: resourceUrl(metadata.rigSource.storageKey, rigContent(metadata.rigSource)) || undefined };
    }
    metadata.model3dPreview = resourceUrl(metadata.model3dPreviewKey, metadata.model3dPreview) || undefined;
    if (metadata.images) metadata.images = metadata.images.map((image) => ({ ...image, content: resourceUrl(image.storageKey, image.content) }));
    if (metadata.generatedOutput) metadata.generatedOutput = portableNode(metadata.generatedOutput);
    return { ...node, metadata };
}

export async function ensureFangjingSource(boardId: string, node: CanvasProject["nodes"][number]) {
    const boardName = useCanvasStore.getState().openProject(boardId)?.title || "无限画布";
    await persistMedia(pendingMedia({ nodes: [node] }));
    const { state } = await fjAction("board.node.upsert", { boardId, boardName, node: portableNode(node), ifMissing: true });
    return state.project.boards.find(({ id }) => id === boardId);
}

function graph(project: CanvasProject) {
    return { name: project.title, nodes: project.nodes.map(portableNode), edges: project.connections, viewport: project.viewport };
}

type Graph = ReturnType<typeof graph>;
const signature = (value: unknown) => JSON.stringify(value);
function changes<T extends { id: string }>(base: T[], local: T[]) {
    const previous = new Map(base.map((item) => [item.id, signature(item)]));
    const current = new Set(local.map(({ id }) => id));
    const remove = base.filter(({ id }) => !current.has(id)).map(({ id }) => id);
    const upsert = local.filter((item) => previous.get(item.id) !== signature(item));
    return remove.length || upsert.length ? { remove, upsert } : undefined;
}

function delta(base: Graph, local: Graph) {
    return { name: base.name !== local.name ? local.name : undefined, viewport: signature(base.viewport) !== signature(local.viewport) ? local.viewport : undefined, nodes: changes(base.nodes, local.nodes), edges: changes(base.edges, local.edges) };
}

function merge<T extends { id: string }>(base: T[], patch?: { remove: string[]; upsert: T[] }) {
    if (!patch) return base;
    const next = new Map(base.map((item) => [item.id, item]));
    for (const id of patch.remove) next.delete(id);
    for (const item of patch.upsert) next.set(item.id, item);
    return Array.from(next.values());
}

export function useFangjingBoardSync(projectId: string, projectLoaded: boolean, apply: (project: CanvasProject) => Promise<void>) {
    const [online, setOnline] = useState(false);
    const [problem, setProblem] = useState("");
    const applyRef = useRef(apply);
    applyRef.current = apply;
    useEffect(() => {
        if (import.meta.env.VITE_GITHUB_PAGES === "true") return;
        if (!projectLoaded || !projectId) return;
        let lastRevision = -1;
        let acknowledged: Graph | undefined;
        let initialBoardMissing = false;
        let sent = false;
        let ready = false;
        let applying = false;
        let active = true;
        let nested = false;
        let queuedRemote: FjState | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const write = async () => {
            if (!ready || applying || sent) return;
            const project = useCanvasStore.getState().openProject(projectId);
            if (!project) return;
            const pending = pendingMedia(project);
            if (!pending.size && signature(graph(project)) === signature(acknowledged)) return;
            sent = true;
            try {
                if (pending.size) await persistMedia(pending);
                const payload = graph(project);
                if (signature(payload) === signature(acknowledged)) return;
                if (!acknowledged) await fjAction("board.update", { boardId: projectId, name: payload.name });
                const initial = { name: payload.name, viewport: payload.viewport, nodes: { upsert: payload.nodes }, edges: { upsert: payload.edges } };
                const { state } = await fjAction("board.patch", { boardId: projectId, ...(acknowledged ? delta(acknowledged, payload) : initial) });
                acknowledged = payload;
                if (!queuedRemote || queuedRemote.revision < state.revision) queuedRemote = state;
                if (active) setProblem("");
            } catch (error) {
                if (active) setProblem(error instanceof Error ? error.message : "同步失败");
            } finally {
                sent = false;
                if (queuedRemote) {
                    const next = queuedRemote;
                    queuedRemote = undefined;
                    await receive(next);
                }
                if (active && useCanvasStore.getState().openProject(projectId) !== project) schedule();
            }
        };
        function schedule() {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => void write(), 250);
        }
        async function receive(state: FjState) {
            if (!active || state.revision <= lastRevision) return;
            if (sent || applying) {
                if (!queuedRemote || queuedRemote.revision < state.revision) queuedRemote = state;
                return;
            }
            lastRevision = state.revision;
            const local = useCanvasStore.getState().openProject(projectId);
            if (!local) return;
            if (!ready) rememberFangjingBoard(projectId);
            ready = true;
            const board = state.project.boards.find(({ id }) => id === projectId);
            if (!board) {
                if (!acknowledged) initialBoardMissing = true;
                schedule();
                return;
            }
            const remote = boardProject(board, local);
            const remoteGraph = graph(remote);
            if (signature(remoteGraph) === signature(acknowledged)) return;
            const localGraph = graph(local);
            const pending = acknowledged ? delta(acknowledged, localGraph) : initialBoardMissing ? delta({ ...localGraph, nodes: [], edges: [] }, localGraph) : undefined;
            acknowledged = remoteGraph;
            const next = { ...remote, title: pending?.name ?? remote.title, viewport: pending?.viewport ?? remote.viewport, nodes: merge(remote.nodes, pending?.nodes), connections: merge(remote.connections, pending?.edges) };
            if (signature(graph(next)) === signature(localGraph)) return;
            applying = true;
            try {
                const store = useCanvasStore.getState();
                nested = true;
                store.replaceProjects(
                    store.projects.map((item) => (item.id === projectId ? next : item)),
                    store.deletedProjects,
                );
                nested = false;
                await applyRef.current(next);
            } catch (error) {
                if (active) setProblem(error instanceof Error ? error.message : "载入远程画布修改失败");
            } finally {
                applying = false;
                if (pending) schedule();
                if (queuedRemote) {
                    const next = queuedRemote;
                    queuedRemote = undefined;
                    await receive(next);
                }
            }
        }
        const stop = watchFangjing(
            (state) => void receive(state),
            (connected) => {
                setOnline(connected);
                if (connected) schedule();
            },
            projectId,
        );
        const unsubscribe = useCanvasStore.subscribe((state, previous) => {
            if (nested || applying) return;
            if (state.openProject(projectId) !== previous.projects.find((item) => item.id === projectId)) schedule();
        });
        return () => {
            if (timer) {
                clearTimeout(timer);
                void write();
            }
            active = false;
            unsubscribe();
            stop();
        };
    }, [projectId, projectLoaded]);
    return { online, problem };
}
