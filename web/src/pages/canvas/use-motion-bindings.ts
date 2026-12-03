import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import type { CanvasNodeData, CanvasConnection, CanvasNodeMetadata } from "@/types/canvas";
import { inputKeys, loadBinding, motionInputIndex, previewBinding, saveBinding } from "@/lib/canvas/rig-binding";

export function inputsChanged(model: CanvasNodeData, inputs: CanvasNodeData[]) {
    return (
        !!model.metadata?.rigInputs &&
        JSON.stringify(model.metadata.rigInputs) !== JSON.stringify(inputKeys(inputs))
    );
}

/** Rebuild a private playback asset after deleting an input node/edge or restoring a graph from history. */
export function useMotionBindings(
    boardId: string,
    studio: boolean,
    nodes: CanvasNodeData[],
    edges: CanvasConnection[],
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>,
    report: (s: string) => void,
) {
    const inputIndex = useMemo(() => motionInputIndex(nodes, edges), [nodes, edges]);
    const live = useRef({ boardId, nodes, inputIndex, report });
    live.current = { boardId, nodes, inputIndex, report };
    const running = useRef(new Map<string, string>());
    const failures = useRef(new Map<string, string>());
    useEffect(() => {
        for (const model of nodes) {
            const key = boardId + "/" + model.id;
            const inputs = inputIndex.get(model.id) || [];
            if (!inputsChanged(model, inputs)) {
                failures.current.delete(key);
                continue;
            }
            const signature = JSON.stringify([inputKeys(inputs), model.metadata?.content, model.metadata?.rigInputs]);
            if (running.current.get(key) === signature || failures.current.get(key) === signature) continue;
            running.current.set(key, signature);
            const current = (committed?: CanvasNodeMetadata) => {
                const l = live.current,
                    m = l.nodes.find((n) => n.id === model.id);
                return (
                    l.boardId === boardId &&
                    (m?.metadata?.content === model.metadata?.content ||
                        Boolean(committed?.fangjingModelId && m?.metadata?.fangjingModelId === committed.fangjingModelId)) &&
                    running.current.get(key) === signature &&
                    JSON.stringify(inputKeys(l.inputIndex.get(model.id) || [])) === JSON.stringify(inputKeys(inputs))
                );
            };
            void (async () => {
                const b = await loadBinding(model, inputs);
                try {
                    if (!current()) return;
                    const mappings = model.metadata?.rigMappings || {};
                    const p = await previewBinding(b, model, b.initialAlignment, mappings);
                    if (!current()) return;
                    const patch = await saveBinding(boardId, studio, model, inputs, b, b.initialAlignment, mappings, p, current);
                    if (current(patch))
                        setNodes((prev) =>
                            prev.map((n) => (n.id === model.id ? { ...n, metadata: { ...n.metadata, ...patch, errorDetails: undefined } } : n)),
                        );
                } finally {
                    b.dispose();
                }
            })()
                .catch((e) => {
                    if (!current()) return;
                    failures.current.set(key, signature);
                    const error = e instanceof Error ? e.message : String(e);
                    live.current.report(model.title + " · " + error);
                    setNodes((prev) => prev.map((n) => (n.id === model.id ? { ...n, metadata: { ...n.metadata, errorDetails: error } } : n)));
                })
                .finally(() => {
                    if (running.current.get(key) === signature) running.current.delete(key);
                });
        }
    }, [boardId, studio, nodes, inputIndex, setNodes]);
    useEffect(
        () => () => {
            running.current.clear();
        },
        [],
    );
}
