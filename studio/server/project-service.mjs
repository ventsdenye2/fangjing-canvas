import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { actionTypes, fail, lookup, reduceProject, required } from './actions.mjs';
import { composeScene } from '../scene-operations.mjs';
import { prepareTripoAnimation } from '../tripo.mjs';
import { bambuLink, sendBlenderAssets } from './native-assets.mjs';

const timestamp = () => new Date().toISOString();
const assetMimes = { '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.obj': 'model/obj', '.fbx': 'model/fbx', '.stl': 'model/stl', '.3mf': 'model/3mf', '.vxlproj': 'application/x-voxel-project', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.txt': 'text/plain', '.md': 'text/markdown', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
import { reflectScenes, applyDirector, attachVoxel, normalizeExport } from '../geometry/director-links.mjs';
const projectActionTypes = actionTypes.filter((type) => /^(project|scene|selection|document|board)\.|^model\.(paint|region|scope)$/.test(type) && type !== 'scene.export');

async function configured(dataDir) {
    const settings = await readFile(join(dataDir, 'tripo.private.json'), 'utf8').then(JSON.parse, () => null);
    return Boolean(settings?.keys?.[settings.region]);
}

function workerVoxelize(input, signal, progress) {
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

function attachGeneratedAsset(project, input, kind, asset, text) {
    const board = project.boards.find(({ id }) => id === input.boardId);
    if (!board) return null;
    const from = board.nodes.find(({ id }) => id === input.nodeId);
    if (!from) return null;
    const metadata = { ...from.metadata, generatedAssetIds: [...new Set([...(from.metadata?.generatedAssetIds ?? []), asset.id])] };
    if (input.operation === 'animations/rig-check') {
        const { riggable, rigType, taskId } = asset.metadata;
        metadata.tripoRigCheck = { riggable, rigType, taskId };
    } else if (from.type === kind) {
        Object.assign(metadata, {
            content: text ?? asset.url, storageKey: undefined, mimeType: asset.mime, bytes: asset.size,
            status: 'success', generationMode: kind, resourceId: asset.id,
            ...(input.prompt !== undefined && { prompt: input.prompt }),
            ...asset.metadata?.taskId && { model3dSourceTaskId: asset.metadata.taskId },
            ...asset.metadata?.model3dTaskKind && { model3dTaskKind: asset.metadata.model3dTaskKind },
            ...asset.metadata?.rigType && { model3dRigType: asset.metadata.rigType },
        });
    }
    reduceProject(project, { type: 'board.node.upsert', boardId: board.id, node: { ...from, metadata } });
    return from.id;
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
    let storage;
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

    async function view({ summary = false } = {}) {
        const { project, jobs, versions, revision, undo, redo } = storage;
        const tripoConfigured = typeof providedTripo?.configured === 'function'
            ? await providedTripo.configured({ dataDir: directory })
            : await configured(directory).catch(() => false);
        const publicProject = summary ? { ...project, models: project.models.map(({ project: modelProject, ...model }) => {
            const { assets, sources, ...details } = modelProject;
            return { ...model, project: { ...details, assets: assets.map(({ cells, ...asset }) => {
                if (!cellCounts.has(cells)) cellCounts.set(cells, Object.keys(cells).length);
                return { ...asset, cellCount: cellCounts.get(cells) };
            }) } };
        }) } : project;
        return {
            revision, project: publicProject, jobs: jobs.map(({ input, ...job }) => job),
            versions: versions.map(({ project, ...version }) => version),
            canUndo: Boolean(undo.length), canRedo: Boolean(redo.length), setup: { tripoConfigured },
        };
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

    function changeProject(draft, callback) {
        draft.undo.push(draft.project);
        const { models, ...project } = draft.project;
        draft.project = { ...structuredClone(project), models: models.map(({ project, ...model }) => ({ ...structuredClone(model), project })) };
        draft.redo = [];
        return callback(draft.project);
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

    function enqueue(draft, kind, input, { taskId, requestId } = {}) {
        if (requestId !== undefined) {
            required(requestId, 'request ID');
            const existing = draft.jobs.find((job) => job.kind === kind && job.requestId === requestId);
            if (existing) return { jobId: existing.id };
        }
        const job = { id: randomUUID(), kind, input, taskId, requestId, status: 'queued', progress: 0, createdAt: timestamp(), updatedAt: timestamp() };
        draft.jobs.push(job);
        return { jobId: job.id };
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
                    const model = changeProject(draft, (project) => {
                        const model = addModel(project, result.project, input.name, id);
                        const director = project.directorProjects?.find(d => d.id === input.directorId);
                        if (director && (!input.objectId || director.project.objects.some(o => o.id === input.objectId))) {
                            attachVoxel(project, { ...input, modelId:model.id, sourceAssetIds:input.assetIds });
                        }
                        return model;
                    });
                    Object.assign(job, { status: 'succeeded', progress: 1, warnings: result.warnings ?? [], modelId: model.id, result: { modelId: model.id } });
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
                for (const file of outputs) resources.push(await saveResource(draft, file));
                const nodeIds = changeProject(draft, (project) => resources.map((resource, index) => {
                    const output = outputs[index];
                    const asset = addAsset(project, resource, output.metadata);
                    const modelArtifact = !output.metadata?.model3dTaskKind || ['model/gltf-binary', 'application/x-fbx'].includes(output.mime);
                    const nodeType = kind === 'tripo' ? (modelArtifact ? 'model3d' : 'file') : input.kind;
                    const text = nodeType === 'text' ? Buffer.from(output.bytes).toString('utf8') : undefined;
                    return attachGeneratedAsset(project, input, nodeType, asset, text);
                }).filter(Boolean));
                const assetIds = resources.map(({ id }) => id);
                const resultMetadata = input.operation === 'animations/rig-check'
                    ? { riggable: outputs[0].metadata.riggable, rigType: outputs[0].metadata.rigType }
                    : {};
                Object.assign(job, { status: 'succeeded', progress: 1, assetIds, nodeIds, result: { assetIds, nodeIds, ...resultMetadata } });
            });
        } catch (error) {
            await jobUpdate(id, (job) => Object.assign(job, { status: 'failed', error: error.message || String(error) }));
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
        return { ...lookup(storage.resources, id, 'Resource'), path: join(resourceDirectory, id) };
    }

    async function dispatch(action, { origin } = {}) {
        if (!actionTypes.includes(action?.type)) fail('Unknown action');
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
                if (projectActionTypes.includes(action.type)) return changeProject(draft, (project) => {
                    const result = reduceProject(project, action);
                    if (action.type.startsWith('scene.') || action.instanceId) reflectScenes(project);
                    return result;
                });
                switch (action.type) {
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
                        const { assetIds, name, resolution, mode } = action;
                        if (!Array.isArray(assetIds) || !assetIds.length) fail('Expected source asset IDs');
                        assetIds.forEach((id) => lookup(draft.project.assets, id, 'Source asset'));
                        if (![32, 64, 128, 256, 512].includes(resolution) || !['shell', 'solid'].includes(mode)) fail('Invalid voxel resolution or mode');
                        const { directorId, objectId } = action;
                        if (objectId || directorId) {
                            const director = lookup(draft.project.directorProjects ?? [], directorId, 'Director');
                            if (objectId) lookup(director.project.objects, objectId, 'Director object');
                        }
                        return enqueue(draft, 'voxel', { assetIds, name, resolution, mode, directorId, objectId });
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
                        return enqueue(draft, 'tripo', { ...options, prompt, assetId, views: directions, assetIds: ids }, { requestId });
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
                        return { jobId: job.id };
                    }
                    case 'job.retry': {
                        const job = lookup(draft.jobs, action.jobId, 'Job');
                        if (!['failed', 'cancelled'].includes(job.status)) fail('Only failed or cancelled jobs can be retried', 409);
                        if (job.submissionStarted && !job.taskId) fail('Tripo submission outcome is unknown. Check the provider before submitting again.', 409);
                        return enqueue(draft, job.kind, job.input, { taskId: job.taskId });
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
                        return { id: version.id };
                    }
                }
            });
        });
        if (action.type === 'job.cancel') active.get(action.jobId)?.abort();
        schedule();
        return response;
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
        for (const model of storage.project.models) {
            if (!model.instanceId) items.push({ id: model.id, kind: 'voxel', name: model.name, modelId: model.id, mime: 'model/gltf-binary', url: `/api/models/${model.id}/preview.glb`, createdAt: model.createdAt });
        }
        const placedDirectors = new Set(storage.project.boards.flatMap(({ nodes }) => nodes.filter((node) => node.type === 'director-desk').map((node) => node.metadata?.fangjingDirectorId ?? node.id)));
        for (const scene of storage.project.scenes) {
            if (!placedDirectors.has(scene.id)) items.push({ id: scene.id, kind: 'director', name: scene.name, metadata: { fangjingDirectorId: scene.id } });
        }
        return { revision: storage.revision, items };
    }

    function preview(id) {
        const { project } = lookup(storage.project.models, id, 'Model');
        if (!modelPreviews.has(project)) {
            const task = Promise.resolve(geometry()).then((engine) => engine.exportProject(project, 'glb'));
            modelPreviews.set(project, task);
            task.catch(() => modelPreviews.delete(project));
        }
        return modelPreviews.get(project);
    }

    return {
        events, view, dispatch, library, preview,
        resource,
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
