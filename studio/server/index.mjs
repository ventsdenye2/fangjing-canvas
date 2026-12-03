import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fail, lookup } from './actions.mjs';
import { openProjectService, workerVoxelize } from './project-service.mjs';
import { bambuResource } from './native-assets.mjs';

const defaultWebDir = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const defaultDataDir = () => process.env.FANGJING_STUDIO_DATA_DIR || process.env.FANGJING_DATA_DIR || join(process.env.LOCALAPPDATA || homedir(), 'FangjingStudio');
const staticMimes = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif',
    '.woff2': 'font/woff2', '.woff': 'font/woff', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary',
};

function authorize(req) {
    const remote = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) fail('Local connection required', 403);
    const host = req.headers.host;
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? '')) fail('Local host required', 403);
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) fail('Cross-origin request denied', 403);
    if (req.headers['sec-fetch-site'] === 'cross-site') fail('Cross-site request denied', 403);
    if (!['GET', 'HEAD'].includes(req.method) && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) fail('Expected JSON request', 415);
}

function json(res, value, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
}

async function jsonBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        fail('Request JSON is invalid');
    }
}

function sendFile(req, res, path, headers) {
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    createReadStream(path).on('error', () => res.destroy()).pipe(res);
}

function sendResource(req, res, resource, mime = resource.mime) {
    const disposition = `attachment; filename*=UTF-8''${encodeURIComponent(resource.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
    return sendFile(req, res, resource.path, { 'Content-Type': mime, 'Content-Length': resource.size, 'Content-Disposition': disposition, 'Content-Security-Policy': "sandbox; default-src 'none'" });
}

async function serveWeb(req, res, webDir, pathname) {
    const relative = pathname.replace(/^\/+/, '');
    const requested = resolve(webDir, relative);
    if (requested !== webDir && !requested.startsWith(webDir + sep)) fail('Invalid file path', 400);
    const existing = await stat(requested).catch(() => null);
    const app = ['director-desk', 'voxel-editor'].find(name => pathname === '/' + name || pathname.startsWith('/' + name + '/'));
    const entry = join(webDir, app ?? '', 'index.html');
    const file = existing?.isFile() ? requested : entry;
    if (file !== requested && extname(relative)) fail('File not found', 404);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) fail('Studio frontend has not been built', 404);
    sendFile(req, res, file, { 'Content-Type': staticMimes[extname(file)] ?? 'application/octet-stream', 'Content-Length': info.size });
}

export async function createStudioServer({ dataDir = defaultDataDir(), webDir = defaultWebDir, geometry, tripo, creative } = {}) {
    dataDir = resolve(dataDir);
    webDir = resolve(webDir);
    const service = await openProjectService({ dataDir, geometry, tripo, creative });
    const clients = new Set();
    const summaryEvents = new WeakMap();
    const server = createServer(async (req, res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        try {
            authorize(req);
            const url = new URL(req.url, 'http://localhost');
            const pathname = decodeURIComponent(url.pathname);
            if (req.method === 'GET' && pathname === '/api/health') return json(res, { service: 'fangjing-canvas' });
            if (req.method === 'GET' && pathname === '/api/state') return json(res, await service.view({ summary: url.searchParams.get('summary') === '1' }));
            if (req.method === 'GET' && pathname === '/api/library') return json(res, service.library());
            if (req.method === 'POST' && pathname === '/api/voxel/preview') {
                const controller = new AbortController();
                res.once('close', () => controller.abort());
                const chunks = [];
                let length = 0;
                for await (const chunk of req) {
                    chunks.push(chunk);
                    length += chunk.length;
                }
                const body = Buffer.alloc(length);
                let offset = 0;
                for (const chunk of chunks) offset += chunk.copy(body, offset);
                const bytes = await service.previewDraft(body, controller.signal);
                if (res.destroyed) return;
                res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': bytes.byteLength, 'Cache-Control': 'no-store' });
                return res.end(bytes);
            }
            if (req.method === 'POST' && pathname === '/api/voxel/editor-convert') {
                const { files, resolution, mode, name } = await jsonBody(req);
                if (!Array.isArray(files) || !files.length || files.some(file => !file || typeof file.name !== 'string' || typeof file.data !== 'string')) fail('模型文件无效');
                const input = { files: files.map(file => ({ name: file.relativePath || file.name, data: Buffer.from(file.data, 'base64') })), resolution, mode, name };
                const controller = new AbortController();
                res.once('close', () => controller.abort());
                try {
                    const result = await workerVoxelize(input, controller.signal, async () => {});
                    if (!res.destroyed) return json(res, result);
                } catch (error) {
                    if (!res.destroyed) fail(error.message);
                }
                return;
            }
            if (req.method === 'POST' && pathname === '/api/actions') {
                const response = await service.dispatch(await jsonBody(req), { origin: `http://${req.headers.host}` });
                if (response.state && url.searchParams.get('summary') === '1') response.state = service.summarize(response.state);
                return json(res, response);
            }
            if (pathname === '/api/tripo/settings' || pathname === '/api/tripo/test') {
                const { handleTripoSettings } = tripo ?? await import('../tripo.mjs');
                if (typeof handleTripoSettings !== 'function') fail('Tripo settings unavailable', 503);
                await handleTripoSettings(req, res, pathname, { dataDir });
                if (req.method === 'PUT' && res.statusCode < 400) await service.notify();
                return;
            }
            if (pathname.startsWith('/api/creative/')) {
                const { handleCreative } = creative ?? await import('../creative.mjs');
                if (typeof handleCreative !== 'function') fail('Creative settings unavailable', 503);
                await handleCreative(req, res, pathname, { dataDir, service });
                return;
            }
            if (req.method === 'GET' && (pathname === '/api/events' || pathname === '/api/library/events')) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
                res.flushHeaders();
                let previous = -1;
                let previousItems;
                const emit = (value) => {
                    if (value.revision < previous || res.destroyed) return;
                    previous = value.revision;
                    if (pathname === '/api/library/events') {
                        const library = service.library();
                        const content = JSON.stringify(library.items);
                        if (content === previousItems) return;
                        previousItems = content;
                        res.write(`id: ${library.revision}\nevent: change\ndata: {"revision":${library.revision},"items":${content}}\n\n`);
                    } else {
                        let payload;
                        if (url.searchParams.get('summary') === '1') {
                            payload = summaryEvents.get(value);
                            if (!payload) {
                                payload = JSON.stringify(service.summarize(value));
                                summaryEvents.set(value, payload);
                            }
                        } else payload = JSON.stringify(value);
                        res.write(`id: ${value.revision}\nevent: change\ndata: ${payload}\n\n`);
                    }
                };
                const boardId = url.searchParams.get('boardId');
                const focusedAt = Number(url.searchParams.get('focusedAt'));
                const untrack = pathname === '/api/events' && boardId && Number.isFinite(focusedAt)
                    ? service.trackCanvas(boardId, focusedAt) : null;
                clients.add(res);
                service.events.on('change', emit);
                res.on('close', () => {
                    untrack?.();
                    clients.delete(res);
                    service.events.off('change', emit);
                });
                emit(await service.view());
                return;
            }
            if (req.method === 'GET' && pathname === '/api/docs') return json(res, { documents: service.documents() });
            if (req.method === 'GET' && pathname.startsWith('/api/docs/')) return json(res, service.document(pathname.slice('/api/docs/'.length)));
            if (req.method === 'GET' && pathname.startsWith('/api/directors/')) return json(res, service.director(pathname.slice('/api/directors/'.length)));
            const preview = /^\/api\/models\/([^/]+)\/preview\.glb$/.exec(pathname);
            if (req.method === 'GET' && preview) {
                const tag = '"preview-2-' + service.previewRevision(preview[1]) + '"';
                res.setHeader('ETag', tag);
                res.setHeader('Cache-Control', 'private, no-cache');
                if (req.headers['if-none-match'] === tag) {
                    res.writeHead(304);
                    return res.end();
                }
                const bytes = await service.preview(preview[1]);
                res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': bytes.byteLength });
                return res.end(bytes);
            }
            if (req.method === 'GET' && pathname.startsWith('/api/models/')) return json(res, service.model(pathname.slice('/api/models/'.length)));
            if (req.method === 'GET' && pathname.startsWith('/api/boards/')) return json(res, lookup((await service.view()).project.boards, pathname.slice('/api/boards/'.length), 'Board'));
            if (['HEAD', 'GET'].includes(req.method) && pathname.startsWith('/api/bambu/files/')) {
                const [, , , , id, filename] = pathname.split('/');
                const resource = bambuResource(service.resource(id));
                if (!/\.3mf$/i.test(filename ?? '') || pathname !== `/api/bambu/files/${id}/${filename}`) fail('Bambu file not found', 404);
                return sendResource(req, res, resource, 'model/3mf');
            }
            if (['HEAD', 'GET'].includes(req.method) && pathname.startsWith('/api/resources/')) {
                const resource = service.resource(pathname.slice('/api/resources/'.length));
                return sendResource(req, res, resource);
            }
            if (pathname === '/api' || pathname.startsWith('/api/') || !['HEAD', 'GET'].includes(req.method)) fail('Route not found', 404);
            return await serveWeb(req, res, webDir, pathname);
        } catch (error) {
            if (res.destroyed) return;
            if (res.headersSent) return res.destroy();
            const status = error instanceof URIError ? 400 : error.status || 500;
            if (status === 500) console.error(error);
            return json(res, { error: status === 500 ? 'Studio request failed' : error.message }, status);
        }
    });
    server.service = service;
    const close = server.close.bind(server);
    server.close = (...args) => {
        for (const client of clients) client.end();
        service.stop();
        return close(...args);
    };
    return server;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    const server = await createStudioServer();
    const port = Number(process.env.FANGJING_STUDIO_PORT || process.env.FANGJING_PORT || process.env.PORT || 47831);
    server.listen(port, '127.0.0.1', () => console.log(`Fangjing Studio http://127.0.0.1:${server.address().port}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
}
