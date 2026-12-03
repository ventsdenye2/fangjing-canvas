import { Checkbox, Modal } from "antd";
import { nanoid } from "nanoid";
import { CanvasNodeType, type CanvasNodeData, type CanvasConnection, type CanvasNodeMetadata } from "@/types/canvas";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { fjAction } from "@/services/api/fangjing";
import { readMotion, disposeMotion } from "@/lib/canvas/rig-motion";

type Info = NonNullable<CanvasNodeMetadata["rigInfo"]>;
type Part = { type: CanvasNodeType.Skeleton | CanvasNodeType.Animation; name: string; info: Info };

function choose(parts: Part[], title: string) {
    return new Promise<Part[]>((resolve) => {
        let picked = parts.map((_, i) => i);
        Modal.confirm({
            title: "导入骨骼与动作 · " + title,
            okText: "导入所选",
            cancelText: "跳过提取",
            content: (
                <Checkbox.Group
                    className="grid max-h-72 overflow-y-auto"
                    defaultValue={picked}
                    options={parts.map((p, i) => ({ label: p.name, value: i }))}
                    onChange={(values) => {
                        picked = values.map(Number);
                    }}
                />
            ),
            onOk: () => {
                resolve(parts.filter((_, i) => picked.includes(i)));
            },
            onCancel: () => {
                resolve([]);
            },
        });
    });
}

export async function extractRigNodes(model: CanvasNodeData, studio: boolean, onlyType?: "skeleton" | "animation") {
    const data = model.metadata!;
    const source = data.rigSource || data;
    const loaded = await readMotion(source);
    const { joints, clips } = loaded.rig;
    const info = { joints: joints.map((j) => j.name), parents: joints.map((j) => j.parent) };
    const parts: Part[] = [];
    if (joints.length) parts.push({ type: CanvasNodeType.Skeleton, name: model.title.replace(/\.(?:glb|fbx)$/i, "") + " · 骨骼", info });
    clips.forEach((c, i) => {
        if (c.tracks.length) parts.push({ type: CanvasNodeType.Animation, name: c.name, info: { ...info, clipIndex: i, duration: c.duration } });
    });
    disposeMotion(loaded.root);
    const includeModel = !onlyType && loaded.hasMesh;
    const available = onlyType ? parts.filter(p=>p.type===onlyType) : parts;
    if (onlyType && !available.length) throw Error(onlyType==="skeleton" ? "文件中未识别到骨骼" : "文件中未识别到骨骼动画");
    const selected = available.length > 1 ? await choose(available, model.title) : available;
    const nodes = selected.map(
        (p, i): CanvasNodeData => ({
            id: nanoid(),
            type: p.type,
            title: p.name,
            ...{ width: NODE_DEFAULT_SIZE[p.type].width, height: NODE_DEFAULT_SIZE[p.type].height },
            position: { x: model.position.x - (includeModel ? 320 : 0), y: model.position.y + (i === 0 ? 0 : 210 + (i - 1) * 145) },
            metadata: {
                content: source.content,
                resourceId: source.resourceId,
                storageKey: source.storageKey,
                mimeType: source.mimeType,
                status: "success",
                rigInfo: p.info,
            },
        }),
    );
    if (studio && source.resourceId && selected.length) await fjAction("asset.motionParts", { assetId: source.resourceId, parts: selected });
    const edges: CanvasConnection[] = includeModel
        ? nodes.map((n) => ({
              id: nanoid(),
              fromNodeId: n.id,
              toNodeId: model.id,
              kind: n.type === CanvasNodeType.Skeleton ? "skeleton" : "animation",
          }))
        : [];
    return { nodes, edges, includeModel };
}
