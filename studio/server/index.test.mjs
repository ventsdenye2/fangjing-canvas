import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createStudioServer } from './index.mjs';
import { readProject } from '../geometry/index.mjs';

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
        const voxelJob = await job((await action('voxel.submit', { assetIds, mode: 'shell', resolution: 32 })).jobId);
        assert.equal(voxelJob.status, 'succeeded', voxelJob.error);
        const board = await action('board.create', { name: 'Graph' });
        await action('board.node.upsert', { boardId: board.id, node: { id: 'a', type: 'model3d', metadata: { status: 'loading' } } });
        const tripoJob = await job((await action('tripo.submit', { prompt: 'A test object', boardId: board.id, nodeId: 'a' })).jobId);
        assert.equal(tripoJob.status, 'succeeded', tripoJob.error);
        assert.equal(tripoJob.taskId, 'fake-tripo-task');
        const graph = (await state()).project.boards[0];
        assert.equal(graph.nodes.length, 1);
        assert.equal(graph.nodes[0].metadata.content, `/api/resources/${tripoJob.assetIds[0]}`);
        assert.deepEqual(tripoJob.nodeIds, ['a']);
        assert.deepEqual(graph.edges, []);
        await action('board.node.upsert', { boardId: board.id, node: { id: 'new-remote', type: 'text' } });
        const merged = await action('board.patch', { boardId: board.id, nodes: { upsert: [{ ...graph.nodes[0], title: 'Retitled' }] } });
        assert.equal(merged.nodes[1].id, 'new-remote');

        const ambiguous = await action('tripo.submit', { prompt: 'Ambiguous', requestId: 'submission-a' });
        assert.equal((await job(ambiguous.jobId)).status, 'failed');
        const deduplicated = await action('tripo.submit', { prompt: 'Ambiguous', requestId: 'submission-a' });
        assert.deepEqual(deduplicated, ambiguous);
        await action('job.retry', ambiguous, 409);
        assert.equal(ambiguousSubmissions, 1);
        const known = await action('tripo.submit', { prompt: 'Known' });
        assert.equal((await job(known.jobId)).status, 'failed');
        const retried = await action('job.retry', known);
        assert.equal((await job(retried.jobId)).status, 'succeeded');
        assert.equal(knownSubmissions, 1);

        const modelId = voxelJob.modelId;
        const prefab = (await state()).project.models[0];
        const sharedModel = (await (await fetch(`${base}/api/library`)).json()).items.find((item) => item.modelId === modelId);
        assert.equal(sharedModel.kind, 'voxel');
        const preview = await fetch(base + sharedModel.url);
        assert.equal(preview.headers.get('content-type'), 'model/gltf-binary');
        assert.equal(Buffer.from(await preview.arrayBuffer()).subarray(0, 4).toString(), 'glTF');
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
