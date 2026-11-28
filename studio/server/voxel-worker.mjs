import { parentPort, workerData } from 'node:worker_threads';
import { voxelize } from '../geometry/index.mjs';

try {
    const progress = (value, message) => parentPort.postMessage({ progress: value, message });
    parentPort.postMessage({ result: await voxelize({ ...workerData, progress }) });
} catch (error) {
    parentPort.postMessage({ error: error.message || String(error) });
}
