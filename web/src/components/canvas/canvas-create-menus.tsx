import { useEffect, useLayoutEffect, useRef } from "react";
import { Bone, Box, Clapperboard, ImageDown, ImageIcon, List, Music2, PaintBucket, Settings2, Video, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { listNodeDefinitions, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasNodeData, type ConnectionHandle, type Position } from "@/types/canvas";
import { model3dOpBlockedReason, model3dOpLabel, type Model3dOpId } from "./canvas-model3d-ops";
import { MODEL3D_MENU_OPS, MODEL3D_OP_ICONS } from "./canvas-model3d-ops-popover";

export type PendingConnectionCreate = {
    connection: ConnectionHandle;
    position: Position;
};

export function ConnectionCreateMenu({
    pending,
    sourceNode,
    motionTargets,
    onChooseMotionTarget,
    onCreate,
    onModel3dOp,
    onVoxelize,
    onExtractTexture,
    onApplyTextures,
    onClose,
}: {
    pending: PendingConnectionCreate;
    sourceNode?: CanvasNodeData;
    motionTargets?: CanvasNodeData[];
    onChooseMotionTarget?: (node: CanvasNodeData) => void;
    onCreate: (type: CanvasNodeType) => void;
    onModel3dOp?: (op: Model3dOpId) => void;
    onVoxelize?: () => void;
    onExtractTexture?: () => void;
    onApplyTextures?: () => void;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const showModel3dOps = pending.connection.handleType === "source" && sourceNode?.type === CanvasNodeType.Model3d && Boolean(sourceNode.metadata?.content) && Boolean(onModel3dOp);
    return (
        <div
            className="absolute z-[120] max-h-[70vh] w-[300px] overflow-y-auto rounded-[18px] border p-3 shadow-2xl backdrop-blur thin-scrollbar"
            data-connection-create-menu
            style={{ left: pending.position.x, top: pending.position.y, background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-sm font-medium" style={{ color: theme.node.muted }}>
                    {motionTargets ? "连接节点" : t("canvas.createMenu.fromNode")}
                </span>
                <button type="button" className="grid size-7 place-items-center rounded-lg text-base opacity-55 transition hover:bg-white/10 hover:opacity-100" onClick={onClose} aria-label={t("canvas.createMenu.close")}>
                    ×
                </button>
            </div>
            {motionTargets ? (
                <div className="grid gap-1">
                    {pending.connection.port === "skeleton" ? <ConnectionCreateOption theme={theme} icon={<Bone />} title="新建骨骼节点" onClick={() => onCreate(CanvasNodeType.Skeleton)} />
                        : pending.connection.port === "animation" ? <ConnectionCreateOption theme={theme} icon={<Clapperboard />} title="新建动画节点" onClick={() => onCreate(CanvasNodeType.Animation)} />
                        : <ConnectionCreateOption theme={theme} icon={<Box />} title="新建模型节点" onClick={() => onCreate(CanvasNodeType.Model3d)} />}
                    {motionTargets.map((node) => <ConnectionCreateOption key={node.id} theme={theme} icon={<Box className="size-5" />} title={node.title} onClick={() => onChooseMotionTarget?.(node)} />)}
                </div>
            ) : <div className="grid gap-1">
                {showModel3dOps && sourceNode ? (
                    <>
                        {MODEL3D_MENU_OPS.map((op) => {
                            const blocked = model3dOpBlockedReason(op, sourceNode);
                            return <ConnectionCreateOption key={op} theme={theme} icon={<span className="[&>svg]:size-5">{MODEL3D_OP_ICONS[op]}</span>} title={model3dOpLabel(op)} disabled={Boolean(blocked)} hint={blocked || undefined} onClick={() => onModel3dOp?.(op)} />;
                        })}
                        {onVoxelize && <ConnectionCreateOption theme={theme} icon={<Box className="size-5" />} title="转为体素" onClick={onVoxelize} />}
                        {onExtractTexture ? <ConnectionCreateOption theme={theme} icon={<ImageDown className="size-5" />} title={t("canvas.model3dTextures.extract")} onClick={onExtractTexture} /> : null}
                        {onApplyTextures ? <ConnectionCreateOption theme={theme} icon={<PaintBucket className="size-5" />} title={t("canvas.model3dTextures.apply")} onClick={onApplyTextures} /> : null}
                        <div className="my-1 border-t" style={{ borderColor: theme.node.stroke }} />
                    </>
                ) : null}
                <ConnectionCreateOption theme={theme} icon={<List className="size-5" />} title={t("canvas.createMenu.text")} description={t("canvas.createMenu.textDescription")} onClick={() => onCreate(CanvasNodeType.Text)} />
                <ConnectionCreateOption theme={theme} icon={<ImageIcon className="size-5" />} title={t("canvas.createMenu.image")} onClick={() => onCreate(CanvasNodeType.Image)} />
                <ConnectionCreateOption theme={theme} icon={<Video className="size-5" />} title={t("canvas.createMenu.video")} onClick={() => onCreate(CanvasNodeType.Video)} />
                <ConnectionCreateOption theme={theme} icon={<Music2 className="size-5" />} title={t("canvas.createMenu.audio")} onClick={() => onCreate(CanvasNodeType.Audio)} />
                <ConnectionCreateOption theme={theme} icon={<Box className="size-5" />} title={t("canvas.createMenu.model3d")} onClick={() => onCreate(CanvasNodeType.Model3d)} />
                <ConnectionCreateOption theme={theme} icon={<Settings2 className="size-5" />} title={t("canvas.createMenu.config")} description={t("canvas.createMenu.configDescription")} onClick={() => onCreate(CanvasNodeType.Config)} />
                {pending.connection.handleType === "source" && (sourceNode?.type === CanvasNodeType.Model3d || sourceNode?.type === CanvasNodeType.Image) ? <ConnectionCreateOption theme={theme} icon={<Clapperboard className="size-5" />} title={t("canvas.nodeTypes.directorDesk")} description={t("canvas.directorDesk.connectDescription")} onClick={() => onCreate(CanvasNodeType.DirectorDesk)} /> : null}
            </div>}
        </div>
    );
}

export function ConnectionCreateOption({ theme, icon, title, description, disabled, hint, onClick }: { theme: (typeof canvasThemes)[keyof typeof canvasThemes]; icon: React.ReactNode; title: string; description?: string; disabled?: boolean; hint?: string; onClick?: () => void }) {
    return (
        <button
            type="button"
            disabled={disabled}
            title={hint}
            className="flex h-16 w-full cursor-pointer items-center gap-3 rounded-2xl px-3 text-left transition disabled:cursor-not-allowed disabled:opacity-40"
            style={{ color: theme.node.text }}
            onClick={onClick}
            onMouseEnter={(event) => {
                if (disabled) return;
                event.currentTarget.style.background = theme.node.fill;
            }}
            onMouseLeave={(event) => (event.currentTarget.style.background = "transparent")}
        >
            <span className="grid size-11 shrink-0 place-items-center rounded-xl" style={{ background: theme.node.fill, color: theme.node.muted }}>
                {icon}
            </span>
            <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-base font-semibold leading-5">{title}</span>
                {description ? (
                    <span className="mt-1 block truncate text-sm" style={{ color: theme.node.muted }}>
                        {description}
                    </span>
                ) : null}
            </span>
        </button>
    );
}

export function NodeCreateMenu({ position, onCreate, onClose }: { position: Position; onCreate: (type: string) => void; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    useNodeRegistryVersion();
    const menuRef = useRef<HTMLDivElement>(null);
    const definitions = listNodeDefinitions().filter((def) => def.showInCreateMenu !== false);
    useLayoutEffect(() => {
        const menu = menuRef.current;
        const canvas = menu?.offsetParent;
        if (!menu || !(canvas instanceof HTMLElement)) return;
        const place = () => {
            const inset = 8;
            menu.style.left = Math.max(inset, Math.min(position.x, canvas.clientWidth - menu.offsetWidth - inset)) + "px";
            menu.style.top = Math.max(inset, Math.min(position.y, canvas.clientHeight - menu.offsetHeight - inset)) + "px";
        };
        place();
        const observer = new ResizeObserver(place);
        observer.observe(canvas);
        observer.observe(menu);
        return () => observer.disconnect();
    }, [position.x, position.y]);

    // Close automatically when clicking outside the menu.
    useEffect(() => {
        const handlePointerDown = (event: PointerEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
        };
        document.addEventListener("pointerdown", handlePointerDown, true);
        return () => document.removeEventListener("pointerdown", handlePointerDown, true);
    }, [onClose]);
    return (
        <div
            ref={menuRef}
            role="dialog"
            aria-label={t("canvas.createMenu.select")}
            className="absolute left-0 top-0 z-[120] flex max-h-[calc(100%-1rem)] w-56 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-xl border p-1 shadow-2xl"
            data-canvas-no-zoom
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onPointerDown={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.preventDefault()}
            onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape") onClose();
            }}
        >
            <div className="flex shrink-0 items-center justify-between px-2 py-1">
                <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                    {t("canvas.createMenu.select")}
                </span>
                <button type="button" className="grid size-7 place-items-center rounded-lg opacity-55 transition hover:opacity-100" onClick={onClose} aria-label={t("canvas.createMenu.close")}>
                    <X className="size-4" />
                </button>
            </div>
            <div className="min-h-0 overflow-y-auto overscroll-contain thin-scrollbar">
                {definitions.map((def, index) => (
                    <button
                        key={def.type}
                        type="button"
                        autoFocus={index === 0}
                        title={def.description}
                        onClick={() => onCreate(def.type)}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-black/5 focus-visible:bg-black/5 dark:hover:bg-white/10 dark:focus-visible:bg-white/10"
                    >
                        <span className="grid size-5 shrink-0 place-items-center [&>svg]:size-4" style={{ color: theme.node.muted }}>{def.icon}</span>
                        <span className="truncate">{def.title}</span>
                    </button>
                ))}
            </div>
        </div>
    );
}
