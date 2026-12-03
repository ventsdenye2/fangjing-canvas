import { memo, type MouseEvent as ReactMouseEvent } from "react";

import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { getConnectionEndpoint, getConnectionPort } from "@/lib/canvas/canvas-node-geometry";
import { type CanvasConnection, type CanvasNodeData, type ConnectionHandle, type Position } from "@/types/canvas";

export const ConnectionPath = memo(function ConnectionPath({
    connection,
    from,
    to,
    active,
    label,
    onSelect,
    onContextMenu,
    onLabelClick,
}: {
    connection: CanvasConnection;
    from: CanvasNodeData;
    to: CanvasNodeData;
    active: boolean;
    /** Multiview angle this connection feeds, shown as a chip at the midpoint. */
    label?: string;
    onSelect: (connectionId: string) => void;
    onContextMenu?: (event: ReactMouseEvent<SVGPathElement>, connectionId: string) => void;
    onLabelClick?: (event: ReactMouseEvent<SVGGElement>, connectionId: string) => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const start = getConnectionEndpoint(from, "source");
    const end = getConnectionEndpoint(to, "target", getConnectionPort(connection));
    const startX = start.x;
    const startY = start.y;
    const endX = end.x;
    const endY = end.y;
    const dx = Math.abs(endX - startX);
    const curvature = Math.max(dx * 0.5, 50);
    const pathD = `M ${startX} ${startY} C ${startX + curvature} ${startY}, ${endX - curvature} ${endY}, ${endX} ${endY}`;
    // The two control points are mirrored horizontally, so the curve's midpoint reduces to the midpoint of its ends.
    const labelX = (startX + endX) / 2;
    const labelY = (startY + endY) / 2;
    const labelWidth = Math.max(44, label ? label.length * 13 + 16 : 0);

    return (
        <g>
            <path
                data-connection-id={connection.id}
                d={pathD}
                stroke="transparent"
                strokeWidth="16"
                vectorEffect="non-scaling-stroke"
                fill="none"
                style={{ cursor: "pointer", pointerEvents: "stroke" }}
                onClick={(event) => {
                    event.stopPropagation();
                    onSelect(connection.id);
                }}
                onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onContextMenu?.(event, connection.id);
                }}
            />
            <path
                d={pathD}
                stroke={active ? theme.node.activeStroke : theme.node.muted}
                strokeWidth={active ? 3 : 2}
                strokeOpacity={active ? 1 : 0.82}
                strokeDasharray={connection.plannedBinding ? "6 4" : undefined}
                fill="none"
                style={{ filter: active ? `drop-shadow(0 0 8px ${theme.node.activeStroke}66)` : undefined, pointerEvents: "none" }}
            />
            {label ? (
                <g
                    style={{ cursor: onLabelClick ? "pointer" : "default", pointerEvents: "auto" }}
                    onClick={(event) => {
                        event.stopPropagation();
                        onLabelClick?.(event, connection.id);
                    }}
                >
                    <rect x={labelX - labelWidth / 2} y={labelY - 11} width={labelWidth} height={22} rx={11} fill={theme.toolbar.panel} stroke={active ? theme.node.activeStroke : theme.node.muted} strokeWidth={1} />
                    <text x={labelX} y={labelY + 4} textAnchor="middle" fontSize={12} fill={theme.node.text} style={{ userSelect: "none" }}>
                        {label}
                    </text>
                </g>
            ) : null}
        </g>
    );
});

export function ActiveConnectionPath({
    node,
    handle,
    mouseWorld,
    snap,
}: {
    node?: CanvasNodeData;
    handle: ConnectionHandle;
    mouseWorld: Position;
    snap?: { connection: Omit<CanvasConnection, "id">; from: CanvasNodeData; to: CanvasNodeData };
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    if (!node) return null;

    const point = getConnectionEndpoint(node, handle.handleType, handle.port);
    const start = snap ? getConnectionEndpoint(snap.from, "source") : handle.handleType === "source" ? point : mouseWorld;
    const end = snap ? getConnectionEndpoint(snap.to, "target", getConnectionPort(snap.connection)) : handle.handleType === "source" ? mouseWorld : point;
    const curvature = Math.max(Math.abs(end.x - start.x) * 0.5, 50);
    const pathD = `M ${start.x} ${start.y} C ${start.x + curvature} ${start.y}, ${end.x - curvature} ${end.y}, ${end.x} ${end.y}`;

    return <path d={pathD} stroke={theme.node.activeStroke} strokeWidth="2" fill="none" strokeDasharray="5,5" vectorEffect="non-scaling-stroke" />;
}
