import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert, Button, Modal, Spin } from "antd";
import { fjRequest } from "@/services/api/fangjing";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasNodeData } from "@/types/canvas";

import type { Rig } from "@/lib/canvas/rig-motion";
import type { VoxelDraft } from "@/lib/canvas/rig-binding";

type EditorProps = { bindingRig?: Rig; onDraft?: (project:VoxelDraft)=>void; boardId: string; node: CanvasNodeData | null; onClose: () => void; onSaved?: (nodeId: string) => void };
type Mode = "current" | "new";
type SavedModel = { project: { updatedAt: string; name?: string } };
const editorPath = "/voxel-editor/?embedded=canvas";
const eventPrefix = "fangjing:voxel-editor:";

export function CanvasVoxelEditorModal({ node, ...props }: EditorProps) {
    const modelId = node?.metadata?.fangjingModelId;
    if (!node || !modelId) return null;
    return <EditorDialog key={`${props.boardId}:${node.id}:${modelId}`} {...props} node={node} modelId={modelId} />;
}

function EditorDialog({ boardId, node, modelId, onClose, onSaved, bindingRig, onDraft }: Omit<EditorProps, "node"> & { node: CanvasNodeData; modelId: string }) {
    const theme = useThemeStore((state) => state.theme);
    const frame = useRef<HTMLIFrameElement>(null);
    const sessionId = useRef(crypto.randomUUID());
    const pending = useRef<{ requestId: string; mode: Mode } | null>(null);
    const callbacks = useRef({ onClose, onSaved });
    callbacks.current = { onClose, onSaved };
    const [ready, setReady] = useState(false);
    const [busy, setBusy] = useState<"snapshot" | "write" | null>(null);
    const [editorBusy, setEditorBusy] = useState(false);
    const [error, setError] = useState("");

    useLayoutEffect(() => {
        const root = frame.current?.contentDocument?.documentElement;
        if (root && root.dataset.canvasTheme !== theme) root.dataset.canvasTheme = theme;
    }, [theme, ready]);

    useEffect(() => {
        const origin = window.location.origin;
        let active = true;
        let childReady = false;
        let initialized = false;
        let original: SavedModel["project"] | undefined;
        const initialize = () => {
            if (!active || !childReady || !original || initialized || !frame.current?.contentWindow) return;
            initialized = true;
            frame.current.contentWindow.postMessage({ type: `${eventPrefix}open`, sessionId: sessionId.current, project: original, bindingRig }, origin);
            setReady(true);
        };
        async function receive(event: MessageEvent) {
            if (!active || event.origin !== origin || event.source !== frame.current?.contentWindow || !event.data || typeof event.data !== "object") return;
            const data = event.data;
            if (data.type === `${eventPrefix}ready`) {
                childReady = true;
                initialize();
                return;
            }
            if (data.sessionId === sessionId.current && data.type === `${eventPrefix}dirty`) {
                setEditorBusy(data.busy === true);
                return;
            }
            const request = pending.current;
            if (data.type !== `${eventPrefix}project` || data.sessionId !== sessionId.current || !request || data.requestId !== request.requestId || !original) return;
            pending.current = null;
            const editedProject = data.project;
            if (!editedProject || editedProject.schemaVersion !== 1 || !Array.isArray(editedProject.assets) || !Array.isArray(editedProject.nodes)) {
                setError(typeof data.error === "string" ? data.error : "无法读取体素编辑器中的项目");
                setBusy(null);
                return;
            }
            if (onDraft) { setBusy(null); onDraft(editedProject); return; }
            setBusy("write");
            try {
                const { result } = await fjRequest<{ result: { nodeId: string } }>("/api/actions", "POST", {
                    type: "model.editVersion", boardId, nodeId: node.id, modelId, mode: request.mode, editedProject,
                    expectedModelUpdatedAt: original.updatedAt, resultOnly: true,
                    ...(request.mode === "new" && { name: typeof editedProject.name === "string" && editedProject.name.trim() && editedProject.name !== original.name ? editedProject.name.trim() : `${node.title || original.name || "体素模型"} · 编辑版` }),
                });
                if (!active) return;
                callbacks.current.onSaved?.(result.nodeId);
                callbacks.current.onClose();
            } catch (reason) {
                if (active) setError(reason instanceof Error ? reason.message : "无法保存体素编辑结果");
            } finally {
                if (active) setBusy(null);
            }
        }
        window.addEventListener("message", receive);
        void fjRequest<SavedModel>(`/api/models/${encodeURIComponent(modelId)}`).then(({ project }) => {
            if (!active) return;
            if (!project?.updatedAt) throw new Error("无法读取原体素模型的版本");
            original = project;
            initialize();
        }).catch((reason: Error) => { if (active) setError(reason.message); });
        return () => {
            active = false;
            pending.current = null;
            window.removeEventListener("message", receive);
        };
    }, [boardId, modelId, node.id, node.title, bindingRig, onDraft]);

    function save(mode: Mode) {
        if (!ready || busy || editorBusy || pending.current || !frame.current?.contentWindow) return;
        const requestId = crypto.randomUUID();
        pending.current = { requestId, mode };
        setBusy("snapshot");
        setError("");
        frame.current.contentWindow.postMessage({ type: `${eventPrefix}get-project`, sessionId: sessionId.current, requestId }, window.location.origin);
    }

    return <Modal
        title={`编辑体素 · ${node.title || "体素模型"}`} open centered width="calc(100vw - 32px)" zIndex={1200}
        onCancel={onClose} maskClosable={false} closable={busy !== "write"} keyboard={busy !== "write"}
        footer={onDraft ? [<Button key="cancel" onClick={onClose}>取消</Button>,<Button key="draft" type="primary" disabled={!ready || !!busy || editorBusy} onClick={()=>save("current")}>使用此绑定预览</Button>] : [
            <Button key="cancel" disabled={busy === "write"} onClick={onClose}>取消</Button>,
            <Button key="current" disabled={!ready || Boolean(busy) || editorBusy} onClick={() => save("current")}>替换当前节点</Button>,
            <Button key="new" type="primary" disabled={!ready || Boolean(busy) || editorBusy} onClick={() => save("new")}>保存为新节点</Button>,
        ]}
    >
        {error && <Alert className="mb-2" type="error" message={error} />}
        <div className="relative h-[75vh] overflow-hidden rounded-lg border border-current/15">
            {!ready && !error && <div className="absolute inset-0 grid place-items-center" role="status"><Spin description="正在载入体素编辑器…" /></div>}
            <iframe ref={frame} src={editorPath} title="体素编辑器" data-canvas-theme={theme} style={{ colorScheme: theme }} className={`h-full w-full border-0 ${ready ? "" : "invisible"}`} />
        </div>
    </Modal>;
}
