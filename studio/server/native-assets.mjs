import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { fail } from './actions.mjs';

const bridgeUrl = 'ws://127.0.0.1:60600';
const chunkSize = 256 * 1024;
const formats = new Set(['glb', 'gltf', 'fbx', 'obj', 'stl', 'usdz']);

export function bambuResource(resource) {
    if (extname(resource.name).toLowerCase() !== '.3mf' || !resource.size) fail('Bambu Studio requires a 3MF asset');
    return resource;
}

export function bambuLink(resource, origin) {
    const { id, name } = bambuResource(resource);
    const url = new URL(`/api/bambu/files/${id}/${encodeURIComponent(name)}`, origin).href;
    return { url, openUrl: `bambustudio://open?file=${encodeURIComponent(url)}` };
}

function bridge(socket) {
    const pending = new Set();
    function close() {
        for (const waiter of pending) waiter.reject(Error('Blender Bridge disconnected'));
    }
    socket.addEventListener('error', close);
    socket.addEventListener('close', close);
    socket.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString()); }
        catch { return; }
        if (!message || typeof message !== 'object') return;
        for (const waiter of pending) if (waiter.matches(message)) waiter.resolve(message.payload);
    });
    const waitUntil = (matches, timeout) => new Promise((resolve, reject) => {
        const done = (callback, value) => {
            clearTimeout(timer);
            pending.delete(waiter);
            callback(value);
        };
        const timer = setTimeout(() => done(reject, Error('Blender Bridge did not respond')), timeout);
        const waiter = { matches, resolve: (value) => done(resolve, value), reject: (error) => done(reject, error) };
        pending.add(waiter);
    });
    return { waitUntil, close };
}

function waitOpen(socket) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(false), 8000);
        const disconnected = () => finish(false);
        const connected = () => finish(true);
        function finish(success) {
            clearTimeout(timer);
            socket.removeEventListener('error', disconnected);
            socket.removeEventListener('close', disconnected);
            socket.removeEventListener('open', connected);
            if (success) resolve();
            else reject(Error('Open Blender and enable its Tripo Bridge addon on port 60600'));
        }
        socket.addEventListener('error', disconnected);
        socket.addEventListener('close', disconnected);
        socket.addEventListener('open', connected);
    });
}

export async function sendBlenderAssets(resources, WebSocketImpl = WebSocket) {
    const files = resources.map((resource) => {
        const fileType = extname(resource.name).slice(1).toLowerCase();
        if (!formats.has(fileType) || !resource.size) fail(`Blender Bridge cannot import ${resource.name}`);
        return { ...resource, fileType };
    });
    const socket = new WebSocketImpl(bridgeUrl);
    socket.binaryType = 'arraybuffer';
    const session = bridge(socket);
    let ping;
    const send = (value) => socket.send(JSON.stringify(value));
    try {
        await waitOpen(socket);
        const handshake = session.waitUntil(({ type }) => type === 'handshake_ack', 8000);
        send({ type: 'handshake', payload: { clientName: 'Infinite Canvas', protocolVersion: '1.0.0' } });
        if ((await handshake)?.success === false) fail('Blender Bridge rejected its handshake', 502);
        ping = setInterval(() => { if (socket.readyState === 1) send({ type: 'ping' }); }, 25000);
        for (const file of files) await transfer(socket, session, file);
    } catch (error) {
        fail(error.message, error.status || 502);
    } finally {
        clearInterval(ping);
        session.close();
        if (socket.readyState < 2) socket.close();
    }
}

async function transfer(socket, session, file) {
    const fileId = randomUUID();
    const fileName = file.name.slice(0, -(file.fileType.length + 1)).slice(0, 64) || 'model';
    const chunkTotal = Math.ceil(file.size / chunkSize);
    const handle = await open(file.path, 'r');
    try {
        for (let chunkIndex = 0; chunkIndex < chunkTotal; chunkIndex += 1) {
            const offset = chunkIndex * chunkSize;
            const chunk = Buffer.alloc(Math.min(chunkSize, file.size - offset));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
            if (bytesRead !== chunk.length) throw Error(`Could not read ${file.name}`);
            const header = Buffer.from(JSON.stringify({ type: 'file_transfer', payload: { fileType: file.fileType, fileId, fileName, chunkTotal, chunkIndex, chunkSize: bytesRead } }));
            const ack = session.waitUntil(({ type, payload }) => type === 'file_transfer_ack' && payload?.fileId === fileId && payload?.fileIndex === chunkIndex, 15000);
            const imported = chunkIndex === chunkTotal - 1
                ? session.waitUntil(({ type, payload }) => type === 'import_complete' && payload?.fileId === fileId, 180000)
                : Promise.resolve();
            const confirmation = Promise.all([ack.then((message) => {
                if (message?.success === false) throw Error(`Blender Bridge could not transfer ${file.name}`);
            }), imported]);
            try { socket.send(Buffer.concat([header, chunk])); }
            catch (error) { confirmation.catch(() => {}); throw error; }
            const [, result] = await confirmation;
            if (result?.success === false) throw Error(String(result.message || `Blender could not import ${file.name}`));
        }
    } finally {
        await handle.close();
    }
}
