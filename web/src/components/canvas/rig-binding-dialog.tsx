import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import localforage from "localforage";
import { Alert, Button, Modal, Spin } from "antd";
import { type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";
import { useFangjingHost } from "@/hooks/use-fangjing-host";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { originAlignment, type Alignment } from "@/lib/canvas/rig-motion";
import {
    inputKeys,
    loadBinding,
    mappingKey,
    matchBindingJoints,
    motionInputs,
    previewBinding,
    saveBinding,
    type Binding,
    type Mappings,
    type MotionEdge,
    type VoxelDraft,
} from "@/lib/canvas/rig-binding";
import { CanvasModel3dViewer } from "./canvas-model3d-viewer";
import { CanvasVoxelEditorModal } from "./canvas-voxel-editor-modal";

const mappingStore = localforage.createInstance({ name: "fangjing-canvas", storeName: "humanoid_mappings" });
const assetIdentity = (n: CanvasNodeData) => [
    n.id,
    n.metadata?.fangjingModelId || n.metadata?.resourceId || n.metadata?.storageKey || n.metadata?.content,
    n.metadata?.rigInfo?.clipIndex,
];

export function RigBindingDialog({
    edge,
    nodes,
    connections,
    onCancel,
    onApply,
}: {
    edge: MotionEdge;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    onCancel: () => void;
    onApply: (patch: CanvasNodeMetadata) => void;
}) {
    const model = nodes.find((n) => n.id === edge.toNodeId);
    const inputs = motionInputs(edge.toNodeId, nodes, [
        ...connections.filter(
            (e) => !(e.toNodeId === edge.toNodeId && (e.fromNodeId === edge.fromNodeId || (edge.kind === "skeleton" && e.kind === "skeleton"))),
        ),
        edge,
    ]);
    return model ? (
        <BindingDialog
            key={edge.fromNodeId + "/" + edge.toNodeId}
            model={model}
            inputs={inputs}
            expectedEdges={inputKeys(motionInputs(model.id, nodes, connections))}
            skeletonChange={edge.kind === "skeleton"}
            onCancel={onCancel}
            onApply={onApply}
        />
    ) : null;
}

function BindingDialog({
    model,
    inputs,
    expectedEdges,
    skeletonChange,
    onCancel,
    onApply,
}: {
    model: CanvasNodeData;
    inputs: CanvasNodeData[];
    expectedEdges: string[];
    skeletonChange: boolean;
    onCancel: () => void;
    onApply: (patch: CanvasNodeMetadata) => void;
}) {
    // Snapshot the proposed graph; moving a canvas node must not reset an in-progress mapping.
    const signature = JSON.stringify([assetIdentity(model), inputs.map(assetIdentity)]);
    const live = useRef({ signature, model, inputs });
    live.current = { signature, model, inputs };
    const [session] = useState(() => ({ model, inputs, signature, expectedEdges }));
    const [binding, setBinding] = useState<Binding>();
    const [alignment, setAlignment] = useState<Alignment>(originAlignment);
    const [mappings, setMappings] = useState<Mappings>(model.metadata?.rigMappings || {});
    const [draft, setDraft] = useState<VoxelDraft>();
    const [editor, setEditor] = useState(false);
    const [preview, setPreview] = useState<{ url: string; data: Awaited<ReturnType<typeof previewBinding>> }>();
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const { id: boardId = "" } = useParams();
    const studio = useFangjingHost();
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    useEffect(() => {
        let active = true,
            loaded: Binding | undefined;
        void loadBinding(session.model, session.inputs)
            .then(async (b) => {
                loaded = b;
                const saved: Mappings = {};
                for (const action of b.actions) {
                    const key = mappingKey(b, action.node, session.model);
                    const value = await mappingStore.getItem<Record<string, string>>(key).catch(() => null);
                    if (value) saved[key] = value;
                }
                if (!active) {
                    b.dispose();
                    return;
                }
                setMappings({ ...saved, ...session.model.metadata?.rigMappings });
                setBinding(b);
                setAlignment(b.initialAlignment);
            })
            .catch((e) => {
                if (active) setError(e.message);
            });
        return () => {
            active = false;
            loaded?.dispose();
        };
    }, [session]);
    const needsEditor = !!binding?.voxel && skeletonChange && !draft;
    const targetJoints = binding?.target.rig.joints || [];
    const overlayRig = useMemo(() => (binding ? { joints: binding.target.rig.joints, clips: [] } : undefined), [binding]);
    const takeDraft = useCallback(
        (p: VoxelDraft) => {
            if (
                !p.assets.some(
                    (a) =>
                        a.rig &&
                        a.owners &&
                        JSON.stringify(a.rig.joints.map((j) => [j.name, j.parent])) ===
                            JSON.stringify(overlayRig?.joints.map((j) => [j.name, j.parent])),
                )
            ) {
                setError("请先在编辑器中应用骨架绑定");
                return;
            }
            setDraft(p);
            setEditor(false);
            setError("");
        },
        [overlayRig],
    );
    useEffect(() => {
        if (!binding || needsEditor) return;
        let active = true,
            url = "";
        setPreview(undefined);
        setError("");
        void previewBinding(binding, session.model, alignment, mappings, draft)
            .then((data) => {
                if (active) {
                    url = URL.createObjectURL(data.blob);
                    setPreview({ url, data });
                }
            })
            .catch((e) => {
                if (active) setError(e.message);
            });
        return () => {
            active = false;
            if (url) URL.revokeObjectURL(url);
        };
    }, [binding, session, alignment, mappings, draft, needsEditor]);
    const apply = async () => {
        if (!preview || !binding || busy) return;
        setBusy(true);
        try {
            if (live.current.signature !== session.signature) throw Error("模型或连线已更新，请重新打开预览");
            const patch = await saveBinding(
                boardId,
                studio,
                session.model,
                session.inputs,
                binding,
                alignment,
                mappings,
                preview.data,
                (committed) =>
                    live.current.signature === session.signature ||
                    Boolean(
                        committed?.fangjingModelId &&
                        live.current.model.metadata?.fangjingModelId === committed.fangjingModelId &&
                        JSON.stringify(live.current.inputs.map(assetIdentity)) === JSON.stringify(session.inputs.map(assetIdentity)),
                    ),
                session.expectedEdges,
            );
            onApply(patch);
            for (const [key, value] of Object.entries(mappings)) void mappingStore.setItem(key, value).catch(() => {});
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            setBusy(false);
        }
    };
    return (
        <>
            <Modal
                title={model.title + " · 绑定预览"}
                open
                width="min(960px, 95vw)"
                centered
                onCancel={() => {
                    if (!busy) onCancel();
                }}
                maskClosable={false}
                okText="应用到此模型"
                cancelText="取消"
                onOk={() => void apply()}
                confirmLoading={busy}
                okButtonProps={{ disabled: !preview || needsEditor }}
            >
                {error && <Alert type="warning" message={error} />}
                {!binding && !error && <Spin />}
                {binding && (
                    <div className="grid gap-2">
                        <div>骨骼 · {binding.skeleton?.title || "模型内置骨骼"}</div>
                        {binding.voxel && skeletonChange && <Button onClick={() => setEditor(true)}>对齐骨架与修改方块归属</Button>}
                        {binding.skeleton && !binding.voxel && !binding.same && (
                            <details open>
                                <summary>骨架对齐</summary>
                                {(["offset", "angle"] as const).map((field) => (
                                    <label key={field} className="mr-3">
                                        {field === "offset" ? "位置" : "旋转（度）"}{" "}
                                        {["X", "Y", "Z"].map((axis, i) => (
                                            <input
                                                key={axis}
                                                aria-label={field + axis}
                                                type="number"
                                                className="w-16"
                                                value={alignment[field][i]}
                                                step="any"
                                                onChange={(e) =>
                                                    setAlignment({
                                                        ...alignment,
                                                        [field]: alignment[field].map((v, k) => (k === i ? Number(e.target.value) : v)),
                                                    })
                                                }
                                            />
                                        ))}
                                    </label>
                                ))}
                                <label>
                                    缩放{" "}
                                    <input
                                        type="number"
                                        className="w-20"
                                        step="any"
                                        value={alignment.scale}
                                        onChange={(e) => {
                                            if (+e.target.value > 0) setAlignment({ ...alignment, scale: +e.target.value });
                                        }}
                                    />
                                </label>
                            </details>
                        )}
                        {binding.actions.map(({ node, source, clip }) => {
                            const key = mappingKey(binding, node, session.model);
                            const manual = mappings[key] || {};
                            const mapped = matchBindingJoints(source.joints, targetJoints, manual);
                            const tracked = [...new Set(clip.tracks.map((t) => t.joint))];
                            const missing = tracked.filter((i) => mapped[i] < 0 && manual[source.joints[i].name] !== "__skip__").length;
                            return (
                                <details key={node.id} open={missing > 0 || undefined}>
                                    <summary>
                                        {node.title} · {missing ? "待匹配 " + missing + " 个关节" : "关节映射"}
                                    </summary>
                                    <div className="grid max-h-44 grid-cols-2 gap-1 overflow-y-auto">
                                        {tracked.map((i) => (
                                            <label key={i} className="grid grid-cols-2 items-center gap-1 text-xs">
                                                <span>{source.joints[i].name}</span>
                                                <select
                                                    value={manual[source.joints[i].name] ?? targetJoints[mapped[i]]?.name ?? ""}
                                                    onChange={(e) =>
                                                        setMappings({
                                                            ...mappings,
                                                            [key]: { ...manual, [source.joints[i].name]: e.target.value },
                                                        })
                                                    }
                                                >
                                                    <option value="">请选择</option>
                                                    <option value="__skip__">忽略此关节</option>
                                                    {targetJoints.map((j, k) => (
                                                        <option key={k} value={j.name}>
                                                            {j.name}
                                                        </option>
                                                    ))}
                                                </select>
                                            </label>
                                        ))}
                                    </div>
                                </details>
                            );
                        })}
                        {preview ? (
                            <div className="h-[44vh]">
                                <CanvasModel3dViewer src={preview.url} theme={theme} interactive showControls />
                            </div>
                        ) : (
                            !needsEditor && !error && <Spin />
                        )}
                    </div>
                )}
            </Modal>
            {editor && (
                <CanvasVoxelEditorModal
                    boardId={boardId}
                    node={model}
                    bindingRig={overlayRig}
                    onClose={() => setEditor(false)}
                    onDraft={takeDraft}
                />
            )}
        </>
    );
}
