import { randomUUID } from 'node:crypto';
import { removeSceneEntry, runSceneOperation, updateSceneEntry } from '../scene-operations.mjs';

export const actionTypes = [
    'project.rename', 'asset.import', 'asset.rename', 'asset.motionParts', 'voxel.submit', 'tripo.submit', 'creative.submit', 'job.cancel', 'job.retry',
    'model.paint', 'model.editVersion', 'model.region', 'model.scope', 'model.export', 'scene.create', 'scene.place', 'scene.update', 'scene.remove', 'scene.export',
    'scene.group', 'scene.ungroup', 'scene.duplicate', 'scene.visibility', 'scene.lock',
    'selection.set', 'history.undo', 'history.redo', 'version.save', 'version.restore', 'document.save',
    'board.create', 'board.update', 'board.patch', 'board.node.upsert', 'board.node.remove', 'board.edge.upsert', 'board.edge.remove',
    'director.save', 'director.command', 'director.voxel.attach', 'director.export',
    'native.blender.import', 'native.bambu.open',
];

export function fail(message, status = 400) {
    throw Object.assign(new Error(message), { status });
}

export function required(value, field) {
    if (typeof value !== 'string' || !value.trim()) fail(`Expected ${field}`);
    return value.trim();
}

export function lookup(collection, id, label) {
    const item = collection.find((entry) => entry.id === id);
    if (!item) fail(`${label} not found`, 404);
    return item;
}

export function vector(value, field) {
    if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) fail(`Expected ${field} as three numbers`);
    return value;
}

function newScene(name) {
    return { id: randomUUID(), name, instances: [] };
}

function boardDocument(id, name) {
    return { id, name, nodes: [], edges: [], viewport: { x: 0, y: 0, k: 1 } };
}

function updateBoard(board, action) {
    const patch = { ...action.canvas, ...action };
    const name = patch.name ?? patch.title;
    if (name !== undefined) board.name = required(name, 'name');
    for (const [key, value] of Object.entries({ nodes: patch.nodes, edges: patch.edges ?? patch.connections })) {
        if (value === undefined) continue;
        if (!Array.isArray(value)) fail(`Expected ${key} array`);
        board[key] = value;
    }
    if (patch.viewport !== undefined) board.viewport = patch.viewport;
    if (action.canvas) board.canvas = { ...board.canvas, ...action.canvas };
    syncBoard(board);
    return board;
}

function syncBoard(board) {
    board.canvas = { ...board.canvas, id: board.id, title: board.name, nodes: board.nodes, connections: board.edges, viewport: board.viewport, updatedAt: new Date().toISOString() };
}

function edgeReferences(edge, ids) {
    return [edge.source, edge.target, edge.sourceId, edge.targetId, edge.fromNodeId, edge.toNodeId].some((id) => ids.has(id));
}

function patchBoard(project, action) {
    const board = lookup(project.boards, action.boardId, 'Board');
    let removedNodes = new Set();
    for (const key of ['nodes', 'edges']) {
        const patch = action[key];
        if (patch === undefined) continue;
        const { upsert = [], remove = [] } = patch ?? {};
        if (!Array.isArray(upsert) || !Array.isArray(remove)) fail(`Expected ${key} upsert and remove arrays`);
        const removed = new Set(remove.map((id) => required(id, 'element ID')));
        const elements = new Map(board[key].map((item) => [item.id, item]));
        for (const id of removed) elements.delete(id);
        for (const item of upsert) {
            elements.set(required(item?.id, 'element ID'), item);
            removed.delete(item.id);
        }
        board[key] = [...elements.values()];
        if (key === 'nodes') removedNodes = removed;
    }
    if (removedNodes.size) board.edges = board.edges.filter((edge) => !edgeReferences(edge, removedNodes));
    return updateBoard(board, { name: action.name, viewport: action.viewport });
}

function editBoard(project, action) {
    const board = lookup(project.boards, action.boardId, 'Board');
    const [, element, operation] = action.type.split('.');
    const collection = element === 'node' ? board.nodes : board.edges;
    const input = action[element];
    const id = required(input?.id ?? action[`${element}Id`], `${element} ID`);
    const index = collection.findIndex((item) => item.id === id);
    if (operation === 'upsert') {
        if (!input || typeof input !== 'object' || Array.isArray(input)) fail(`Expected ${element} object`);
        if (index < 0) collection.push({ ...input, id });
        else collection[index] = { ...collection[index], ...input, id };
    } else {
        if (index < 0) fail(`${element} not found`, 404);
        collection.splice(index, 1);
        if (element === 'node') {
            const removed = new Set([id]);
            board.edges = board.edges.filter((edge) => !edgeReferences(edge, removed));
        }
    }
    syncBoard(board);
    return board;
}

function voxelColor(color) {
    if (color === null) return null;
    if (typeof color === 'string' && /^#[\da-f]{6}$/i.test(color)) return color.toLowerCase();
    if (!Array.isArray(color) || color.length < 3 || !color.slice(0, 3).every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) fail('Expected RGB color');
    return `#${color.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function editingModel(project, action) {
    if (!action.instanceId) return lookup(project.models, action.modelId, 'Model');
    const instance = updateSceneEntry(project, { sceneId: action.sceneId, instanceId: action.instanceId });
    const source = lookup(project.models, instance.modelId, 'Model');
    if (action.modelId && source.id !== action.modelId) fail('Instance model has changed', 409);
    if (source.instanceId === instance.id) return source;
    const model = { ...source, scope: structuredClone(source.scope), id: randomUUID(), name: instance.name, instanceId: instance.id };
    model.project = { ...source.project, id: model.id, name: model.name };
    project.models.push(model);
    instance.prefabModelId ??= source.id;
    instance.modelId = model.id;
    if (project.selection?.instanceId === instance.id) project.selection.modelId = model.id;
    return model;
}

function currentModel(project, action) {
    if (!action.instanceId) return lookup(project.models, action.modelId, 'Model');
    const scene = lookup(project.scenes, action.sceneId, 'Scene');
    const instance = lookup(scene.instances, action.instanceId, 'Instance');
    return lookup(project.models, instance.modelId, 'Model');
}

function editableAsset(model, action) {
    const node = action.nodeId ? lookup(model.project.nodes, action.nodeId, 'Node') : model.project.nodes.find((item) => item.assetId);
    if (!node || node.locked) fail('No editable voxel node');
    if (model.scope?.nodeIds?.length && !model.scope.nodeIds.includes(node.id)) fail('Voxel node is outside editing scope');
    const asset = lookup(model.project.assets, node.assetId, 'Voxel asset');
    return { node, asset };
}

function copyAssetForEdit(model, source) {
    const asset = { ...source, cells: { ...source.cells }, ...(source.owners && {owners:{...source.owners}}) };
    model.project = { ...model.project, assets: model.project.assets.map((item) => item.id === asset.id ? asset : item) };
    return asset;
}

function includes(bounds, point) {
    return !bounds || point.every((v, i) => v >= bounds.min[i] && v <= bounds.max[i]);
}

function validBounds(bounds) {
    vector(bounds?.min, 'bounds.min');
    vector(bounds?.max, 'bounds.max');
    if (bounds.min.some((v, i) => v > bounds.max[i])) fail('Invalid bounds');
    return bounds;
}

function editResult(model, count) {
    const previous = Date.parse(model.project.updatedAt);
    model.project.updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
    return { modelId: model.id, count };
}

function applyPaint(asset, edits, bounds) {
    const min = [0, 0, 0];
    const max = asset.dimensions.map((size) => size - 1);
    for (const edit of edits) {
        const point = [edit.x, edit.y, edit.z];
        if (!point.every(Number.isSafeInteger)) fail('Expected integer voxel coordinates');
        if (!includes(bounds, point)) fail('Voxel is outside editing scope');
        const color = voxelColor(edit.color);
        const key = point.join(',');
        if (color === null) {
            delete asset.cells[key];
            if (asset.owners) delete asset.owners[key];
        }
        else {
            if (asset.owners && asset.owners[key] === undefined) {
                let owner = edit.joint;
                if (owner !== undefined && (!Number.isInteger(owner) || owner < 0 || owner >= asset.rig.joints.length)) fail('Invalid voxel joint');
                for (let axis=0; axis<3 && owner===undefined; axis++) for (const step of [-1,1]) {
                    const neighbor=point.slice();
                    neighbor[axis]+=step;
                    owner=asset.owners[neighbor.join(',')];
                    if (owner!==undefined) break;
                }
                asset.owners[key] = owner ?? asset.rig.joints.findIndex(j=>j.parent<0);
            }
            asset.cells[key] = color;
            point.forEach((v, i) => { min[i] = Math.min(min[i], v); max[i] = Math.max(max[i], v); });
        }
    }
    if (min.some(Boolean)) {
        const shift = table => Object.fromEntries(Object.entries(table).map(([key,value]) => [key.split(',').map((v,i)=>Number(v)-min[i]).join(','),value]));
        asset.cells = shift(asset.cells);
        if (asset.owners) asset.owners=shift(asset.owners);
        asset.origin = asset.origin.map((v, i) => v + min[i] * asset.voxelSize);
    }
    asset.dimensions = max.map((v, i) => v - min[i] + 1);
    if (asset.dimensions.some((v) => !Number.isSafeInteger(v) || v > 512)) fail('Voxel dimensions are out of range (maximum 512 per axis)');
    return min;
}

export function paintModel(model, edits, { nodeId, independentParts = false } = {}) {
    if (!Array.isArray(edits) || !edits.length) fail('Expected voxel edits');
    const groups = new Map();
    const targets = new Map();
    for (const edit of edits) {
        if (!edit || typeof edit !== 'object') fail('Invalid voxel edit');
        const id = independentParts ? edit.nodeId ?? nodeId : nodeId;
        if (!targets.has(id)) targets.set(id, editableAsset(model, { nodeId: id }));
        const target = targets.get(id);
        const key = independentParts ? target.node.id : target.asset.id;
        if (!groups.has(key)) groups.set(key, { ...target, edits: [] });
        groups.get(key).edits.push(edit);
    }
    const bounds = model.scope?.bounds;
    for (const { node, asset, edits: changes } of groups.values()) {
        let editable;
        if (independentParts && model.project.nodes.some((other) => other.id !== node.id && other.assetId === asset.id)) {
            editable = { ...asset, id: randomUUID(), cells: { ...asset.cells }, ...(asset.owners && {owners:{...asset.owners}}) };
            model.project = { ...model.project, assets: [...model.project.assets, editable], nodes: model.project.nodes.map((part) => part.id === node.id ? { ...part, assetId: editable.id } : part) };
        } else editable = copyAssetForEdit(model, asset);
        const min = applyPaint(editable, changes, bounds);
        if (bounds && groups.size === 1 && min.some(Boolean)) {
            for (const side of ['min', 'max']) bounds[side] = bounds[side].map((v, i) => v - min[i]);
        }
    }
    return editResult(model, edits.length);
}

function paint(project, action) {
    return paintModel(editingModel(project, action), action.edits, { nodeId: action.nodeId });
}

function editRegion(project, action) {
    if (!['paint', 'delete', 'extract'].includes(action.operation)) fail('Expected paint, delete, or extract');
    const model = action.operation === 'extract' ? currentModel(project, action) : editingModel(project, action);
    const { asset, node } = editableAsset(model, action);
    const bounds = validBounds(action.bounds ?? model.scope?.bounds ?? project.selection?.bounds);
    const picked = Object.entries(asset.cells).filter(([key]) => {
        const point = key.split(',').map(Number);
        return includes(bounds, point) && includes(model.scope?.bounds, point);
    });
    if (action.operation === 'extract') {
        if (!picked.length) fail('Region contains no voxels');
        const id = randomUUID();
        const name = action.name ? required(action.name, 'name') : `${model.name} 区域`;
        const extractedAsset = { ...asset, name, cells: Object.fromEntries(picked), ...(asset.owners && {owners:Object.fromEntries(picked.map(([key])=>[key,asset.owners[key]]))}) };
        const extractedNode = { ...node, name, parentId: undefined, locked: false };
        const modelProject = { ...model.project, id, name, assets: [extractedAsset], nodes: [extractedNode], updatedAt: new Date().toISOString() };
        project.models.push({ id, name, project: modelProject, scope: null, createdAt: modelProject.updatedAt });
        return { modelId: id, count: picked.length };
    }
    const editedAsset = copyAssetForEdit(model, asset);
    const color = action.operation === 'delete' ? null : voxelColor(action.color);
    for (const [key] of picked) {
        if (color === null) {
            delete editedAsset.cells[key];
            if (editedAsset.owners) delete editedAsset.owners[key];
        }
        else editedAsset.cells[key] = color;
    }
    return editResult(model, picked.length);
}

export function reduceProject(project, action) {
    switch (action.type) {
        case 'project.rename':
            project.name = required(action.name, 'name');
            return project.name;
        case 'model.paint':
            return paint(project, action);
        case 'model.region':
            return editRegion(project, action);
        case 'model.scope': {
            const model = lookup(project.models, action.modelId, 'Model');
            if (action.scope === null) return model.scope = null;
            if (!action.scope || typeof action.scope !== 'object' || Array.isArray(action.scope)) fail('Expected editing scope');
            const { nodeIds, bounds } = action.scope;
            if (nodeIds !== undefined) {
                if (!Array.isArray(nodeIds)) fail('Expected node IDs');
                nodeIds.forEach((id) => lookup(model.project.nodes, id, 'Node'));
            }
            if (bounds !== undefined) validBounds(bounds);
            return model.scope = action.scope;
        }
        case 'scene.create': {
            const scene = newScene(required(action.name, 'name'));
            project.scenes.push(scene);
            return scene;
        }
        case 'scene.place': {
            const scene = lookup(project.scenes, action.sceneId, 'Scene');
            const model = lookup(project.models, action.modelId, 'Model');
            const instance = { id: randomUUID(), modelId: model.id, kind: 'model', name: model.name, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], visible: true, locked: false };
            if (action.parentId !== undefined) {
                const parent = updateSceneEntry(project, { sceneId: scene.id, instanceId: action.parentId });
                if (parent.kind !== 'group') fail('Placed model parent must be a group');
                instance.parentId = parent.id;
            }
            for (const key of ['position', 'rotation', 'scale']) {
                if (action[key] !== undefined) instance[key] = vector(action[key], key);
            }
            scene.instances.push(instance);
            return instance;
        }
        case 'scene.update': return updateSceneEntry(project, action);
        case 'scene.remove': return removeSceneEntry(project, action);
        case 'scene.group':
        case 'scene.ungroup':
        case 'scene.duplicate':
        case 'scene.visibility':
        case 'scene.lock': return runSceneOperation(project, action);
        case 'selection.set': {
            const selection = action.selection;
            if (selection !== null && (typeof selection !== 'object' || Array.isArray(selection))) fail('Expected selection object or null');
            return project.selection = selection;
        }
        case 'document.save': {
            const id = action.id ? required(action.id, 'document ID') : randomUUID();
            if (typeof action.content !== 'string') fail('Expected document content');
            const doc = { id, title: required(action.title, 'title'), content: action.content, updatedAt: new Date().toISOString() };
            const index = project.documents.findIndex((item) => item.id === id);
            if (index === -1) project.documents.push(doc);
            else project.documents[index] = doc;
            return doc;
        }
        case 'board.create': {
            const board = boardDocument(randomUUID(), required(action.name, 'name'));
            project.boards.push(board);
            return updateBoard(board, action);
        }
        case 'board.update': {
            const id = required(action.boardId, 'board ID');
            let board = project.boards.find((item) => item.id === id);
            if (!board) {
                board = boardDocument(id, action.name ?? action.canvas?.title ?? '画布');
                project.boards.push(board);
            }
            return updateBoard(board, action);
        }
        case 'board.patch': return patchBoard(project, action);
        default: return editBoard(project, action);
    }
}
