import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { actionTypes, fail, lookup, paintModel, reduceProject, required } from './actions.mjs';
import { composeScene } from '../scene-operations.mjs';
import { prepareTripoAnimation } from '../tripo.mjs';
import { assetTitle, automaticNodeTitle, renamedFile, tripoFilename, tripoTitle } from './asset-names.mjs';
import { bambuLink, sendBlenderAssets } from './native-assets.mjs';

const timestamp = () => new Date().toISOString();
const assetMimes = { '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.obj': 'model/obj', '.fbx': 'model/fbx', '.stl': 'model/stl', '.3mf': 'model/3mf', '.vxlproj': 'application/x-voxel-project', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.txt': 'text/plain', '.md': 'text/markdown', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
import { reflectScenes, applyDirector, attachVoxel, normalizeExport } from '../geometry/director-links.mjs';
const projectActionTypes = actionTypes.filter((type) => /^(project|scene|selection|document|board)\.|^model\.(paint|region|scope)$/.test(type) && type !== 'scene.export');

async function configured(dataDir) {
    const settings = await readFile(join(dataDir, 'tripo.private.json'), 'utf8').then(JSON.parse, () => null);
    return Boolean(settings?.keys?.[settings.region]);
}

export function workerVoxelize(input, signal, progress) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./voxel-worker.mjs', import.meta.url), { workerData: input });
        const abort = () => {
            void worker.terminate();
            reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        worker.on('message', ({ result, error, progress: value, message }) => {
            if (value !== undefined) void progress(value, message).catch(reject);
            else if (error) reject(Error(error));
            else resolve(result);
        });
        worker.once('error', reject);
        worker.once('exit', (code) => {
            signal.removeEventListener('abort', abort);
            if (code !== 0) reject(Error(`Voxel worker exited (${code})`));
        });
    });
}

function initialState() {
    return {
        schemaVersion: 1, revision: 0,
        project: { id: randomUUID(), name: '方境工作室', assets: [], models: [], scenes: [], boards: [], documents: [], directorProjects: [], selection: null },
        jobs: [], versions: [], undo: [], redo: [], resources: [],
    };
}

function addModel(project, modelProject, name, jobId = null) {
    const model = { id: randomUUID(), project: modelProject, name: name || modelProject.name, scope: null, jobId, createdAt: timestamp() };
    project.models.push(model);
    return model;
}

function linkedResource(node, id) {
    const data = node.metadata;
    return data?.resourceId === id || (typeof data?.content === 'string' && data.content.split(/[?#]/u, 1)[0].endsWith(`/api/resources/${id}`));
}

function renameAsset(project, action) {
    const asset = lookup(project.assets, action.assetId, 'Asset');
    const previous = { ...asset };
    const name = required(renamedFile(required(action.name, 'name'), asset.name), 'valid asset name');
    if (name === previous.name) return { assetId: asset.id, name, nodeIds: [] };
    asset.name = name;
    asset.metadata = { ...asset.metadata, title: assetTitle(name) };
    const nodeIds = [];
    for (const board of project.boards) {
        for (const node of board.nodes) {
            if (!linkedResource(node, asset.id) || !automaticNodeTitle(node, previous)) continue;
            const title = node.title === previous.name ? name : assetTitle(name);
            reduceProject(project, { type: 'board.node.upsert', boardId: board.id, node: { ...node, title, metadata: { ...node.metadata, assetAutoTitle: title } } });
            nodeIds.push(node.id);
        }
    }
    return { assetId: asset.id, name, nodeIds };
}

function attachGeneratedAsset(project, input, kind, asset, text) {
    const board = project.boards.find(({ id }) => id === input.boardId);
    if (!board) return null;
    const from = board.nodes.find(({ id }) => id === input.nodeId);
    if (!from) return null;
    let title = from.title;
    const metadata = { ...from.metadata, generatedAssetIds: [...new Set([...(from.metadata?.generatedAssetIds ?? []), asset.id])] };
    if (input.operation === 'animations/rig-check') {
        const { riggable, rigType, taskId } = asset.metadata;
        metadata.tripoRigCheck = { riggable, rigType, taskId };
    } else if (from.type === kind) {
        const previous = project.assets.find(({ id }) => linkedResource(from, id));
        if (input.name && automaticNodeTitle(from, previous)) {
            title = assetTitle(asset.name);
            metadata.assetAutoTitle = title;
        }
        Object.assign(metadata, {
            content: text ?? asset.url, storageKey: undefined, mimeType: asset.mime, bytes: asset.size,
            status: 'success', generationMode: kind, resourceId: asset.id,
            ...(input.prompt !== undefined && { prompt: input.prompt }),
            ...asset.metadata?.taskId && { model3dSourceTaskId: asset.metadata.taskId },
            ...asset.metadata?.model3dTaskKind && { model3dTaskKind: asset.metadata.model3dTaskKind },
            ...asset.metadata?.rigType && { model3dRigType: asset.metadata.rigType },
        });
    }
    reduceProject(project, { type: 'board.node.upsert', boardId: board.id, node: { ...from, title, metadata } });
    return from.id;
}

function workflowOperation(kind, input) {
    if (kind === 'voxel') return 'voxelize';
    if (input.assetIds?.length > 1) return 'generation/multiview-to-model';
    return input.assetIds?.length || input.input ? 'generation/image-to-model' : 'generation/text-to-model';
}

function addWorkflowNode(project, board, node, anchor) {
    const gap = 48;
    const finite = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
    const x = anchor ? finite(anchor.position?.x) + finite(anchor.width, 300) + gap : -finite(board.viewport?.x) / (finite(board.viewport?.k, 1) || 1);
    let y = anchor ? finite(anchor.position?.y) : -finite(board.viewport?.y) / (finite(board.viewport?.k, 1) || 1);
    for (;;) {
        const overlaps = board.nodes.filter((other) => {
            const otherX = finite(other.position?.x);
            const otherY = finite(other.position?.y);
            return x < otherX + finite(other.width, 300) + gap / 2 && x + node.width + gap / 2 > otherX
                && y < otherY + finite(other.height, 220) + gap / 2 && y + node.height + gap / 2 > otherY;
        });
        if (!overlaps.length) break;
        y = overlaps.reduce((bottom, other) => Math.max(bottom, finite(other.position?.y) + finite(other.height, 220) + gap), y);
    }
    const placed = { ...node, id: randomUUID(), position: { x, y } };
    reduceProject(project, { type: 'board.node.upsert', boardId: board.id, node: placed });
    return placed;
}

function inheritMotionEdges(project, board, from, to) {
    for (const edge of board.edges.filter(e => e.toNodeId === from?.id && ['skeleton', 'animation'].includes(e.kind)))
        reduceProject(project, { type: 'board.edge.upsert', boardId: board.id, edge: { ...edge, id: motionEdgeId(edge.fromNodeId, to.id, edge.kind), toNodeId: to.id } });
}

// The canvas uses the same ID when confirming a native binding while the board update is in flight.
function motionEdgeId(fromNodeId, toNodeId, kind) {
    return `motion:${kind}:${encodeURIComponent(fromNodeId)}:${encodeURIComponent(toNodeId)}`;
}

function motionMetadata(from, board) {
    if (!from) return {};
    // A planned edge is only a visible workflow placeholder. It must survive
    // native saves, but must not be recorded as a voxel binding yet.
    const inputs = board.edges.filter(e => e.toNodeId === from.id && !e.plannedBinding && ['skeleton','animation'].includes(e.kind));
    return inputs.length || from.metadata?.rigInputs ? {
        rigInputs:inputs.map(e => e.kind + '/' + e.fromNodeId).sort(),
        rigMappings:from.metadata?.rigMappings, rigAwaitsSkeleton:from.metadata?.rigAwaitsSkeleton,
    } : {};
}

function linkWorkflowNodes(project, board, from, to) {
    if (!from || from.id === to.id || board.edges.some((edge) => edge.fromNodeId === from.id && edge.toNodeId === to.id)) return;
    const edge = { id: randomUUID(), fromNodeId: from.id, toNodeId: to.id };
    reduceProject(project, { type: 'board.edge.upsert', boardId: board.id, edge });
}

async function editModelVersion(project, action) {
    const { boardId, nodeId, modelId, mode, editedProject, edits } = action;
    if (mode !== 'current' && mode !== 'new') fail('Expected current or new voxel save mode');
    if ((editedProject === undefined) === (edits === undefined)) fail('Provide voxel edits or an edited project');
    const expected = required(action.expectedModelUpdatedAt, 'expected model update time');
    const board = lookup(project.boards, boardId, 'Board');
    const origin = lookup(board.nodes, nodeId, 'Canvas node');
    if (origin.type !== 'model3d' || origin.metadata?.fangjingModelId !== modelId) fail('The canvas node points to a different voxel version', 409);
    const source = lookup(project.models, modelId, 'Voxel model');
    if (source.project.updatedAt !== expected) fail('The voxel model changed while it was being edited', 409);
    const editedName = typeof editedProject?.name === 'string' && editedProject.name !== source.project.name ? editedProject.name.trim() : '';
    const name = required(action.name ?? (editedName || (mode === 'new' ? source.name + ' · 编辑版' : source.name)), 'name');
    const id = randomUUID();
    const updatedAt = new Date(Math.max(Date.now(), Date.parse(source.project.updatedAt) + 1 || 0)).toISOString();
    const { validateProject } = await import('../geometry/archive.mjs');
    const validate = (value) => {
        try { validateProject(value); }
        catch (error) { fail(`Invalid edited voxel project: ${error.message}`); }
    };
    if (editedProject !== undefined) validate(editedProject);
    const version = {
        ...source, id, name, parentModelId: source.id, instanceId: undefined, createdAt: timestamp(),
        privateToCanvasNode: mode === 'current' ? { boardId, nodeId } : undefined,
        scope: structuredClone(source.scope),
        project: { ...(editedProject === undefined ? source.project : structuredClone(editedProject)), id, name, updatedAt },
    };
    const count = edits === undefined ? null : paintModel(version, edits, { independentParts: true }).count;
    if (edits !== undefined) validate(version.project);

    project.models.push(version);
    const versionMetadata = {
        status: 'success', mimeType: 'model/gltf-binary', fangjingModelId: version.id,
        content: `/api/models/${version.id}/preview.glb`, voxelVersion: { parentModelId: source.id, updatedAt: version.project.updatedAt },
    };
    let output = origin;
    if (mode === 'current') {
        if (action.motion) {
            const {inputs,mappings,alignment,awaitsSkeleton}=action.motion;
            if (!Array.isArray(inputs) || inputs.filter(n=>n.kind==='skeleton').length>1 || inputs.some(n=>!['skeleton','animation'].includes(n.kind) || !board.nodes.some(v=>v.id===n.id && v.type===n.kind))) fail('Invalid motion binding inputs');
            const allPrior = board.edges.filter(e=>e.toNodeId===nodeId && ['skeleton','animation'].includes(e.kind));
            // Compare and replace confirmed bindings only. Pending workflow
            // edges belong to the canvas workflow, not to the native binding
            // session, and must remain untouched.
            const prior = allPrior.filter(e => !e.plannedBinding);
            if (action.motion.expectedEdges && JSON.stringify(prior.map(e=>e.kind+'/'+e.fromNodeId).sort())!==JSON.stringify(action.motion.expectedEdges)) fail('目标模型连线已变化，请重新打开绑定预览',409);
            for (const e of prior) if (!inputs.some(n=>n.id===e.fromNodeId && n.kind===e.kind))
                reduceProject(project,{type:'board.edge.remove',boardId,edgeId:e.id});
            for (const n of inputs) if (!prior.some(e=>e.fromNodeId===n.id && e.kind===n.kind)) {
                // A picker can confirm an edge that was drawn before the
                // binding dialog opened. Promote that exact edge so IDs used
                // by the canvas remain stable.
                const planned = allPrior.find(e=>e.plannedBinding && e.fromNodeId===n.id && e.kind===n.kind);
                reduceProject(project,{type:'board.edge.upsert',boardId,edge:planned
                    ? {...planned, plannedBinding:undefined}
                    : {id:motionEdgeId(n.id,nodeId,n.kind),fromNodeId:n.id,toNodeId:nodeId,kind:n.kind}});
            }
            Object.assign(versionMetadata,{rigInputs:inputs.map(n=>n.kind+'/'+n.id).sort(),rigMappings:mappings,rigAlignment:alignment,rigAwaitsSkeleton:awaitsSkeleton});
        }
        output = { ...origin, ...(name !== source.name && { title: name }), metadata: {
            ...origin.metadata, ...versionMetadata, resourceId: undefined, storageKey: undefined,
            model3dPreview: undefined, model3dPreviewKey: undefined, errorDetails: undefined,
        } };
        reduceProject(project, { type: 'board.node.upsert', boardId, node: output });
    } else {
        output = addWorkflowNode(project, board, {
            type: 'model3d', title: name, width: origin.width || 310, height: origin.height || 260,
            metadata: { ...versionMetadata, ...motionMetadata(origin,board), generationMode: 'model3d', assetAutoTitle: name },
        }, origin);
        linkWorkflowNodes(project, board, origin, output);
        inheritMotionEdges(project, board, origin, output);
    }
    return { boardId, nodeId: output.id, modelId: version.id, mode, updatedAt: version.project.updatedAt, count };
}

function addSourceNode(project, board, asset, anchor) {
    const kind = asset.mime?.startsWith('image/') ? 'image' : /\.(glb|gltf|fbx|obj)$/i.test(asset.name) ? 'model3d' : 'text';
    const canPreview = !/\.obj$/i.test(asset.name);
    return addWorkflowNode(project, board, {
        type: kind, title: assetTitle(asset.name), width: kind === 'text' ? 270 : 310, height: kind === 'text' ? 140 : 240,
        metadata: {
            status: 'success', sourceAssetId: asset.id, resourceId: asset.id,
            mimeType: asset.mime, content: kind === 'text' ? asset.name : canPreview ? asset.url ?? `/api/resources/${asset.id}` : undefined,
            assetAutoTitle: assetTitle(asset.name),
        },
    }, anchor);
}

function startWorkflow(project, job, previous) {
    const { input, kind } = job;
    const board = project.boards.find(({ id }) => id === input.boardId);
    if (!board) return;
    const prior = previous && board.nodes.find((node) => node.id === previous.resultNodeId && node.metadata?.workflow?.jobId === previous.id);
    const workflow = {
        kind, jobId: job.id, status: 'queued', operation: workflowOperation(kind, input), sourceAssetIds: input.assetIds ?? [],
        ...(input.prompt && { prompt: input.prompt }),
        ...(kind === 'voxel' && { resolution: input.resolution, mode: input.mode }),
        ...(previous && { retryOf: previous.id }),
    };
    if (prior) {
        job.resultNodeId = prior.id;
        job.sourceNodeId = prior.metadata.workflow.sourceNodeId;
        const metadata = { ...prior.metadata, status: 'loading', errorDetails: undefined, workflow: { ...prior.metadata.workflow, ...workflow } };
        reduceProject(project, { type: 'board.node.upsert', boardId: board.id, node: { ...prior, metadata } });
        return;
    }

    const explicit = board.nodes.find(({ id }) => id === (input.sourceNodeId ?? input.nodeId));
    const desk = board.nodes.find(({ id }) => id === input.deskNodeId);
    const sources = explicit ? [explicit] : [];
    const assets = (input.assetIds ?? []).map((id) => project.assets.find((asset) => asset.id === id)).filter(Boolean);
    const sourceAssets = kind === 'voxel' ? assets.filter((asset) => /\.(glb|obj)$/i.test(asset.name)).slice(0, 1) : assets;
    for (const asset of sourceAssets) {
        const matching = board.nodes.filter((node) => node.type !== 'skeleton' && node.type !== 'animation' && linkedResource(node, asset.id));
        const source = matching.length > 1 && desk ? matching.find(({ id }) => id === explicit?.id) : matching[0];
        if (source) {
            if (!sources.some(({ id }) => id === source.id)) sources.push(source);
        } else if ((!explicit && !desk) || kind === 'tripo' && explicit?.type === 'text') {
            sources.push(addSourceNode(project, board, asset, sources.at(-1)));
        }
    }
    if (!sources.length && desk) sources.push(desk);
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    let promptNode = prompt ? sources.find((node) => node.type === 'text' && String(node.metadata?.content ?? '').trim() === prompt) : undefined;
    if (prompt && !promptNode) {
        promptNode = addWorkflowNode(project, board, {
            type: 'text', title: `提示词 · ${job.name}`, width: 290, height: 160,
            metadata: { content: prompt, status: 'success' },
        }, sources[0]);
    }
    if (promptNode) for (const source of sources) linkWorkflowNodes(project, board, source, promptNode);
    const upstream = promptNode ? [promptNode] : sources;
    job.sourceNodeId = upstream[0]?.id;
    const title = kind === 'voxel' ? `转为体素 · ${job.name || '模型'}` : job.name;
    const result = addWorkflowNode(project, board, {
        type: 'model3d', title, width: 310, height: 260,
        metadata: {
            status: 'loading', generationMode: 'model3d', assetAutoTitle: title, ...(kind==='voxel' && motionMetadata(explicit,board)),
            workflow: { ...workflow, sourceNodeId: job.sourceNodeId, sourceNodeIds: [...new Set([...sources, ...upstream].map(({ id }) => id))] },
        },
    }, upstream[0]);
    job.resultNodeId = result.id;
    if (kind === 'voxel') inheritMotionEdges(project, board, explicit, result);
    for (const source of upstream) linkWorkflowNodes(project, board, source, result);
}

function updateWorkflowNode(project, job, status, fields = {}) {
    const board = project.boards.find(({ id }) => id === job.boardId);
    const node = board?.nodes.find(({ id, metadata }) => id === job.resultNodeId && metadata?.workflow?.jobId === job.id);
    if (!node) return null;
    const canvasStatus = { queued: 'loading', running: 'loading', succeeded: 'success', failed: 'error', cancelled: 'idle' }[status];
    const metadata = {
        ...node.metadata, ...fields, status: canvasStatus,
        errorDetails: status === 'failed' ? job.error : status === 'cancelled' ? '任务已取消' : undefined,
        workflow: { ...node.metadata.workflow, status, ...(job.taskId && { taskId: job.taskId }) },
    };
    reduceProject(project, { type: 'board.node.upsert', boardId: board.id, node: { ...node, metadata } });
    return node.id;
}

function receipt(job) {
    const { id, boardId, resultNodeId, sourceNodeId } = job;
    return { jobId: id, ...(resultNodeId && { boardId, resultNodeId, sourceNodeId }) };
}

export async function openProjectService({ dataDir, geometry: providedGeometry, tripo: providedTripo, creative: providedCreative }) {
    const directory = resolve(dataDir);
    const resourceDirectory = join(directory, 'resources');
    const modelDirectory = join(directory, 'models');
    const manifest = join(directory, 'studio.json');
    await Promise.all([mkdir(resourceDirectory, { recursive: true }), mkdir(modelDirectory, { recursive: true })]);
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const active = new Map();
    const cellCounts = new WeakMap();
    const modelFiles = new WeakMap();
    const modelPreviews = new WeakMap();
    let previewQueue = Promise.resolve();
    let storage;
    const openCanvases = new Set();
    function activeBoardId() {
        let current;
        for (const canvas of openCanvases) {
            if ((!current || canvas.focusedAt >= current.focusedAt) && storage.project.boards.some(board => board.id === canvas.boardId)) current = canvas;
        }
        return current?.boardId ?? null;
    }
    function trackCanvas(boardId, focusedAt) {
        const canvas = { boardId, focusedAt };
        openCanvases.add(canvas);
        return () => openCanvases.delete(canvas);
    }
    const geometry = () => providedGeometry ?? import('../geometry/index.mjs');
    const tripo = () => providedTripo ?? import('../tripo.mjs');
    const creative = () => providedCreative ?? import('../creative.mjs');
    let order = Promise.resolve();
    let stopped = false;
    let scheduled = false;
    let blenderBusy = false;

    async function writeAtomic(path, value) {
        const temp = join(directory, `studio-${randomUUID()}.tmp`);
        try {
            await writeFile(temp, JSON.stringify(value), { flag: 'wx' });
            await rename(temp, path);
        } finally {
            await rm(temp, { force: true });
        }
    }

    async function mapProjects(value, transform) {
        const project = await transform(value.project);
        const undo = [];
        const redo = [];
        const versions = [];
        for (const snapshot of value.undo) undo.push(await transform(snapshot));
        for (const snapshot of value.redo) redo.push(await transform(snapshot));
        for (const version of value.versions) versions.push({ ...version, project: await transform(version.project) });
        return { ...value, project, undo, redo, versions };
    }

    async function persist(value) {
        const compact = await mapProjects(value, async (snapshot) => {
            const models = [];
            for (const { project, ...model } of snapshot.models) {
                let modelFile = modelFiles.get(project);
                if (!modelFile) {
                    modelFile = randomUUID();
                    await writeAtomic(join(modelDirectory, `${modelFile}.json`), project);
                    modelFiles.set(project, modelFile);
                }
                models.push({ ...model, modelFile });
            }
            return { ...snapshot, models };
        });
        await writeAtomic(manifest, compact);
    }

    try {
        const saved = JSON.parse(await readFile(manifest, 'utf8'));
        if (saved.schemaVersion !== 1) throw new Error(`Unsupported studio schema ${saved.schemaVersion}`);
        const cached = new Map();
        storage = await mapProjects(saved, async (snapshot) => {
            const models = [];
            for (const { modelFile, ...model } of snapshot.models) {
                if (modelFile) {
                    if (!/^[0-9a-f-]{36}$/i.test(modelFile)) throw Error('Invalid studio model reference');
                    if (!cached.has(modelFile)) {
                        const project = JSON.parse(await readFile(join(modelDirectory, `${modelFile}.json`), 'utf8').catch((error) => {
                            throw Error(`Failed to restore studio model ${modelFile}`, { cause: error });
                        }));
                        cached.set(modelFile, project);
                        modelFiles.set(project, modelFile);
                    }
                    model.project = cached.get(modelFile);
                }
                models.push(model);
            }
            return reflectScenes({ ...snapshot, models });
        });
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        storage = initialState();
        await persist(storage);
    }

    function summarize(state) {
        const project = state.project;
        const models = project.models.map(({ project: modelProject, ...model }) => {
            const { assets, sources, ...details } = modelProject;
            return { ...model, project: { ...details, assets: assets.map(({ cells, owners, rig, ...asset }) => {
                if (!cellCounts.has(cells)) cellCounts.set(cells, Object.keys(cells).length);
                return { ...asset, cellCount: cellCounts.get(cells), ...(rig && { jointCount: rig.joints.length, clipCount: rig.clips.length }) };
            }) } };
        });
        return { ...state, project: { ...project, models } };
    }

    async function view({ summary = false } = {}) {
        const { project, jobs, versions, revision, undo, redo } = storage;
        const tripoConfigured = typeof providedTripo?.configured === 'function'
            ? await providedTripo.configured({ dataDir: directory })
            : await configured(directory).catch(() => false);
        const state = {
            revision, activeBoardId: activeBoardId(), project, jobs: jobs.map(({ input, ...job }) => job),
            versions: versions.map(({ project, ...version }) => version),
            canUndo: Boolean(undo.length), canRedo: Boolean(redo.length), setup: { tripoConfigured },
        };
        return summary ? summarize(state) : state;
    }

    function exclusive(callback) {
        const result = order.then(callback);
        order = result.catch(() => {});
        return result;
    }

    async function commit(callback) {
        const draft = {
            ...storage, jobs: storage.jobs.map((job) => ({ ...job })), versions: [...storage.versions],
            undo: [...storage.undo], redo: [...storage.redo], resources: [...storage.resources],
        };
        let result;
        try {
            result = await callback(draft);
            draft.revision += 1;
            await persist(draft);
        } catch (error) {
            const saved = new Set(storage.resources.map(({ id }) => id));
            await Promise.allSettled(draft.resources.filter(({ id }) => !saved.has(id)).map(({ id }) => rm(join(resourceDirectory, id), { force: true })));
            throw error;
        }
        storage = draft;
        const state = await view();
        events.emit('change', state);
        return { state, result };
    }

    function changeProject(draft, callback, record = true) {
        if (record) draft.undo.push(draft.project);
        const { models, ...project } = draft.project;
        draft.project = { ...structuredClone(project), models: models.map(({ project, ...model }) => ({ ...structuredClone(model), project })) };
        if (record) draft.redo = [];
        return callback(draft.project);
    }

    function restoreWorkflows(draft) {
        const terminal = new Map(draft.jobs.filter(({ status }) => ['succeeded', 'failed', 'cancelled'].includes(status)).map((job) => [job.id, job]));
        const stale = draft.project.boards.flatMap((board) => board.nodes.flatMap((node) => {
            const workflow = node.metadata?.workflow;
            const job = workflow && terminal.get(workflow.jobId);
            return job && ['queued', 'running'].includes(workflow.status) ? [{ boardId: board.id, nodeId: node.id, job }] : [];
        }));
        if (!stale.length) return;
        changeProject(draft, (project) => {
            for (const { boardId, nodeId, job } of stale) {
                if (job.status === 'succeeded') reduceProject(project, { type: 'board.node.remove', boardId, nodeId });
                else updateWorkflowNode(project, job, job.status);
            }
        }, false);
    }

    async function saveResource(draft, entry) {
        const id = randomUUID();
        const path = required(entry.relativePath || entry.name, 'file name').replaceAll('\\', '/');
        const name = basename(required(entry.name, 'file name').replaceAll('\\', '/'));
        const relativePath = path.split('/').every((segment) => segment && segment !== '.' && segment !== '..' && !segment.includes(':')) ? path : name;
        const bytes = entry.bytes ?? await readFile(entry.path);
        const mime = typeof entry.mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(entry.mime) ? entry.mime : assetMimes[extname(name).toLowerCase()] || 'application/octet-stream';
        const digest = createHash('sha256').update(bytes).digest('hex');
        const existing = draft.resources.find((resource) => resource.digest === digest && (resource.relativePath === relativePath || (/^(text|image|video|audio)\//.test(mime) && resource.mime === mime)));
        if (existing) return { ...existing, resourceId: existing.id };
        const resource = { id, name, relativePath, mime, size: bytes.byteLength, digest, url: `/api/resources/${id}` };
        draft.resources.push(resource);
        await writeFile(join(resourceDirectory, id), bytes, { flag: 'wx' });
        return { id, resourceId: id, ...resource };
    }

    function addAsset(project, resource, metadata) {
        const existing = project.assets.find(({ id }) => id === resource.id);
        if (existing) {
            if (metadata) existing.metadata = { ...metadata, ...existing.metadata, identities: [...new Set([...(existing.metadata?.identities ?? []), ...(metadata.identities ?? [])])] };
            return existing;
        }
        const { digest, ...fields } = resource;
        const asset = { ...fields, createdAt: timestamp(), ...metadata && { metadata } };
        project.assets.push(asset);
        return asset;
    }

    async function sourceFiles(ids) {
        return Promise.all(ids.map(async (id) => {
            const asset = lookup(storage.resources, id, 'Asset');
            const bytes = await readFile(join(resourceDirectory, asset.id));
            return { name: asset.name, relativePath: asset.relativePath, bytes, data: bytes, mime: asset.mime };
        }));
    }

    function enqueue(draft, kind, input, { taskId, requestId, previous } = {}) {
        if (requestId !== undefined) {
            required(requestId, 'request ID');
            const existing = draft.jobs.find((job) => job.kind === kind && job.requestId === requestId);
            if (existing) return receipt(existing);
        }
        const job = { id: randomUUID(), kind, name: input.name, input, taskId, requestId, status: 'queued', progress: 0, createdAt: timestamp(), updatedAt: timestamp() };
        if ((kind === 'voxel' || kind === 'tripo' && !input.operation) && draft.project.boards.some(({ id }) => id === input.boardId)) {
            job.boardId = input.boardId;
            changeProject(draft, (project) => startWorkflow(project, job, previous), !previous);
        }
        draft.jobs.push(job);
        return receipt(job);
    }

    function jobUpdate(id, callback) {
        return exclusive(async () => {
            if (lookup(storage.jobs, id, 'Job').status !== 'running' || stopped) return;
            return commit((draft) => {
                const job = lookup(draft.jobs, id, 'Job');
                job.updatedAt = timestamp();
                return callback(job, draft);
            });
        });
    }

    async function runJob(job, signal) {
        const { id, input, kind } = job;
        try {
            if (job.submissionStarted && !job.taskId) fail('Tripo submission outcome is unknown. Check the provider before submitting again.', 409);
            const files = await sourceFiles(input.assetIds || []);
            const progress = (value, message) => jobUpdate(id, (job) => {
                const fraction = typeof value === 'number' ? value : value?.progress;
                if (Number.isFinite(fraction)) job.progress = Math.max(job.progress, Math.min(1, fraction > 1 ? fraction / 100 : fraction));
                if (message || value?.message) job.message = message || value.message;
            });
            if (kind === 'voxel') {
                const sources = files.map((file) => ({ name: file.relativePath || file.name, data: file.data }));
                const result = providedGeometry
                    ? await providedGeometry.voxelize({ ...input, files: sources, signal, progress })
                    : await workerVoxelize({ ...input, files: sources }, signal, progress);
                await jobUpdate(id, (job, draft) => {
                    let linkedNode;
                    const model = changeProject(draft, (project) => {
                        const model = addModel(project, result.project, input.name, id);
                        model.sourceAssetIds = input.assetIds;
                        const director = project.directorProjects?.find(d => d.id === input.directorId);
                        if (director && (!input.objectId || director.project.objects.some(o => o.id === input.objectId))) {
                            attachVoxel(project, { ...input, modelId:model.id, sourceAssetIds:input.assetIds });
                        }
                        linkedNode = updateWorkflowNode(project, job, 'succeeded', {
                            fangjingModelId: model.id, content: `/api/models/${model.id}/preview.glb`, mimeType: 'model/gltf-binary',
                        });
                        return model;
                    });
                    const nodeIds = linkedNode ? [linkedNode] : [];
                    Object.assign(job, { status: 'succeeded', progress: 1, warnings: result.warnings ?? [], modelId: model.id, nodeIds, result: { modelId: model.id, nodeIds, ...(linkedNode && { resultNodeId: linkedNode }) } });
                });
                return;
            }
            const run = kind === 'creative' ? (await creative()).runCreative : (await tripo()).runTripo;
            const result = await run({ ...input, files, taskId: job.taskId }, {
                signal, progress, dataDir: directory,
                onSubmit: async () => {
                    const result = await jobUpdate(id, (job) => { job.submissionStarted = true; });
                    signal.throwIfAborted();
                    if (!result) fail('Job has stopped', 409);
                },
                onTaskId: (taskId) => jobUpdate(id, (job) => { job.taskId = taskId; }),
            });
            const outputs = Array.isArray(result) ? result : result.outputs ?? [result];
            await jobUpdate(id, async (job, draft) => {
                const resources = [];
                const title = kind === 'tripo' ? input.name || tripoTitle(input, [], null) : null;
                for (const [index, file] of outputs.entries()) {
                    resources.push(await saveResource(draft, title ? { ...file, name: tripoFilename(title, file, index, outputs.length) } : file));
                }
                const nodeIds = changeProject(draft, (project) => {
                    const assets = resources.map((resource, index) => addAsset(project, resource, job.resultNodeId
                        ? { ...outputs[index].metadata, jobId: id, operation: workflowOperation(kind, input), sourceAssetIds: input.assetIds, resultNodeId: job.resultNodeId }
                        : outputs[index].metadata));
                    if (job.resultNodeId) {
                        const model = assets.find((asset) => ['model/gltf-binary', 'application/x-fbx', 'model/fbx'].includes(asset.mime));
                        if (!model) fail('Tripo did not return a previewable model', 502);
                        const nodeId = updateWorkflowNode(project, job, 'succeeded', {
                            content: model.url, resourceId: model.id, mimeType: model.mime, bytes: model.size,
                            model3dSourceTaskId: job.taskId, model3dTaskKind: input.assetIds?.length > 1 ? 'multiview' : 'generate',
                            prompt: input.prompt, generatedAssetIds: assets.map(({ id }) => id),
                        });
                        return nodeId ? [nodeId] : [];
                    }
                    return assets.map((asset, index) => {
                        const output = outputs[index];
                        const modelArtifact = !output.metadata?.model3dTaskKind || ['model/gltf-binary', 'application/x-fbx'].includes(output.mime);
                        const nodeType = kind === 'tripo' ? (modelArtifact ? 'model3d' : 'file') : input.kind;
                        const text = nodeType === 'text' ? Buffer.from(output.bytes).toString('utf8') : undefined;
                        return attachGeneratedAsset(project, input, nodeType, asset, text);
                    }).filter(Boolean);
                });
                const assetIds = resources.map(({ id }) => id);
                const resultMetadata = input.operation === 'animations/rig-check'
                    ? { riggable: outputs[0].metadata.riggable, rigType: outputs[0].metadata.rigType }
                    : {};
                Object.assign(job, { status: 'succeeded', progress: 1, assetIds, nodeIds, result: { assetIds, nodeIds, ...(job.resultNodeId && nodeIds[0] && { resultNodeId: nodeIds[0] }), ...resultMetadata } });
            });
        } catch (error) {
            await jobUpdate(id, (job, draft) => {
                Object.assign(job, { status: 'failed', error: error.message || String(error) });
                if (job.resultNodeId) changeProject(draft, (project) => updateWorkflowNode(project, job, 'failed'), false);
            });
        }
    }

    function schedule() {
        if (stopped || scheduled) return;
        scheduled = true;
        queueMicrotask(() => exclusive(async () => {
            scheduled = false;
            if (stopped || active.size) return;
            const queued = storage.jobs.find(({ status }) => status === 'queued');
            if (!queued) return;
            const { result: job } = await commit((draft) => {
                const job = lookup(draft.jobs, queued.id, 'Job');
                Object.assign(job, { status: 'running', updatedAt: timestamp() });
                if (job.resultNodeId) changeProject(draft, (project) => updateWorkflowNode(project, job, 'running'), false);
                return job;
            });
            const controller = new AbortController();
            active.set(job.id, controller);
            runJob(job, controller.signal).catch(console.error).finally(() => {
                active.delete(job.id);
                schedule();
            });
        }).catch(console.error));
    }

    function resource(id) {
        const stored = lookup(storage.resources, id, 'Resource');
        const asset = storage.project.assets.find((entry) => entry.id === id);
        return { ...stored, name: asset?.name ?? stored.name, path: join(resourceDirectory, id) };
    }

    async function dispatch(action, { origin } = {}) {
        if (!actionTypes.includes(action?.type)) fail('Unknown action');
        if (!action.boardId && (action.type === 'voxel.submit' || (action.type === 'tripo.submit' && !action.operation))) {
            const boardId = activeBoardId();
            if (boardId) action = { ...action, boardId };
        }
        if (action.type === 'native.bambu.open') {
            if (!origin) fail('Local HTTP origin required');
            return { state: await view(), result: bambuLink(resource(action.resourceId), origin) };
        }
        if (action.type === 'native.blender.import') {
            if (!Array.isArray(action.resourceIds) || !action.resourceIds.length) fail('Expected resource IDs');
            if (blenderBusy) fail('Blender Bridge import already running', 409);
            const files = [...new Set(action.resourceIds)].map(resource);
            blenderBusy = true;
            try {
                await sendBlenderAssets(files);
                return { state: await view(), result: { resourceIds: files.map(({ id }) => id) } };
            } finally { blenderBusy = false; }
        }
        const response = await exclusive(async () => {
            if (action.expectedRevision !== undefined && action.expectedRevision !== storage.revision) fail('Project changed, reload the current revision', 409);
            return commit(async (draft) => {
                if (action.type === 'selection.set') {
                    draft.project = { ...draft.project };
                    return reduceProject(draft.project, action);
                }
                if (action.type === 'board.update' && action.ifMissing) {
                    const existing = draft.project.boards.find(({ id }) => id === action.boardId);
                    if (existing) return existing;
                }
                if (action.type === 'board.node.upsert' && action.ifMissing) {
                    const board = draft.project.boards.find(({ id }) => id === action.boardId);
                    if (board?.nodes.some(({ id }) => id === action.node?.id)) return board;
                    return changeProject(draft, (project) => {
                        if (!board) reduceProject(project, { type: 'board.update', boardId: action.boardId, name: action.boardName || '画布' });
                        return reduceProject(project, action);
                    });
                }
                if (projectActionTypes.includes(action.type)) return changeProject(draft, (project) => {
                    const result = reduceProject(project, action);
                    if (action.type.startsWith('scene.') || action.instanceId) reflectScenes(project);
                    return result;
                });
                switch (action.type) {
                    case 'asset.motionParts': return changeProject(draft, project => {
                        const asset = lookup(project.assets, action.assetId, 'Model asset');
                        if (!Array.isArray(action.parts)) fail('Expected motion parts');
                        const existing = asset.metadata?.motionParts || [];
                        const parts = new Map(existing.map(p => [p.type + '/' + (p.info.clipIndex ?? ''), p]));
                        for (const p of action.parts) {
                            if (!p || !['skeleton','animation'].includes(p.type) || typeof p.name !== 'string' || !Array.isArray(p.info?.joints) || !Array.isArray(p.info.parents) || p.info.parents.length !== p.info.joints.length || (p.type === 'animation' && !Number.isInteger(p.info.clipIndex))) fail('Invalid motion part');
                            parts.set(p.type + '/' + (p.info.clipIndex ?? ''), {name:p.name,type:p.type,info:p.info});
                        }
                        asset.metadata = {...asset.metadata, motionParts:[...parts.values()]};
                        return { assetId: asset.id };
                    });
                    case 'asset.rename': return changeProject(draft, (project) => renameAsset(project, action));
                    case 'model.editVersion': return changeProject(draft, (project) => editModelVersion(project, action));
                    case 'director.voxel.attach':
                        return changeProject(draft, project => attachVoxel(project, action));
                    case 'director.save':
                    case 'director.command': {
                        const { saveDirectorProject, runDirectorProjectCommand } = await creative();
                        if (action.type === 'director.save' && action.expectedUpdatedAt !== undefined) {
                            const current = draft.project.directorProjects?.find(({ id }) => id === (action.directorId ?? action.id));
                            if ((current?.updatedAt ?? null) !== action.expectedUpdatedAt) fail('Director project has changed', 409);
                        }
                        return changeProject(draft, project => {
                            const previous = structuredClone(project.directorProjects?.find(d => d.id === (action.directorId ?? action.id))?.project.objects ?? []);
                            const result = action.type === 'director.save' ? saveDirectorProject(project, action) : runDirectorProjectCommand(project, action);
                            const director = project.directorProjects.find(d => d.id === (action.directorId ?? action.id ?? result.id));
                            applyDirector(project, director, previous);
                            return result;
                        });
                    }
                    case 'asset.import': {
                        if (!Array.isArray(action.files) || !action.files.length) fail('Expected files');
                        const imported = [];
                        for (const entry of action.files) {
                            const identity = entry?.identity === undefined ? null : required(entry.identity, 'asset identity');
                            const known = identity && draft.project.assets.find(({ metadata }) => metadata?.identities?.includes(identity));
                            if (known) { imported.push({ asset: known }); continue; }
                            if (typeof entry?.data !== 'string' || !entry.data || !/^[A-Za-z\d+/]*={0,2}$/.test(entry.data) || entry.data.length % 4 === 1) fail('Expected base64 file data');
                            const bytes = Buffer.from(entry.data, 'base64');
                            if (!bytes.length || bytes.toString('base64').replace(/=+$/, '') !== entry.data.replace(/=+$/, '')) fail('Expected valid base64 file data');
                            const name = required(entry.name, 'file name');
                            let project = null;
                            if (extname(name).toLowerCase() === '.vxlproj') {
                                try { project = await (await geometry()).readProject(bytes); }
                                catch (error) { fail(`Invalid voxel project: ${error.message}`); }
                            }
                            const metadata = entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata) ? entry.metadata : {};
                            imported.push({ project, asset: await saveResource(draft, { ...entry, bytes }), metadata: { ...metadata, identities: identity ? [identity] : [] } });
                        }
                        if (imported.every((item) => !item.metadata)) return { assetIds: imported.map(({ asset }) => asset.id), modelIds: imported.flatMap(({ asset }) => asset.modelId ? [asset.modelId] : []) };
                        const modelIds = changeProject(draft, (project) => imported.flatMap((item) => {
                            const asset = addAsset(project, item.asset, item.metadata);
                            if (item.project && !asset.modelId) asset.modelId = addModel(project, item.project).id;
                            return asset.modelId ? [asset.modelId] : [];
                        }));
                        return { assetIds: imported.map(({ asset }) => asset.id), modelIds };
                    }
                    case 'voxel.submit': {
                        const { assetIds, boardId, nodeId, sourceNodeId, deskNodeId, requestId, resolution, mode } = action;
                        if (!Array.isArray(assetIds) || !assetIds.length) fail('Expected source asset IDs');
                        const sourceAssets = assetIds.map((id) => lookup(draft.project.assets, id, 'Source asset'));
                        if (![32, 64, 128, 256, 512].includes(resolution) || !['shell', 'solid'].includes(mode)) fail('Invalid voxel resolution or mode');
                        const { directorId, objectId } = action;
                        if (objectId || directorId) {
                            const director = lookup(draft.project.directorProjects ?? [], directorId, 'Director');
                            if (objectId) lookup(director.project.objects, objectId, 'Director object');
                        }
                        const source = sourceAssets.find(({ name }) => /\.(glb|obj)$/i.test(name));
                        const name = action.name === undefined ? assetTitle(source?.name) || undefined : required(action.name, 'name');
                        return enqueue(draft, 'voxel', { assetIds, name, resolution, mode, directorId, objectId, boardId, nodeId, sourceNodeId, deskNodeId }, { requestId });
                    }
                    case 'tripo.submit': {
                        const { type, expectedRevision, requestId, prompt, assetId, views, assetIds = [], ...options } = action;
                        if (!Array.isArray(assetIds) || options.apiKey !== undefined || options.files !== undefined || options.taskId !== undefined) fail('Invalid Tripo input');
                        const entries = Array.isArray(views)
                            ? views.filter((entry) => entry && typeof entry === 'object').map(({ view, assetId }) => [view, assetId])
                            : Object.entries(views ?? {});
                        const ids = [...assetIds, assetId, ...entries.map(([, id]) => id)].filter(Boolean);
                        if (entries.length && (assetIds.length || assetId)) fail('Provide reference views or asset IDs separately');
                        const files = ids.map((id) => lookup(draft.project.assets, id, 'Reference asset'));
                        const animation = prepareTripoAnimation(options, files);
                        if (!animation && !ids.length && (typeof prompt !== 'string' || !prompt.trim())) fail('Expected prompt or reference asset');
                        const directions = entries.length ? entries.map(([view]) => view) : views;
                        const board = draft.project.boards.find(({ id }) => id === options.boardId);
                        const node = board?.nodes.find(({ id }) => id === options.nodeId);
                        const source = draft.project.assets.find(({ metadata }) => metadata?.taskId && metadata.taskId === (options.input ?? options.parameters?.input));
                        const name = tripoTitle({ ...options, prompt }, source ? [source, ...files] : files, node);
                        return enqueue(draft, 'tripo', { ...options, name, prompt, assetId, views: directions, assetIds: ids }, { requestId });
                    }
                    case 'creative.submit': {
                        const { type, expectedRevision, assetId, assetIds = [], ...options } = action;
                        if (!Array.isArray(assetIds) || options.apiKey !== undefined || options.files !== undefined || options.taskId !== undefined) fail('Invalid creative input');
                        const ids = assetId ? [assetId, ...assetIds] : assetIds;
                        ids.forEach((id) => lookup(draft.project.assets, id, 'Reference asset'));
                        const input = { ...options, assetIds: ids };
                        (await creative()).validateCreativeInput(input);
                        return enqueue(draft, 'creative', input);
                    }
                    case 'job.cancel': {
                        const job = lookup(draft.jobs, action.jobId, 'Job');
                        if (!['queued', 'running'].includes(job.status)) fail('Job has already ended', 409);
                        Object.assign(job, { status: 'cancelled', updatedAt: timestamp() });
                        if (job.resultNodeId) changeProject(draft, (project) => updateWorkflowNode(project, job, 'cancelled'), false);
                        return receipt(job);
                    }
                    case 'job.retry': {
                        const job = lookup(draft.jobs, action.jobId, 'Job');
                        if (!['failed', 'cancelled'].includes(job.status)) fail('Only failed or cancelled jobs can be retried', 409);
                        if (job.submissionStarted && !job.taskId) fail('Tripo submission outcome is unknown. Check the provider before submitting again.', 409);
                        if (job.retryJobId) return receipt(lookup(draft.jobs, job.retryJobId, 'Job'));
                        const retried = enqueue(draft, job.kind, job.input, { taskId: job.taskId, previous: job });
                        job.retryJobId = retried.jobId;
                        return retried;
                    }
                    case 'director.export':
                    case 'model.export':
                    case 'scene.export': {
                        const { format } = action;
                        if (!['glb', 'vxlproj', 'forgeax'].includes(format)) fail('Invalid export format');
                        const sceneId = action.directorId ?? action.sceneId;
                        const model = action.type === 'model.export' ? lookup(draft.project.models, action.modelId, 'Model').project : normalizeExport(draft.project, sceneId, composeScene(draft.project, sceneId));
                        const bytes = await (await geometry()).exportProject(model, format);
                        const extension = format === 'forgeax' ? 'zip' : format;
                        const resource = await saveResource(draft, { name: `${model.name}.${extension}`, bytes, mime: extension === 'zip' ? 'application/zip' : undefined });
                        draft.project = { ...draft.project, assets: [...draft.project.assets] };
                        if (!draft.project.assets.some(({ id }) => id === resource.id)) addAsset(draft.project, resource, { format });
                        return resource;
                    }
                    case 'history.undo':
                    case 'history.redo': {
                        const key = action.type.split('.')[1];
                        const snapshot = draft[key].pop();
                        if (!snapshot) fail(`No action to ${key}`, 409);
                        draft[key === 'undo' ? 'redo' : 'undo'].push(draft.project);
                        draft.project = snapshot;
                        restoreWorkflows(draft);
                        return true;
                    }
                    case 'version.save': {
                        const version = { id: randomUUID(), name: required(action.name, 'name'), createdAt: timestamp(), project: draft.project };
                        draft.versions.push(version);
                        return { id: version.id };
                    }
                    case 'version.restore': {
                        const version = lookup(draft.versions, action.id, 'Version');
                        draft.undo.push(draft.project);
                        draft.redo = [];
                        draft.project = version.project;
                        restoreWorkflows(draft);
                        return { id: version.id };
                    }
                }
            });
        });
        if (action.type === 'job.cancel') active.get(action.jobId)?.abort();
        schedule();
        return action.type === 'model.editVersion' && action.resultOnly === true ? { result: response.result } : response;
    }

    if (storage.jobs.some(({ status }) => status === 'running')) {
        await commit((draft) => {
            for (const job of draft.jobs.filter(({ status }) => status === 'running')) job.status = 'queued';
        });
    }
    schedule();

    function library() {
        const items = storage.project.assets.map((asset) => {
            const mime = asset.mime || 'application/octet-stream';
            const mediaKind = mime.split('/')[0];
            const kind = ['image', 'video', 'audio', 'text'].includes(mediaKind) ? mediaKind
                : (/\.(glb|gltf|obj|fbx|stl|usdz|3mf)$/i.test(asset.name) || mime.startsWith('model/')) ? 'model3d' : 'file';
            return { ...asset, kind, url: asset.url ?? `/api/resources/${asset.resourceId ?? asset.id}` };
        });
        for (const asset of storage.project.assets) for (const p of Array.isArray(asset.metadata?.motionParts) ? asset.metadata.motionParts : []) {
            if (!p?.info || !['skeleton','animation'].includes(p.type)) continue;
            items.push({ id: asset.id + '/' + p.type + '/' + (p.info.clipIndex ?? ''), kind: p.type, name:p.name, mime:/\.fbx$/i.test(asset.name) ? 'model/fbx' : asset.mime, resourceId:asset.id, url:'/api/resources/' + asset.id, metadata:{rigInfo:p.info} });
        }
        for (const model of storage.project.models) {
            if (!model.instanceId && !model.privateToCanvasNode) items.push({ id: model.id, kind: 'voxel', name: model.name, modelId: model.id, mime: 'model/gltf-binary', url: `/api/models/${model.id}/preview.glb`, createdAt: model.createdAt,
                ...(model.jobId && { metadata: { jobId: model.jobId, operation: 'voxelize', sourceAssetIds: model.sourceAssetIds } }),
            });
        }
        const placedDirectors = new Set(storage.project.boards.flatMap(({ nodes }) => nodes.filter((node) => node.type === 'director-desk').map((node) => node.metadata?.fangjingDirectorId ?? node.id)));
        for (const scene of storage.project.scenes) {
            if (!placedDirectors.has(scene.id)) items.push({ id: scene.id, kind: 'director', name: scene.name, metadata: { fangjingDirectorId: scene.id } });
        }
        return { revision: storage.revision, items };
    }

    function queuePreview(run) {
        const task = previewQueue.then(run);
        previewQueue = task.then(() => {}, () => {});
        return task;
    }

    function previewWorker(workerData, signal) {
        signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
            const worker = new Worker(new URL('./preview-worker.mjs', import.meta.url), {
                workerData, execArgv: [], transferList: workerData.body ? [workerData.body.buffer] : [],
            });
            const abort = () => {
                reject(signal.reason);
                void worker.terminate();
            };
            signal?.addEventListener('abort', abort, { once: true });
            worker.once('message', value => {
                if (value.error) reject(Object.assign(Error(value.error), { status: 400 }));
                else resolve(value);
            });
            worker.once('error', reject);
            worker.once('exit', code => {
                signal?.removeEventListener('abort', abort);
                if (code !== 0) reject(Error('Preview worker exited: ' + code));
            });
        });
    }

    function preview(id) {
        const { project } = lookup(storage.project.models, id, 'Model');
        if (!modelPreviews.has(project)) {
            const task = queuePreview(() => {
                if (providedGeometry) return providedGeometry.exportProject(project, 'glb');
                return previewWorker({ path: join(modelDirectory, modelFiles.get(project) + '.json') });
            });
            modelPreviews.set(project, task);
            task.catch(() => modelPreviews.delete(project));
        }
        return modelPreviews.get(project);
    }

    return {
        events, view, dispatch, library, preview, trackCanvas, summarize,
        previewDraft: (body, signal) => queuePreview(() => previewWorker({ body }, signal)),
        resource,
        previewRevision: id => modelFiles.get(lookup(storage.project.models, id, 'Model').project),
        model: (id) => lookup(storage.project.models, id, 'Model'),
        document: (id) => lookup(storage.project.documents, id, 'Document'),
        director: (id) => lookup(storage.project.directorProjects ?? [], id, 'Director project'),
        documents: () => storage.project.documents.map(({ content, ...doc }) => doc),
        async notify() {
            events.emit('change', await view());
        },
        stop() {
            stopped = true;
            for (const controller of active.values()) controller.abort();
        },
    };
}
