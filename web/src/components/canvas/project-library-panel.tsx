import { Bone, Clapperboard, Box, Download, File, FileText, Image, Layers, Music2, Plus, Video } from "lucide-react";
import type { LibraryItem, LibraryKind } from "@/services/api/project-library";

const kinds: Record<LibraryKind, { label: string; icon: typeof Box }> = {
    skeleton: {label:"骨骼",icon:Bone}, animation:{label:"动画",icon:Clapperboard},
    image: { label: "图片", icon: Image }, video: { label: "视频", icon: Video }, audio: { label: "音频", icon: Music2 },
    text: { label: "文本", icon: FileText }, model3d: { label: "3D 模型", icon: Box }, voxel: { label: "体素模型", icon: Box },
    file: { label: "文件", icon: File }, director: { label: "导演台场景", icon: Layers },
};

function canInsert(item: LibraryItem) {
    if (item.kind === "file") return false;
    if (item.kind !== "model3d") return true;
    return /\.(glb|gltf|fbx)$/i.test(item.name) || /(?:gltf|fbx)/i.test(item.mime ?? "");
}

export function ProjectLibraryPanel({ items, onInsert }: { items: LibraryItem[]; onInsert?: (item: LibraryItem) => void }) {
    return (
        <ul className="space-y-1">
            {items.map((item) => {
                const { icon: Icon, label } = kinds[item.kind];
                return (
                    <li key={item.id} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 hover:bg-black/5 dark:hover:bg-white/10">
                        {item.kind === "image" && item.url ? <img alt="" src={item.url} loading="lazy" className="size-8 shrink-0 rounded object-cover" /> : <Icon className="size-4 shrink-0" />}
                        <div className="min-w-0 flex-1"><div title={item.name} className="truncate text-xs">{item.name}</div><div className="text-[11px] opacity-60">{label}</div></div>
                        {onInsert && canInsert(item) && <button type="button" onClick={() => onInsert(item)} title="放到画布" aria-label={`放到画布：${item.name}`} className="shrink-0 rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"><Plus className="size-4" /></button>}
                        {item.url && item.kind !== "skeleton" && item.kind !== "animation" && <a href={item.url} download={item.kind === "voxel" ? `${item.name}.glb` : item.name} title="下载" aria-label={`下载：${item.name}`} className="shrink-0 rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"><Download className="size-4" /></a>}
                    </li>
                );
            })}
        </ul>
    );
}
