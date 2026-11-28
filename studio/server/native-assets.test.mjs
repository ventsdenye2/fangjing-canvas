import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sendBlenderAssets } from './native-assets.mjs';

test('Blender assets use the existing bridge handshake and chunk acknowledgements', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fangjing-native-'));
    const path = join(directory, 'asset');
    const file = Buffer.alloc(256 * 1024 + 1, 0x61);
    const received = [];
    class FakeBridge extends EventTarget {
        readyState = 0;
        constructor(url) {
            super();
            assert.equal(url, 'ws://127.0.0.1:60600');
            queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
        }
        send(frame) {
            if (typeof frame === 'string') {
                assert.deepEqual(JSON.parse(frame), { type: 'handshake', payload: { clientName: 'Infinite Canvas', protocolVersion: '1.0.0' } });
                this.message('handshake_ack', { success: true });
                return;
            }
            const end = frame.indexOf('}}') + 2;
            const { type, payload } = JSON.parse(frame.subarray(0, end));
            const { fileType, fileId, fileName, chunkTotal, chunkIndex, chunkSize } = payload;
            assert.equal(type, 'file_transfer');
            assert.equal(fileType, 'glb');
            assert.equal(fileName, 'model');
            assert.equal(chunkTotal, 2);
            assert.equal(chunkIndex, received.length);
            assert.equal(chunkSize, frame.length - end);
            received.push(frame.subarray(end));
            this.message('file_transfer_ack', { fileId, fileIndex: chunkIndex, success: true });
            if (chunkIndex === 1) this.message('import_complete', { fileId, success: true });
        }
        message(type, payload) {
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, payload }) }));
        }
        close() { this.readyState = 3; }
    }
    try {
        await writeFile(path, file);
        await sendBlenderAssets([{ name: 'model.glb', path, size: file.length }], FakeBridge);
        assert.deepEqual(Buffer.concat(received), file);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
