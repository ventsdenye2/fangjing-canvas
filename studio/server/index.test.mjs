import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createStudioServer } from './index.mjs';
import { exportProject, readProject } from '../geometry/index.mjs';

const triangleObj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';

test('studio shares live state, stores assets, edits instances independently, and survives restart', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'fangjing-service-'));
    const webDir = join(dataDir, 'web');
    await mkdir(join(webDir, 'director-desk'), { recursive: true });
    await writeFile(join(webDir, 'index.html'), 'Dashboard');
    await writeFile(join(webDir, 'director-desk', 'index.html'), 'Director');
    let ambiguousSubmissions = 0;
    let knownSubmissions = 0;
    const tripo = { async runTripo(input, { progress, onSubmit, onTaskId }) {
        if (input.prompt === 'Ambiguous') {
            ambiguousSubmissions += 1;
            await onSubmit();
            throw Error('Connection lost after POST');
        }
        if (input.prompt === 'Known' && !input.taskId) {
            knownSubmissions += 1;
            await onSubmit();
            await onTaskId('known-task');
            throw Error('Connection lost polling known task');
        }
        if (input.prompt === 'Known') {
            assert.equal(input.taskId, 'known-task');
            return { name: 'known.glb', bytes: Buffer.from('fake model') };
        }
        assert.equal(input.prompt, 'A test object');
        assert.equal(input.files.length, 0);
        await onSubmit();
        await onTaskId('fake-tripo-task');
        await progress(50);
        return { name: 'remote.glb', bytes: Buffer.from('fake model'), mime: 'model/gltf-binary' };
    } };
    let server;
    let base;
    async function start() {
        server = await createStudioServer({ dataDir, webDir, tripo });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        base = `http://127.0.0.1:${server.address().port}`;
    }
    async function action(type, args = {}, status = 200) {
        const response = await fetch(`${base}/api/actions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, ...args }),
        });
        const payload = await response.json();
        assert.equal(response.status, status, JSON.stringify(payload.error));
        return status === 200 ? payload.result : payload;
    }
    const state = async () => (await fetch(`${base}/api/state`)).json();
    async function job(id) {
        for (let i = 0; i < 200; i++) {
            const job = (await state()).jobs.find((entry) => entry.id === id);
            if (!['queued', 'running'].includes(job.status)) return job;
            await delay(20);
        }
        assert.fail('Job did not finish');
    }

    try {
        await start();
        assert.equal(await (await fetch(`${base}/dashboard`)).text(), 'Dashboard');
        assert.equal(await (await fetch(`${base}/director-desk/`)).text(), 'Director');
        const crossOrigin = await fetch(`${base}/api/actions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://invalid.example' }, body: '{}',
        });
        assert.equal(crossOrigin.status, 403);
        const sse = await fetch(`${base}/api/events`);
        const stream = sse.body.getReader();
        assert.match(Buffer.from((await stream.read()).value).toString(), /event: change/);
        await action('project.rename', { name: 'Shared project' });
        assert.match(Buffer.from((await stream.read()).value).toString(), /Shared project/);
        await stream.cancel();

        await action('asset.import', { files: [{ name: 'invalid.obj', data: 'A==' }] }, 400);
        await action('asset.import', { files: [{ name: 'invalid.vxlproj', data: Buffer.from('Not a voxel archive').toString('base64') }] }, 400);
        assert.deepEqual((await state()).project.assets, []);

        const { assetIds } = await action('asset.import', { files: [{ name: 'triangle.obj', data: Buffer.from(triangleObj).toString('base64') }] });
        assert.equal(await (await fetch(`${base}/api/resources/${assetIds[0]}`)).text(), triangleObj);
        const migrationFile = { name: 'Legacy text.txt', data: Buffer.from('legacy content').toString('base64'), identity: 'browser:asset:legacy' };
        const legacy = await action('asset.import', { files: [migrationFile] });
        assert.deepEqual(await action('asset.import', { files: [migrationFile] }), legacy);
        const equivalent = await action('asset.import', { files: [{ ...migrationFile, name: 'Canvas node.txt', identity: 'browser:node:board:node:legacy' }] });
        assert.deepEqual(equivalent, legacy);
        const migrated = (await (await fetch(`${base}/api/library`)).json()).items.find(({ id }) => id === legacy.assetIds[0]);
        assert.deepEqual(migrated.metadata.identities, ['browser:asset:legacy', 'browser:node:board:node:legacy']);
        await action('native.blender.import', { resourceIds: ['unknown'] }, 404);
        await action('native.bambu.open', { resourceId: assetIds[0] }, 400);
        const bambuImport = await action('asset.import', { files: [{ name: '打印.3mf', data: Buffer.from('3mf fixture').toString('base64') }] });
        const bambu = await action('native.bambu.open', { resourceId: bambuImport.assetIds[0] });
        assert.equal(bambu.openUrl, `bambustudio://open?file=${encodeURIComponent(bambu.url)}`);
        const bambuFile = await fetch(bambu.url);
        assert.equal(bambuFile.headers.get('content-type'), 'model/3mf');
        assert.equal(await bambuFile.text(), '3mf fixture');
        await action('asset.rename', { assetId: bambuImport.assetIds[0], name: '新打印名' });
        assert.equal(await (await fetch(bambu.url)).text(), '3mf fixture');
        const voxelJob = await job((await action('voxel.submit', { assetIds, mode: 'shell', resolution: 32 })).jobId);
        assert.equal(voxelJob.status, 'succeeded', voxelJob.error);
        const compact = await fetch(base + '/api/actions?summary=1', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'selection.set', selection: null }),
        }).then(r => r.json());
        const summaryModel = compact.state.project.models.find(m => m.id === voxelJob.modelId);
        assert.ok(summaryModel.project.assets[0].cellCount > 0);
        assert.ok(!('cells' in summaryModel.project.assets[0]) && !('sources' in summaryModel.project));
        const eventsController = new AbortController();
        try {
            const stream = await fetch(base + '/api/events?summary=1', { signal: eventsController.signal });
            const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
            let frame = '';
            while (!frame.includes('\n\n')) frame += (await reader.read()).value;
            const data = JSON.parse(frame.split('\n').find(line => line.startsWith('data: ')).slice(6));
            assert.deepEqual(data.project.models, compact.state.project.models);
        } finally { eventsController.abort(); }
        const board = await action('board.create', { name: 'Graph' });
        const sourceNode = { id: 'a', type: 'text', title: 'Original prompt', metadata: { content: 'A test object' } };
        await action('board.node.upsert', { boardId: board.id, node: sourceNode });
        const submitted = await action('tripo.submit', { name: '远古木门', prompt: 'A test object', boardId: board.id, nodeId: 'a' });
        const tripoJob = await job(submitted.jobId);
        assert.equal(tripoJob.status, 'succeeded', tripoJob.error);
        assert.equal(tripoJob.taskId, 'fake-tripo-task');
        const graph = (await state()).project.boards[0];
        assert.equal(graph.nodes.length, 2);
        assert.deepEqual(graph.nodes[0], sourceNode);
        const output = graph.nodes[1];
        assert.equal(output.id, submitted.resultNodeId);
        assert.equal(output.metadata.content, `/api/resources/${tripoJob.assetIds[0]}`);
        assert.equal(output.metadata.workflow.status, 'succeeded');
        assert.equal(output.title, '远古木门');
        assert.equal(tripoJob.name, '远古木门');
        assert.deepEqual(tripoJob.nodeIds, [output.id]);
        assert.deepEqual(graph.edges.map(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId]), [['a', output.id]]);
        const generatedId = tripoJob.assetIds[0];
        const generatedUrl = `${base}/api/resources/${generatedId}`;
        assert.match((await fetch(generatedUrl)).headers.get('content-disposition'), new RegExp(`${encodeURIComponent('远古木门')}.glb$`));
        const custom = await action('board.create', { name: 'Custom labels' });
        await action('board.node.upsert', { boardId: custom.id, node: { id: 'custom', type: 'model3d', title: '关卡入口部件', metadata: { resourceId: generatedId } } });
        const renamed = await action('asset.rename', { assetId: generatedId, name: '复古木门.fbx' });
        assert.deepEqual(renamed, { assetId: generatedId, name: '复古木门.glb', nodeIds: [output.id] });
        const renamedState = await state();
        assert.equal(renamedState.project.boards[0].nodes[1].title, '复古木门');
        assert.equal(renamedState.project.boards[1].nodes[0].title, '关卡入口部件');
        const header = await fetch(generatedUrl);
        assert.equal(await header.text(), 'fake model');
        assert.match(header.headers.get('content-disposition'), new RegExp(`${encodeURIComponent('复古木门')}.glb$`));
        await action('history.undo');
        assert.equal((await state()).project.assets.find(({ id }) => id === generatedId).name, '远古木门.glb');
        await action('history.redo');
        assert.equal((await state()).project.assets.find(({ id }) => id === generatedId).name, '复古木门.glb');
        await action('board.node.upsert', { boardId: board.id, node: { id: 'new-remote', type: 'text' } });
        const merged = await action('board.patch', { boardId: board.id, nodes: { upsert: [{ ...renamedState.project.boards[0].nodes[1], title: 'Retitled' }] } });
        assert.ok(merged.nodes.some(({ id }) => id === 'new-remote'));

        const ambiguous = await action('tripo.submit', { prompt: 'Ambiguous', requestId: 'submission-a' });
        assert.equal((await job(ambiguous.jobId)).status, 'failed');
        const deduplicated = await action('tripo.submit', { prompt: 'Ambiguous', requestId: 'submission-a' });
        assert.deepEqual(deduplicated, ambiguous);
        await action('job.retry', ambiguous, 409);
        assert.equal(ambiguousSubmissions, 1);
        const known = await action('tripo.submit', { prompt: 'Known' });
        assert.equal((await job(known.jobId)).status, 'failed');
        const retried = await action('job.retry', known);
        const fallback = await job(retried.jobId);
        assert.equal(fallback.status, 'succeeded');
        assert.equal((await state()).project.assets.find(({ id }) => id === fallback.assetIds[0]).name, 'Known.glb');
        assert.equal(knownSubmissions, 1);

        const modelId = voxelJob.modelId;
        const prefab = (await state()).project.models[0];
        const sharedModel = (await (await fetch(`${base}/api/library`)).json()).items.find((item) => item.modelId === modelId);
        assert.equal(sharedModel.kind, 'voxel');
        const preview = await fetch(base + sharedModel.url);
        assert.equal(preview.headers.get('content-type'), 'model/gltf-binary');
        assert.equal(Buffer.from(await preview.arrayBuffer()).subarray(0, 4).toString(), 'glTF');
        const cachedPreview = await fetch(base + sharedModel.url, { headers: { 'If-None-Match': preview.headers.get('etag') } });
        assert.equal(cachedPreview.status, 304);
        const modelFiles = await readdir(join(dataDir, 'models'));
        assert.equal(modelFiles.length, 1);
        assert.doesNotMatch(await readFile(join(dataDir, 'studio.json'), 'utf8'), /"cells"/);
        const summary = await (await fetch(`${base}/api/state?summary=1`)).json();
        assert.equal(summary.project.models[0].project.assets[0].cellCount, Object.keys(prefab.project.assets[0].cells).length);
        assert.equal(summary.project.models[0].project.assets[0].cells, undefined);
        await action('model.paint', { modelId, edits: [{ x: 1000, y: 0, z: 0, color: '#ff0000' }] }, 400);
        assert.deepEqual((await state()).project.models[0], prefab);
        const scene = await action('scene.create', { name: 'Room' });
        const oldDirector = (await (await fetch(`${base}/api/library`)).json()).items.find((item) => item.kind === 'director');
        assert.equal(oldDirector.metadata.fangjingDirectorId, scene.id);
        await action('board.node.upsert', { boardId: board.id, node: { id: 'director-node', type: 'director-desk', metadata: { fangjingDirectorId: scene.id } } });
        assert.ok(!(await (await fetch(`${base}/api/library`)).json()).items.some((item) => item.kind === 'director'));
        const instance = await action('scene.place', { sceneId: scene.id, modelId, position: [10, 0, 0] });
        const original = await action('version.save', { name: 'Before edit' });
        assert.deepEqual(await readdir(join(dataDir, 'models')), modelFiles);
        const edited = await action('model.paint', { modelId, sceneId: scene.id, instanceId: instance.id, edits: [{ x: -1, y: 0, z: 0, color: '#ff0000' }] });
        const { models, scenes } = (await state()).project;
        assert.notEqual(edited.modelId, modelId);
        assert.deepEqual(models[0], prefab);
        assert.equal(models[1].project.assets[0].cells['0,0,0'], '#ff0000');
        assert.equal(scenes[0].instances[0].modelId, edited.modelId);
        const exported = await action('scene.export', { sceneId: scene.id, format: 'vxlproj' });
        const archiveResponse = await fetch(base + exported.url);
        const archive = Buffer.from(await archiveResponse.arrayBuffer());
        const composed = readProject(archive);
        assert.deepEqual(composed.nodes[0].position, [10, 0, 0]);
        assert.equal(composed.nodes[1].parentId, composed.nodes[0].id);
        const imported = await action('asset.import', { files: [{ name: exported.name, data: archive.toString('base64') }] });
        assert.equal(imported.modelIds.length, 1);

        const region = await action('model.region', {
            modelId: edited.modelId, operation: 'delete', bounds: { min: [0, 0, 0], max: [0, 0, 0] },
        });
        assert.equal(region.count, 1);
        assert.equal((await state()).project.models[1].project.assets[0].cells['0,0,0'], undefined);

        await action('version.restore', { id: original.id });
        assert.equal((await state()).project.models.length, 1);
        await action('history.undo');
        assert.equal((await state()).project.models.length, 3);
        const doc = await action('document.save', { title: 'Workflow', content: '# Notes' });
        await new Promise((resolve) => server.close(resolve));
        await start();
        await action('job.retry', ambiguous, 409);
        const persisted = await state();
        assert.equal(persisted.project.name, 'Shared project');
        assert.equal(persisted.project.models.length, 3);
        assert.equal(persisted.project.boards[0].nodes[0].id, 'a');
        assert.equal((await (await fetch(`${base}/api/docs/${doc.id}`)).json()).content, '# Notes');
    } finally {
        if (server?.listening) await new Promise((resolve) => server.close(resolve));
        await rm(dataDir, { recursive: true, force: true });
    }
});

test('workflow nodes reserve graph positions and reflect cancellation, failure, retry and voxel output', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'fangjing-workflow-'));
    let releaseFirst;
    const hold = new Promise((resolve) => { releaseFirst = resolve; });
    let attempts = 0;
    const geometry = {
        async voxelize({ name, files }) {
            assert.deepEqual(files.map((file) => file.name), ['model.obj', 'model.mtl', 'diffuse.png']);
            if (name === 'First') await hold;
            if (name === 'Second' && ++attempts === 1) throw Error('Conversion fixture failed');
            return { project: { id: name, name, schemaVersion: 1, assets: [], nodes: [], sources: [] }, warnings: [] };
        },
        async exportProject(_project, format) {
            assert.equal(format, 'glb');
            return Buffer.from('glTFpreview');
        },
    };
    const server = await createStudioServer({ dataDir, geometry });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const boardId = 'workflow-board';
    const state = async () => (await fetch(`${base}/api/state`)).json();
    const graph = async () => (await state()).project.boards[0];
    async function action(type, args = {}) {
        const response = await fetch(`${base}/api/actions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, ...args }),
        });
        const payload = await response.json();
        assert.equal(response.status, 200, payload.error);
        return payload;
    }
    async function finished(jobId) {
        for (let i = 0; i < 200; i++) {
            const job = (await state()).jobs.find(({ id }) => id === jobId);
            if (!['queued', 'running'].includes(job.status)) return job;
            await delay(10);
        }
        assert.fail('Workflow job stalled');
    }
    try {
        const prompt = { id: 'sentinel', type: 'text', title: 'User content', position: { x: 0, y: 0 }, width: 310, height: 240, metadata: { content: 'Keep this' } };
        await action('board.node.upsert', { boardId, ifMissing: true, boardName: 'Workflow board', node: prompt });
        await action('board.node.upsert', { boardId, ifMissing: true, node: { ...prompt, title: 'Stale title' } });
        assert.deepEqual((await graph()).nodes[0], prompt);
        const files = ['model.obj', 'model.mtl', 'diffuse.png'].map((name) => ({ name, data: Buffer.from(name).toString('base64') }));
        const { result: { assetIds } } = await action('asset.import', { files });
        const fields = { boardId, assetIds, resolution: 32, mode: 'shell' };
        const { result: first, state: queued } = await action('voxel.submit', { ...fields, name: 'First', requestId: 'first' });
        const { result: duplicate } = await action('voxel.submit', { ...fields, name: 'First', requestId: 'first' });
        assert.deepEqual(duplicate, first);
        const pending = queued.project.boards[0].nodes.find(({ id }) => id === first.resultNodeId);
        assert.equal(pending.title, '转为体素 · First');
        assert.equal(pending.metadata.status, 'loading');
        assert.equal(pending.metadata.workflow.operation, 'voxelize');
        const source = queued.project.boards[0].nodes.find(({ id }) => id === first.sourceNodeId);
        assert.equal(source.type, 'model3d');
        assert.equal(source.metadata.resourceId, assetIds[0]);
        assert.equal(queued.project.boards[0].nodes.length, 3);

        const { result: second } = await action('voxel.submit', { ...fields, name: 'Second', requestId: 'second' });
        assert.equal(second.sourceNodeId, source.id);
        const secondPending = (await graph()).nodes.find(({ id }) => id === second.resultNodeId);
        assert.ok(secondPending.position.y >= pending.position.y + pending.height);
        await action('job.cancel', { jobId: second.jobId });
        assert.equal((await graph()).nodes.find(({ id }) => id === second.resultNodeId).metadata.workflow.status, 'cancelled');
        const { result: retry } = await action('job.retry', { jobId: second.jobId });
        assert.equal(retry.resultNodeId, second.resultNodeId);
        assert.deepEqual((await action('job.retry', { jobId: second.jobId })).result, retry);
        releaseFirst();
        assert.equal((await finished(first.jobId)).status, 'succeeded');
        assert.equal((await finished(retry.jobId)).status, 'failed');
        const failed = (await graph()).nodes.find(({ id }) => id === second.resultNodeId);
        assert.equal(failed.metadata.status, 'error');
        assert.match(failed.metadata.errorDetails, /fixture failed/);
        const { result: last } = await action('job.retry', { jobId: retry.jobId });
        assert.equal(last.resultNodeId, second.resultNodeId);
        const success = await finished(last.jobId);
        assert.equal(success.status, 'succeeded');
        const done = (await graph()).nodes.find(({ id }) => id === last.resultNodeId);
        assert.equal(done.metadata.fangjingModelId, success.modelId);
        assert.equal(done.metadata.content, `/api/models/${success.modelId}/preview.glb`);
        assert.equal(await (await fetch(base + done.metadata.content)).text(), 'glTFpreview');
        assert.deepEqual((await graph()).nodes.find(({ id }) => id === source.id), source);
        assert.deepEqual((await graph()).edges.map(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId]), [[source.id, first.resultNodeId], [source.id, last.resultNodeId]]);

        await action('history.undo');
        assert.ok(!(await graph()).nodes.some(({ id }) => id === last.resultNodeId));
        await action('history.redo');
        assert.ok((await graph()).nodes.some(({ id }) => id === last.resultNodeId));
    } finally {
        releaseFirst();
        await new Promise((resolve) => server.close(resolve));
        await rm(dataDir, { recursive: true, force: true });
    }
});

test('staged voxel saves apply atomically and isolate canvas, model and library versions', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'fangjing-voxel-version-'));
    const server = await createStudioServer({ dataDir });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const read = async (path) => (await fetch(base + path)).json();
    async function action(type, fields = {}, status = 200) {
        const response = await fetch(`${base}/api/actions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, ...fields }),
        });
        const body = await response.json();
        assert.equal(response.status, status, body.error);
        return body;
    }
    const transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], visible: true, locked: false, tags: [] };
    const original = {
        schemaVersion: 1, id: 'original', name: 'Original', updatedAt: '2026-01-01T00:00:00.000Z', sources: [],
        assets: [{ id: 'mesh', name: 'Mesh', origin: [0, 0, 0], dimensions: [2, 1, 1], voxelSize: 1, cells: { '0,0,0': '#ffffff' } }],
        nodes: [
            { ...transform, id: 'first-part', name: 'First', kind: 'mesh', assetId: 'mesh' },
            { ...transform, id: 'second-part', name: 'Second', kind: 'mesh', assetId: 'mesh' },
        ],
    };
    try {
        const archive = await exportProject(original, 'vxlproj');
        const { result: { modelIds: [modelId] } } = await action('asset.import', { files: [{ name: 'original.vxlproj', data: Buffer.from(archive).toString('base64') }] });
        const { result: board } = await action('board.create', { name: 'Version test' });
        const boardNode = (id, title, x) => ({ id, title, type: 'model3d', position: { x, y: 0 }, width: 320, height: 240,
            metadata: { fangjingModelId: modelId, content: `/api/models/${modelId}/preview.glb` } });
        const left = boardNode('left', 'User label', 0);
        const right = boardNode('right', 'Other preview', 410);
        await action('board.node.upsert', { boardId: board.id, node: left });
        await action('board.node.upsert', { boardId: board.id, node: right });
        const source = (await read(`/api/models/${modelId}`)).project;
        const starting = { boardId: board.id, nodeId: left.id, modelId, expectedModelUpdatedAt: source.updatedAt };
        const edits = [
            { nodeId: 'first-part', x: -1, y: 0, z: 0, color: '#ff0000' },
            { nodeId: 'first-part', x: 0, y: 0, z: 0, color: '#ff2200' },
            { nodeId: 'second-part', x: 0, y: 0, z: 0, color: '#0000ff' },
        ];
        const current = await action('model.editVersion', { ...starting, mode: 'current', edits, resultOnly: true });
        assert.equal(current.state, undefined);
        const fork = current.result;
        assert.equal(fork.nodeId, left.id);
        assert.equal(fork.count, 3);
        assert.notEqual(fork.modelId, modelId);
        const stored = (await read(`/api/models/${fork.modelId}`)).project;
        const first = stored.assets.find(({ id }) => id === stored.nodes[0].assetId);
        const second = stored.assets.find(({ id }) => id === stored.nodes[1].assetId);
        assert.deepEqual(first.origin, [-1, 0, 0]);
        assert.deepEqual(first.cells, { '0,0,0': '#ff0000', '1,0,0': '#ff2200' });
        assert.deepEqual(second.cells, { '0,0,0': '#0000ff' });
        assert.deepEqual((await read(`/api/models/${modelId}`)).project, source);
        const afterCurrent = await read(`/api/boards/${board.id}`);
        assert.equal(afterCurrent.nodes[0].title, left.title);
        assert.equal(afterCurrent.nodes[0].metadata.fangjingModelId, fork.modelId);
        assert.deepEqual(afterCurrent.nodes[1], right);
        assert.ok(!(await read('/api/library')).items.some(({ id }) => id === fork.modelId));

        await action('model.editVersion', { ...starting, mode: 'current', edits }, 409);
        await action('model.editVersion', { ...starting, nodeId: right.id, expectedModelUpdatedAt: 'stale', mode: 'current', edits }, 409);
        const beforeRejected = (await read('/api/state')).revision;
        const next = { ...starting, modelId: fork.modelId, expectedModelUpdatedAt: fork.updatedAt, mode: 'new', name: 'Extracted version' };
        await action('model.editVersion', { ...next, editedProject: stored, edits }, 400);
        await action('model.editVersion', { ...next, editedProject: { ...stored, nodes: [{ ...stored.nodes[0], parentId: 'missing' }] } }, 400);
        assert.equal((await read('/api/state')).revision, beforeRejected);

        const editedProject = structuredClone(stored);
        editedProject.palette = ['#aabbcc'];
        editedProject.nodes.push({ ...transform, id: 'group', name: 'Extracted Section', kind: 'group' });
        editedProject.nodes[0].parentId = 'group';
        editedProject.assets.push({ ...first, id: 'extracted', name: 'Extracted', cells: { '0,0,0': '#aabbcc' } });
        editedProject.nodes.push({ ...transform, id: 'section', name: 'Section', kind: 'mesh', assetId: 'extracted', parentId: 'group' });
        const { result: created } = await action('model.editVersion', { ...next, editedProject });
        assert.equal(created.mode, 'new');
        assert.notEqual(created.nodeId, left.id);
        assert.notEqual(created.modelId, fork.modelId);
        const saved = (await read(`/api/models/${created.modelId}`)).project;
        assert.equal(saved.id, created.modelId);
        assert.deepEqual(saved.palette, ['#aabbcc']);
        assert.equal(saved.nodes.find(({ id }) => id === 'section').parentId, 'group');
        assert.equal(saved.assets.find(({ id }) => id === 'extracted').cells['0,0,0'], '#aabbcc');
        assert.deepEqual((await read(`/api/models/${fork.modelId}`)).project, stored);
        const afterNew = await read(`/api/boards/${board.id}`);
        assert.equal(afterNew.nodes.find(({ id }) => id === created.nodeId).title, next.name);
        assert.deepEqual(afterNew.edges.map(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId]), [[left.id, created.nodeId]]);
        assert.ok((await read('/api/library')).items.some(({ id, name }) => id === created.modelId && name === next.name));

        await action('history.undo');
        assert.deepEqual((await read(`/api/boards/${board.id}`)).nodes, afterCurrent.nodes);
        await action('history.undo');
        assert.deepEqual((await read(`/api/boards/${board.id}`)).nodes, [left, right]);

        const {result:{assetIds:[motionFile]}} = await action('asset.import',{files:[{name:'motion.fbx',data:Buffer.from('test-file').toString('base64')}]});
        const info = { joints:['Root'], parents:[-1] };
        const parts = [{type:'skeleton',name:'Skeleton',info},{type:'animation',name:'Wave',info:{...info,clipIndex:0,duration:1}}];
        await action('asset.motionParts',{assetId:motionFile,parts});
        await action('asset.motionParts',{assetId:motionFile,parts});
        const assets=(await read('/api/library')).items.filter(i=>i.resourceId===motionFile && ['skeleton','animation'].includes(i.kind));
        assert.equal(assets.length,2);
        for (const p of parts) await action('board.node.upsert',{boardId:board.id,node:{id:p.type,type:p.type,title:p.name,metadata:{resourceId:motionFile,rigInfo:p.info}}});
        const rigged=structuredClone(source);
        rigged.assets[0].rig={joints:[{name:'Root',parent:-1,position:[0,0,0],rotation:[0,0,0,1],scale:[1,1,1]}],clips:[]};
        rigged.assets[0].owners={'0,0,0':0};
        const motion={inputs:[{id:'skeleton',kind:'skeleton'}],expectedEdges:[]};
        await action('model.editVersion',{...starting,editedProject:rigged,mode:'current',motion:{...motion,expectedEdges:['skeleton/stale']}},409);
        await action('model.editVersion',{...starting,editedProject:rigged,mode:'current',motion});
        const boundBoard=await read(`/api/boards/${board.id}`);
        assert.deepEqual(boundBoard.edges.map(e=>[e.fromNodeId,e.toNodeId,e.kind]),[['skeleton',left.id,'skeleton']]);
        assert.deepEqual(boundBoard.nodes.find(n=>n.id===left.id).metadata.rigInputs,['skeleton/skeleton']);
        assert.equal(boundBoard.nodes.find(n=>n.id===right.id).metadata.fangjingModelId,modelId);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await rm(dataDir, { recursive: true, force: true });
    }
});
