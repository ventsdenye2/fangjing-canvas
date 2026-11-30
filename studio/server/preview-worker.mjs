import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { exportProject } from '../geometry/index.mjs';

// Use the existing immutable sidecar so the HTTP thread never copies the voxel map.
const project = JSON.parse(await readFile(workerData, 'utf8'));
const bytes = await exportProject(project, 'glb');
parentPort.postMessage(bytes, [bytes.buffer]);
