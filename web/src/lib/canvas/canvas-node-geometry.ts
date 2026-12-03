import { MULTIVIEW_VIEWS, type MultiviewView } from "@/services/api/model3d-ops";
import { CanvasNodeType, type CanvasConnection, type CanvasMotionConnectionKind, type CanvasNodeData, type CanvasTargetPort, type ConnectionHandle, type Position } from "@/types/canvas";

const VIEW_HANDLE_INSET = 36;
export const CONNECTION_HANDLE_HIT_RADIUS = 24;
const CONNECTION_NODE_HIT_PADDING = 32;
const MODEL_TARGET_PORTS: readonly CanvasTargetPort[] = [...MULTIVIEW_VIEWS, "skeleton", "animation"];

export function isMultiviewView(value: string | undefined): value is MultiviewView {
    return Boolean(value && (MULTIVIEW_VIEWS as readonly string[]).includes(value));
}

export function isMotionConnectionKind(value: string | undefined): value is CanvasMotionConnectionKind {
    return value === "skeleton" || value === "animation";
}

// Keep in step with Studio's model.editVersion so a board sync and a local confirmation share the same edge.
export function motionEdgeId(fromNodeId: string, toNodeId: string, kind: CanvasMotionConnectionKind) {
    return `motion:${kind}:${encodeURIComponent(fromNodeId)}:${encodeURIComponent(toNodeId)}`;
}

export function getCanvasTargetPorts(node: CanvasNodeData): readonly (CanvasTargetPort | undefined)[] {
    if (node.type === CanvasNodeType.Model3d) return MODEL_TARGET_PORTS;
    if (node.type === CanvasNodeType.Group || isMotionConnectionKind(node.type)) return [];
    return [undefined];
}

export function getConnectionPort(connection: Pick<CanvasConnection, "kind" | "toHandle">) {
    return isMotionConnectionKind(connection.kind) ? connection.kind : connection.toHandle;
}

function getModelPortY(node: CanvasNodeData, port: CanvasTargetPort) {
    const inset = Math.min(node.height / 4, VIEW_HANDLE_INSET);
    const step = (node.height - inset * 2) / (MODEL_TARGET_PORTS.length - 1);
    return node.position.y + inset + MODEL_TARGET_PORTS.indexOf(port) * step;
}

export function nearestTargetPort(node: CanvasNodeData, worldY: number, ports = getCanvasTargetPorts(node)) {
    return ports.reduce<CanvasTargetPort | undefined>((best, port) => {
        const y = getConnectionEndpoint(node, "target", port).y;
        const bestY = getConnectionEndpoint(node, "target", best).y;
        return best === undefined || Math.abs(y - worldY) < Math.abs(bestY - worldY) ? port : best;
    }, undefined);
}

export function nodeBounds(nodes: CanvasNodeData[]) {
    return nodes.reduce(
        (acc, node) => ({
            left: Math.min(acc.left, node.position.x),
            top: Math.min(acc.top, node.position.y),
            right: Math.max(acc.right, node.position.x + node.width),
            bottom: Math.max(acc.bottom, node.position.y + node.height),
        }),
        { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
}

export function findGroupDropTarget(movedIds: Set<string>, nodes: CanvasNodeData[]) {
    if (nodes.some((node) => movedIds.has(node.id) && node.type === CanvasNodeType.Group)) return null;
    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    if (!movingNodes.length) return null;
    return (
        [...nodes].reverse().find((group) => {
            if (group.type !== CanvasNodeType.Group || movedIds.has(group.id)) return false;
            return movingNodes.some((node) => {
                const centerX = node.position.x + node.width / 2;
                const centerY = node.position.y + node.height / 2;
                return centerX >= group.position.x && centerX <= group.position.x + group.width && centerY >= group.position.y && centerY <= group.position.y + group.height;
            });
        }) || null
    );
}

export function snapNodesIntoGroup(movedIds: Set<string>, nodes: CanvasNodeData[], group: CanvasNodeData) {
    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    if (!movingNodes.length) return nodes;
    const pad = 24;
    const bounds = nodeBounds(movingNodes);
    const left = group.position.x + pad;
    const top = group.position.y + pad;
    const right = group.position.x + group.width - pad;
    const bottom = group.position.y + group.height - pad;
    const dx = bounds.right - bounds.left > right - left ? left - bounds.left : bounds.left < left ? left - bounds.left : bounds.right > right ? right - bounds.right : 0;
    const dy = bounds.bottom - bounds.top > bottom - top ? top - bounds.top : bounds.top < top ? top - bounds.top : bounds.bottom > bottom ? bottom - bounds.bottom : 0;
    return nodes.map((node) => {
        if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
        return { ...node, position: { x: node.position.x + dx, y: node.position.y + dy }, metadata: { ...node.metadata, groupId: group.id } };
    });
}

export const GROUP_WRAP_PADDING = 24;
export const GROUP_WRAP_TOP_PADDING = 52;

function selectedGroupIds(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    return new Set(nodes.filter((node) => selectedIds.has(node.id) && node.type === CanvasNodeType.Group).map((node) => node.id));
}

export function collectGroupMemberNodes(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    const groups = selectedGroupIds(selectedIds, nodes);
    return nodes.filter((node) => node.type !== CanvasNodeType.Group && (selectedIds.has(node.id) || (node.metadata?.groupId != null && groups.has(node.metadata.groupId))));
}

export function getGroupWrapRect(members: CanvasNodeData[]) {
    const bounds = nodeBounds(members);
    return {
        x: bounds.left - GROUP_WRAP_PADDING,
        y: bounds.top - GROUP_WRAP_TOP_PADDING,
        width: bounds.right - bounds.left + GROUP_WRAP_PADDING * 2,
        height: bounds.bottom - bounds.top + GROUP_WRAP_TOP_PADDING + GROUP_WRAP_PADDING,
    };
}

export function canGroupSelectedNodes(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    const members = collectGroupMemberNodes(selectedIds, nodes);
    if (members.length < 2) return false;
    const groupId = members[0].metadata?.groupId;
    return !groupId || members.some((node) => node.metadata?.groupId !== groupId);
}

export function canUngroupSelectedNodes(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    return nodes.some((node) => selectedIds.has(node.id) && (node.type === CanvasNodeType.Group || Boolean(node.metadata?.groupId)));
}

function emptyGroupIds(nodes: CanvasNodeData[], keepId?: string) {
    const used = new Set(nodes.flatMap((node) => (node.type !== CanvasNodeType.Group && node.metadata?.groupId ? [node.metadata.groupId] : [])));
    return new Set(nodes.filter((node) => node.type === CanvasNodeType.Group && node.id !== keepId && !used.has(node.id)).map((node) => node.id));
}

function withoutRemoved(nodes: CanvasNodeData[], connections: CanvasConnection[], removedIds: Set<string>) {
    return {
        nodes: nodes.filter((node) => !removedIds.has(node.id)),
        connections: connections.filter((connection) => !removedIds.has(connection.fromNodeId) && !removedIds.has(connection.toNodeId)),
    };
}

export function applyGroupSelection(selectedIds: Set<string>, nodes: CanvasNodeData[], connections: CanvasConnection[], group: CanvasNodeData) {
    const members = collectGroupMemberNodes(selectedIds, nodes);
    if (members.length < 2) return null;
    const memberIds = new Set(members.map((node) => node.id));
    const flattenedGroupIds = selectedGroupIds(selectedIds, nodes);
    const updated = nodes.filter((node) => !flattenedGroupIds.has(node.id)).map((node) => (memberIds.has(node.id) ? { ...node, metadata: { ...node.metadata, groupId: group.id } } : node));
    const insertAt = updated.findIndex((node) => memberIds.has(node.id));
    const withGroup = insertAt < 0 ? [...updated, group] : [...updated.slice(0, insertAt), group, ...updated.slice(insertAt)];
    const next = withoutRemoved(withGroup, connections, new Set([...flattenedGroupIds, ...emptyGroupIds(withGroup, group.id)]));
    return { ...next, selectedIds: [group.id] };
}

export function applyUngroupSelection(selectedIds: Set<string>, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const flattenedGroupIds = selectedGroupIds(selectedIds, nodes);
    if (!flattenedGroupIds.size && !nodes.some((node) => selectedIds.has(node.id) && node.metadata?.groupId)) return null;
    const releasedIds = new Set<string>();
    const updated = nodes
        .filter((node) => !flattenedGroupIds.has(node.id))
        .map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            if (!flattenedGroupIds.has(groupId) && !selectedIds.has(node.id)) return node;
            releasedIds.add(node.id);
            return { ...node, metadata: { ...node.metadata, groupId: undefined } };
        });
    const next = withoutRemoved(updated, connections, new Set([...flattenedGroupIds, ...emptyGroupIds(updated)]));
    return { ...next, selectedIds: next.nodes.filter((node) => selectedIds.has(node.id) || releasedIds.has(node.id)).map((node) => node.id) };
}

export function findContainingGroupId(node: CanvasNodeData, nodes: CanvasNodeData[]) {
    const centerX = node.position.x + node.width / 2;
    const centerY = node.position.y + node.height / 2;
    return (
        [...nodes]
            .reverse()
            .find((group) => group.type === CanvasNodeType.Group && group.id !== node.id && centerX >= group.position.x && centerX <= group.position.x + group.width && centerY >= group.position.y && centerY <= group.position.y + group.height)?.id ||
        undefined
    );
}

export function getConnectionEndpoint(node: CanvasNodeData, side: "source" | "target", port?: CanvasTargetPort) {
    return {
        x: side === "source" ? node.position.x + node.width : node.position.x,
        y: port && node.type === CanvasNodeType.Model3d && side === "target" ? getModelPortY(node, port) : node.position.y + node.height / 2,
    };
}

export function normalizeConnection(first: CanvasNodeData | undefined, second: CanvasNodeData | undefined, firstHandleType: "source" | "target", port?: CanvasTargetPort): Omit<CanvasConnection, "id"> | null {
    if (!first || !second || first.id === second.id) return null;
    const output = firstHandleType === "source" ? first : second;
    const input = firstHandleType === "source" ? second : first;
    if (isMotionConnectionKind(output.type)) {
        if (input.type !== CanvasNodeType.Model3d || (port && port !== output.type)) return null;
        return { fromNodeId: output.id, toNodeId: input.id, kind: output.type };
    }
    if (isMotionConnectionKind(input.type) || isMotionConnectionKind(port)) return null;
    if (port && output.type !== CanvasNodeType.Image && output.type !== CanvasNodeType.Group) return null;
    // A group is a source, never a generation target. Dragging out of a 3D socket onto a group still means the group feeds the 3D node.
    if (second.type === CanvasNodeType.Group) {
        if (firstHandleType === "target" && first.type === CanvasNodeType.Model3d) return { fromNodeId: second.id, toNodeId: first.id };
        return null;
    }
    if (first.type === CanvasNodeType.Config && second.type === CanvasNodeType.Config) return null;
    if (second.type === CanvasNodeType.Config) return { fromNodeId: first.id, toNodeId: second.id };
    if (first.type === CanvasNodeType.Config && firstHandleType === "target") return { fromNodeId: second.id, toNodeId: first.id };
    // Drawn out of a config node: it feeds the target's generation parameters rather than acting as a fan-in hub.
    if (first.type === CanvasNodeType.Config) return { fromNodeId: first.id, toNodeId: second.id, kind: "parameter" as const };
    // Dragging out of a 3D view socket toward an image still means the image feeds that socket.
    if (firstHandleType === "target" && first.type === CanvasNodeType.Model3d && second.type !== CanvasNodeType.Model3d) {
        return { fromNodeId: second.id, toNodeId: first.id, ...(port ? { toHandle: port } : {}) };
    }
    const toHandle = second.type === CanvasNodeType.Model3d && first.type !== CanvasNodeType.Group ? port : undefined;
    return { fromNodeId: first.id, toNodeId: second.id, ...(toHandle ? { toHandle } : {}) };
}

export type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
    connection: Omit<CanvasConnection, "id"> | null;
};

export function findConnectionDropTarget(
    world: Position,
    scale: number,
    current: ConnectionHandle,
    nodes: CanvasNodeData[],
    hasSourceHandle: (node: CanvasNodeData) => boolean,
): ConnectionDropTarget {
    const first = nodes.find((node) => node.id === current.nodeId);
    const side = current.handleType === "source" ? "target" : "source";
    const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
    const padding = CONNECTION_NODE_HIT_PADDING / scale;
    let result: ConnectionDropTarget = { nodeId: null, isNearNode: false, connection: null };
    let bestPriority = Number.POSITIVE_INFINITY;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (let index = nodes.length - 1; index >= 0; index--) {
        const node = nodes[index];
        const { x, y } = node.position;
        const inside = world.x >= x && world.x <= x + node.width && world.y >= y && world.y <= y + node.height;
        const near = world.x >= x - padding && world.x <= x + node.width + padding && world.y >= y - padding && world.y <= y + node.height + padding;
        if (!near) continue;
        result.isNearNode = true;
        const ports = side === "target" ? getCanvasTargetPorts(node) : hasSourceHandle(node) ? [undefined] : [];
        let hitsPort = false;
        for (const port of ports) {
            const anchor = getConnectionEndpoint(node, side, port);
            const distance = (world.x - anchor.x) ** 2 + (world.y - anchor.y) ** 2;
            if (distance > handleRadius ** 2) continue;
            hitsPort = true;
            if (bestPriority === 0 && distance >= bestDistance) continue;
            const connection = normalizeConnection(first, node, current.handleType, current.port ?? port);
            // An explicit socket hit takes precedence even when it rejects the source.
            // Otherwise an overlapping socket can accept a drop aimed at its neighbour.
            result = { nodeId: connection ? node.id : null, isNearNode: true, connection };
            bestPriority = 0;
            bestDistance = distance;
        }

        const priority = inside ? 1 : 2;
        if (hitsPort || priority >= bestPriority || (side === "source" && !hasSourceHandle(node))) continue;
        const port = side === "target" && node.type === CanvasNodeType.Model3d && first?.type === CanvasNodeType.Image
            ? nearestTargetPort(node, world.y, MULTIVIEW_VIEWS)
            : current.port;
        const connection = normalizeConnection(first, node, current.handleType, port);
        if (connection) {
            result = { nodeId: node.id, isNearNode: true, connection };
            bestPriority = priority;
        }
    }
    return result;
}
