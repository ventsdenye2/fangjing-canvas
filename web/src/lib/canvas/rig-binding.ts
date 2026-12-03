import { fjRequest } from "@/services/api/fangjing";
import { publishLibraryBlob } from "@/services/api/project-library";
import { uploadMediaFile } from "@/services/file-storage";
import type { CanvasNodeMetadata, CanvasNodeData, CanvasConnection } from "@/types/canvas";
import {
    alignJoints,
    bakeGlb,
    bindMeshes,
    defaultAlignment,
    disposeMotion,
    matchBones,
    motionSource,
    originAlignment,
    readMotion,
    retarget,
    type Alignment,
    type Rig,
} from "./rig-motion";

export type VoxelDraft = {
    schemaVersion: number;
    name: string;
    updatedAt: string;
    assets: { rig?: Rig; owners?: Record<string, number>; id: string }[];
    nodes: unknown[];
    sources: unknown[];
};
export type MotionEdge = Omit<CanvasConnection, "id">;
type MotionSource = ReturnType<typeof motionSource>;

/**
 * Index motion inputs once per graph snapshot. Binding effects can inspect
 * several model cards on the same render; scanning every edge and doing a
 * linear node lookup for each card made that path O(models * edges * nodes).
 */
export function motionInputIndex(nodes: CanvasNodeData[], edges: MotionEdge[]) {
    const grouped = new Map<string, Map<string, CanvasNodeData>>();
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const edge of edges) {
        if (edge.plannedBinding || (edge.kind !== "skeleton" && edge.kind !== "animation")) continue;
        const node = byId.get(edge.fromNodeId);
        if (!node || node.type !== edge.kind) continue;
        const inputs = grouped.get(edge.toNodeId);
        if (inputs) inputs.set(node.id, node);
        else grouped.set(edge.toNodeId, new Map([[node.id, node]]));
    }
    return new Map(Array.from(grouped, ([id, inputs]) => [id, Array.from(inputs.values())]));
}

export function motionInputs(modelId: string, nodes: CanvasNodeData[], edges: MotionEdge[]) {
    return motionInputIndex(nodes, edges).get(modelId) || [];
}
export function inputKeys(inputs: CanvasNodeData[]) {
    return inputs.map((n) => n.type + "/" + n.id).sort();
}
function sourceKey(source: MotionSource) {
    return JSON.stringify(
        source.resourceId
            ? ["resource", source.resourceId, source.mimeType]
            : source.storageKey
              ? ["storage", source.storageKey, source.mimeType]
              : ["url", source.content, source.mimeType],
    );
}

export function bindingContextKey(model: CanvasNodeData, inputs: CanvasNodeData[]) {
    return JSON.stringify([
        model.id,
        model.metadata?.fangjingModelId,
        sourceKey(model.metadata || {}),
        sourceKey(motionSource(model)),
        model.metadata?.rigInputs,
        model.metadata?.rigAwaitsSkeleton,
        inputs.map((n) => [n.type, n.id, sourceKey(motionSource(n)), n.metadata?.rigInfo?.clipIndex ?? 0]).sort(),
    ]);
}

function skeletonKey(joints: Rig["joints"]) {
    return JSON.stringify(joints.map((joint) => [joint.name, joint.parent]));
}
function awaitsSkeleton(model: CanvasNodeData, skeleton?: CanvasNodeData) {
    return !skeleton && Boolean(model.metadata?.rigAwaitsSkeleton || model.metadata?.rigInputs?.some((key) => key.startsWith("skeleton/")));
}

export async function loadBinding(model: CanvasNodeData, inputs: CanvasNodeData[]) {
    const base = motionSource(model);
    const cache = new Map<string, ReturnType<typeof readMotion>>();
    const read = (src: MotionSource) => {
        const key = sourceKey(src);
        if (!cache.has(key)) cache.set(key, readMotion(src));
        return cache.get(key)!;
    };
    const skeleton = inputs.find((n) => n.type === "skeleton");
    const voxelModelId = model.metadata?.fangjingModelId;
    const dispose = () => {
        for (const pending of cache.values())
            void pending.then(
                (value) => disposeMotion(value.root),
                () => {},
            );
    };
    try {
        const [voxel, loaded, standalone] = await Promise.all([
            voxelModelId
                ? fjRequest<{ project: VoxelDraft }>("/api/models/" + encodeURIComponent(voxelModelId)).then((result) => result.project)
                : undefined,
            voxelModelId ? undefined : read(base),
            skeleton ? read(motionSource(skeleton)) : undefined,
        ]);
        const embedded = voxel?.assets.find((asset) => asset.rig)?.rig;
        const target = standalone ?? loaded ?? { rig: embedded ?? { joints: [], clips: [] } };
        if (skeleton && !target.rig.joints.length) throw Error("选中的骨骼文件没有可用关节");
        const waiting = awaitsSkeleton(model, skeleton);
        const actions = waiting
            ? []
            : await Promise.all(
                  inputs
                      .filter((n) => n.type === "animation")
                      .map(async (n) => {
                          const source = await read(motionSource(n));
                          const clip = source.rig.clips[n.metadata?.rigInfo?.clipIndex ?? 0];
                          if (!clip || !clip.tracks.length) throw Error("动作文件中找不到 " + n.title);
                          return { node: n, source: source.rig, clip };
                      }),
              );
        const same = target === loaded || (!!loaded && JSON.stringify(target.rig.joints) === JSON.stringify(loaded.rig.joints));
        const initialAlignment =
            model.metadata?.rigAlignment && model.metadata.rigInputs?.includes("skeleton/" + skeleton?.id)
                ? model.metadata.rigAlignment
                : same || !skeleton || !loaded
                  ? originAlignment
                  : defaultAlignment(target.rig.joints, loaded.root);
        return { target, actions, skeleton, voxel, same, initialAlignment, base, waiting, context: bindingContextKey(model, inputs), dispose };
    } catch (e) {
        dispose();
        throw e;
    }
}
export type Binding = Awaited<ReturnType<typeof loadBinding>>;
export type Mappings = NonNullable<CanvasNodeMetadata["rigMappings"]>;
export function mappingKey(binding: Binding, source: CanvasNodeData, _model?: CanvasNodeData) {
    const action = binding.actions.find((item) => item.node.id === source.id);
    return JSON.stringify([
        action ? skeletonKey(action.source.joints) : sourceKey(motionSource(source)),
        skeletonKey(binding.target.rig.joints),
    ]);
}

export function matchBindingJoints(source: Rig["joints"], target: Rig["joints"], overrides: Record<string, string>) {
    const identical = skeletonKey(source) === skeletonKey(target);
    if (identical && !Object.keys(overrides).length) return source.map((_, i) => i);
    return matchBones(source, target, overrides).map((index, i) => (identical && !Object.hasOwn(overrides, source[i].name) ? i : index));
}

function repeatedNames(joints: Rig["joints"]) {
    const names = new Set<string>(),
        repeated = new Set<string>();
    for (const joint of joints) {
        if (names.has(joint.name)) repeated.add(joint.name);
        names.add(joint.name);
    }
    return repeated;
}

export function mappedRig(binding: Binding, joints: Rig["joints"], mappings: Mappings, reference = joints) {
    const repeatedTargetNames = repeatedNames(reference);
    // A baked GLB can introduce wrapper joints. Resolve the name selected in the
    // dialog against each asset's own joint indices before writing its tracks.
    const assetJoints = reference === joints ? reference.map((_, i) => i) : matchBindingJoints(reference, joints, {});
    const clips = binding.actions.map(({ node, source, clip }) => {
        const key = mappingKey(binding, node);
        const overrides = Object.hasOwn(mappings, key) ? mappings[key] : {};
        const repeatedSourceNames = repeatedNames(source.joints);
        const manual = (name: string) => (Object.hasOwn(overrides, name) ? overrides[name] : undefined);
        const referenceIndices = matchBindingJoints(source.joints, reference, overrides);
        const mapping = referenceIndices.map((index) => assetJoints[index] ?? -1);
        const targets = new Map<number, number>();
        const tracks = clip.tracks.filter((track) => {
            const name = source.joints[track.joint].name;
            const override = manual(name);
            if (override !== undefined && (repeatedSourceNames.has(name) || repeatedTargetNames.has(override)))
                throw Error("关节名称重复，请使用名称唯一的骨骼：" + name);
            if (override === "__skip__") return false;
            const target = mapping[track.joint];
            const referenceIndex = referenceIndices[track.joint];
            if (target < 0 && referenceIndex >= 0) throw Error("体素资源缺少目标关节：" + reference[referenceIndex].name);
            const previous = targets.get(target);
            if (target >= 0 && previous !== undefined && previous !== track.joint)
                throw Error("多个动作关节指向同一目标，请检查映射：" + joints[target].name);
            if (target >= 0) targets.set(target, track.joint);
            return true;
        });
        const kept = { ...clip, tracks };
        return { ...retarget(kept, source.joints, joints, mapping), name: node.title };
    });
    const used = new Set<string>();
    for (const c of clips) {
        const base = c.name;
        let i = 2;
        while (used.has(c.name)) c.name = base + " (" + i++ + ")";
        used.add(c.name);
    }
    return { joints, clips };
}

export async function previewBinding(binding: Binding, _model: CanvasNodeData, alignment: Alignment, mappings: Mappings, draft?: VoxelDraft) {
    const { waiting } = binding;
    if (binding.voxel) {
        const input = draft ?? binding.voxel;
        const project = { ...input, assets: input.assets.map((asset) => ({ ...asset })) };
        if (waiting) {
            for (const a of project.assets) {
                delete a.rig;
                delete a.owners;
            }
        } else {
            let bound = false;
            const reference = project.assets.find((asset) => asset.rig)?.rig?.joints;
            for (const a of project.assets)
                if (a.rig) {
                    a.rig = mappedRig(binding, a.rig.joints, mappings, reference);
                    bound = true;
                }
            if (!bound && (binding.actions.length || binding.skeleton)) throw Error("请先在体素编辑器中对齐并应用骨骼");
        }
        const response = await fetch("/api/voxel/preview", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ project: { ...project, sources: [] } }),
        });
        if (!response.ok) throw Error((await response.json().catch(() => null))?.error || "体素预览失败");
        return { blob: await response.blob(), project };
    }
    const src = await readMotion(binding.base);
    try {
        if (waiting) return { blob: await bakeGlb(src.root, src.bones, []), project: undefined };
        if (
            !Number.isFinite(alignment.scale) ||
            alignment.scale <= 0 ||
            alignment.offset.length !== 3 ||
            alignment.angle.length !== 3 ||
            ![...alignment.offset, ...alignment.angle].every(Number.isFinite)
        )
            throw Error("骨骼对齐包含无效的变换");
        const joints = alignJoints(binding.target.rig.joints, alignment);
        if (!joints.length && binding.actions.length) throw Error("请先为模型连接骨骼");
        const rig = mappedRig(binding, joints, mappings);
        const reuse =
            binding.same &&
            alignment.scale === 1 &&
            alignment.offset.every((value) => value === 0) &&
            alignment.angle.every((value) => value === 0);
        const assembly = rig.joints.length ? bindMeshes(src.root, joints, src.bones, reuse) : { root: src.root, bones: src.bones };
        return { blob: await bakeGlb(assembly.root, assembly.bones, rig.clips), project: undefined };
    } finally {
        disposeMotion(src.root);
    }
}

export async function saveBinding(
    boardId: string,
    studio: boolean,
    model: CanvasNodeData,
    inputs: CanvasNodeData[],
    binding: Binding,
    alignment: Alignment,
    mappings: Mappings,
    preview: Awaited<ReturnType<typeof previewBinding>>,
    isCurrent?: (committed?: CanvasNodeMetadata) => boolean,
    expectedEdges?: string[],
): Promise<CanvasNodeMetadata> {
    const checkCurrent = (committed?: CanvasNodeMetadata) => {
        if (binding.context !== bindingContextKey(model, inputs) || isCurrent?.(committed) === false)
            throw Error("模型或绑定来源已更新，请重新预览");
    };
    checkCurrent();
    const patch: CanvasNodeMetadata = {
        rigInputs: inputKeys(inputs),
        rigAlignment: alignment,
        rigMappings: mappings,
        rigAwaitsSkeleton: binding.waiting,
        model3dPreview: undefined,
        model3dPreviewKey: undefined,
    };
    if (preview.project) {
        const { result } = await fjRequest<{ result: { modelId: string } }>("/api/actions", "POST", {
            type: "model.editVersion",
            boardId,
            nodeId: model.id,
            modelId: model.metadata?.fangjingModelId,
            mode: "current",
            expectedModelUpdatedAt: binding.voxel!.updatedAt,
            editedProject: preview.project,
            resultOnly: true,
            motion: {
                inputs: inputs.map((n) => ({ id: n.id, kind: n.type })),
                alignment,
                mappings,
                awaitsSkeleton: patch.rigAwaitsSkeleton,
                ...(expectedEdges && { expectedEdges }),
            },
        });
        const committed = {
            ...patch,
            fangjingModelId: result.modelId,
            content: "/api/models/" + result.modelId + "/preview.glb",
            storageKey: undefined,
            resourceId: undefined,
            mimeType: "model/gltf-binary",
        };
        checkCurrent(committed);
        return committed;
    }
    const { content, resourceId, storageKey, mimeType } = binding.base;
    patch.rigSource = { content, resourceId, storageKey, mimeType };
    if (studio) {
        const id = await publishLibraryBlob(preview.blob, model.title.replace(/\.(glb|fbx)$/i, "") + " · 绑定.glb");
        if (!id) throw Error("保存绑定模型失败");
        checkCurrent();
        return { ...patch, content: "/api/resources/" + id, resourceId: id, storageKey: undefined, mimeType: "model/gltf-binary" };
    }
    const saved = await uploadMediaFile(preview.blob, "rigged-glb");
    checkCurrent();
    return { ...patch, content: saved.url, storageKey: saved.storageKey, resourceId: undefined, mimeType: saved.mimeType };
}
