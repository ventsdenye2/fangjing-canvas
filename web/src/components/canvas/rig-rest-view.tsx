import { useEffect, useMemo, useState } from "react";
import { Matrix4, Quaternion, Vector3 } from "three";
import type { CanvasNodeData } from "@/types/canvas";
import { readMotion, disposeMotion, type Rig } from "@/lib/canvas/rig-motion";

export function RigRestView({ node }: { node: CanvasNodeData }) {
    const [rig, setRig] = useState<Rig>();
    const [error, setError] = useState("");
    const [angle, setAngle] = useState(0);
    const [selected, setSelected] = useState(0);
    useEffect(() => {
        let active = true;
        void readMotion(node.metadata || {})
            .then((v) => {
                if (active) setRig(v.rig);
                disposeMotion(v.root);
            })
            .catch((e) => {
                if (active) setError(e.message);
            });
        return () => {
            active = false;
        };
    }, [node.id, node.metadata?.content, node.metadata?.storageKey]);
    const points = useMemo(() => {
        const worlds: Matrix4[] = [];
        for (const j of rig?.joints || []) {
            const local = new Matrix4().compose(
                new Vector3().fromArray(j.position),
                new Quaternion().fromArray(j.rotation),
                new Vector3().fromArray(j.scale),
            );
            worlds.push(j.parent < 0 ? local : worlds[j.parent].clone().multiply(local));
        }
        const positions = worlds.map((m) =>
            new Vector3().setFromMatrixPosition(m).applyAxisAngle(new Vector3(0, 1, 0), (angle * Math.PI) / 180),
        );
        if (!positions.length) return [];
        const min = new Vector3(Infinity, Infinity, Infinity),
            max = new Vector3(-Infinity, -Infinity, -Infinity);
        for (const p of positions) {
            min.min(p);
            max.max(p);
        }
        const scale = Math.min(360 / (max.x - min.x || 1), 360 / (max.y - min.y || 1));
        return positions.map((p) => ({ x: 200 + (p.x - (min.x + max.x) / 2) * scale, y: 200 - (p.y - (min.y + max.y) / 2) * scale }));
    }, [rig, angle]);
    if (!rig) return <div className="p-4">{error || "正在读取骨骼…"}</div>;
    return (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(12rem,1fr)] gap-4 p-4">
            <div>
                <svg viewBox="0 0 400 400" aria-label="骨骼静止姿态" className="w-full">
                    {rig.joints.map((j, i) => (
                        <g key={i}>
                            {j.parent >= 0 && (
                                <line
                                    x1={points[j.parent].x}
                                    y1={points[j.parent].y}
                                    x2={points[i].x}
                                    y2={points[i].y}
                                    stroke="currentColor"
                                    strokeWidth="2"
                                />
                            )}
                            <circle
                                cx={points[i].x}
                                cy={points[i].y}
                                r={i === selected ? 5 : 2.5}
                                fill="currentColor"
                                opacity={i === selected ? 1 : 0.65}
                                onClick={() => setSelected(i)}
                            >
                                <title>{j.name}</title>
                            </circle>
                        </g>
                    ))}
                </svg>
                <label>
                    旋转视角 <input type="range" min="-180" max="180" value={angle} onChange={(e) => setAngle(Number(e.target.value))} />
                </label>
            </div>
            <div className="max-h-[52vh] overflow-y-auto">
                {rig.joints.map((j, i) => (
                    <button
                        key={i}
                        className="block px-2 py-1 text-left text-xs"
                        style={{ fontWeight: selected === i ? 700 : 400 }}
                        onClick={() => setSelected(i)}
                    >
                        {j.parent >= 0 ? rig.joints[j.parent].name + " → " : ""}
                        {j.name}
                    </button>
                ))}
            </div>
        </div>
    );
}
