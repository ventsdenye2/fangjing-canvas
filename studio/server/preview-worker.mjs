import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { exportProject } from '../geometry/index.mjs';

try {
    // Stored previews use the immutable sidecar. Unsaved previews transfer the raw request.
    const project = workerData.path
        ? JSON.parse(await readFile(workerData.path, 'utf8'))
        : JSON.parse(new TextDecoder().decode(workerData.body)).project;
    const bytes = await exportProject(project, 'glb');
    parentPort.postMessage(bytes, [bytes.buffer]);
} catch (error) {
    if (workerData.path) throw error;
    parentPort.postMessage({ error: error.message });
}
