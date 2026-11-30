import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudioServer } from './index.mjs';

test('the embedded editor converts local geometry inside the draft without creating graph nodes or assets', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fj-editor-draft-'));
    const server = await createStudioServer({ dataDir: directory });
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const before = await server.service.view();
        const data = Buffer.from('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n').toString('base64');
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/voxel/editor-convert', {
            method: 'POST', headers: { 'Content-Type':'application/json' },
            body: JSON.stringify({ files:[{ name:'triangle.obj', data }], resolution:32, mode:'shell' }),
        });
        const result = await response.json();
        assert.equal(response.status, 200, result.error);
        assert.ok(Object.keys(result.project.assets[0].cells).length > 0);
        const after = await server.service.view();
        assert.equal(after.revision,before.revision);
        assert.deepEqual(after.project,before.project);
    } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(directory, { recursive:true, force:true });
    }
});

test('agent model jobs stay on the canvas focused at submission across tab changes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fj-canvas-focus-'));
    const finish = Promise.withResolvers();
    const tripo = { async runTripo() {
        await finish.promise;
        return { name: 'result.glb', mime: 'model/gltf-binary', bytes: Buffer.from('fixture') };
    } };
    const server = await createStudioServer({ dataDir: directory, tripo });
    const tabs = [];
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = 'http://127.0.0.1:' + server.address().port;
        async function action(type, fields) {
            return (await server.service.dispatch({ type, ...fields })).result;
        }
        async function openTab(boardId, focusedAt) {
            const tab = new AbortController();
            tabs.push(tab);
            const res = await fetch(base + '/api/events?' + new URLSearchParams({ boardId, focusedAt }), { signal: tab.signal });
            assert.equal(res.status, 200);
            return tab;
        }
        const first = await action('board.create', { name:'First' });
        const second = await action('board.create', { name:'Second' });
        await openTab(first.id, '1');
        const secondTab = await openTab(second.id, '2');
        assert.equal((await server.service.view()).activeBoardId, second.id);
        const job = await action('tripo.submit', { prompt:'Small red boat' });
        secondTab.abort();
        for (let i=0; i<100 && (await server.service.view()).activeBoardId !== first.id; i++) await delay(10);
        assert.equal((await server.service.view()).activeBoardId, first.id);
        finish.resolve();
        let state;
        for (let i=0; i<200; i++) {
            state = await server.service.view();
            if (state.jobs.find(j => j.id === job.jobId)?.status === 'succeeded') break;
            await delay(10);
        }
        const completed = state.jobs.find(j => j.id === job.jobId);
        assert.equal(completed.status, 'succeeded', completed.error);
        assert.equal(state.project.boards.find(b => b.id === first.id).nodes.length, 0);
        const resultBoard = state.project.boards.find(b => b.id === second.id);
        assert.equal(resultBoard.nodes.find(n => n.id === completed.resultNodeId).metadata.status, 'success');
        assert.ok(resultBoard.edges.some(edge => edge.toNodeId === completed.resultNodeId));
    } finally {
        finish.resolve();
        for (const tab of tabs) tab.abort();
        await new Promise(resolve => server.close(resolve));
        await rm(directory, { recursive:true, force:true });
    }
});
