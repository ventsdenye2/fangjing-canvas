import * as THREE from 'three';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { decodeProject, encodeProject, exportSceneGlb, validateProject } from './archive.mjs';
import { exportForgeax } from './forgeax-export.mjs';
import { loadModel } from './load-model.mjs';
import { DEFAULT_RESOURCE_LIMITS } from './resource-limits.mjs';
import { buildTriangleIndex } from './triangles.mjs';

const maxCells = DEFAULT_RESOURCE_LIMITS.occupiedVoxels;

function markExterior(grid, [width, height, depth]) {
  const plane = width * height;
  const pending = [];
  let outside = 0;

  function enqueue(index) {
    if (grid[index]) return;
    const rowStart = index - index % width;
    const rowEnd = rowStart + width;
    let left = index;
    let right = index;
    while (left > rowStart && !grid[left - 1]) left--;
    while (right + 1 < rowEnd && !grid[right + 1]) right++;
    grid.fill(2, left, right + 1);
    outside += right - left + 1;
    pending.push(left, right);
  }

  function traverse(index) {
    enqueue(index);
    while (pending.length) {
      const right = pending.pop();
      const left = pending.pop();
      const y = Math.floor(left / width) % height;
      const z = Math.floor(left / plane);
      for (let i = left; i <= right; i++) {
        if (y > 0) enqueue(i - width);
        if (y + 1 < height) enqueue(i + width);
        if (z > 0) enqueue(i - plane);
        if (z + 1 < depth) enqueue(i + plane);
      }
    }
  }

  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      const row = z * plane + y * width;
      if (z === 0 || z + 1 === depth || y === 0 || y + 1 === height) {
        for (let x = 0; x < width; x++) traverse(row + x);
      } else {
        traverse(row);
        traverse(row + width - 1);
      }
    }
  }
  return outside;
}

function colorSolidInterior(grid, dimensions, volume, sample, storeCell, signal, progress) {
  const [width, height, depth] = dimensions;
  const plane = width * height;
  // Only occupied cells need queue storage. A sparse 512 grid can be much larger.
  const queue = new Uint32Array(volume);
  const surfaceIds = new Uint32Array(volume);
  const palette = [];
  const paletteIndex = new Map();
  const material = {};
  let tail = 0;
  progress?.(0.55, '正在采样模型表面颜色');
  for (let index = 0; index < grid.length; index++) {
    if ((index & 8191) === 0) signal?.throwIfAborted();
    if (grid[index] !== 1) continue;
    sample(index % width, Math.floor(index / width) % height, Math.floor(index / plane), material);
    const key = material.owner === undefined ? material.color : `${material.color}:${material.owner}`;
    let id = paletteIndex.get(key);
    if (id === undefined) {
      id = palette.length;
      paletteIndex.set(key, id);
      palette.push({ ...material });
    }
    queue[tail] = index;
    surfaceIds[tail++] = id;
  }
  progress?.(0.73, '正在向封闭内部填充颜色');
  let surfaceId;
  const enqueue = (index) => {
    if (grid[index] !== 0) return;
    grid[index] = 3;
    queue[tail] = index;
    surfaceIds[tail++] = surfaceId;
  };

  // A multi-source sweep follows the shortest face-connected route from each sampled surface.
  // It crosses neither exterior space nor existing surface cells, keeping separate enclosures independent.
  for (let head = 0; head < tail; head++) {
    if ((head & 8191) === 0) signal?.throwIfAborted();
    const index = queue[head];
    const x = index % width;
    const y = Math.floor(index / width) % height;
    const z = Math.floor(index / plane);
    surfaceId = surfaceIds[head];
    storeCell(x, y, z, palette[surfaceId]);
    if (x > 0) enqueue(index - 1);
    if (x + 1 < width) enqueue(index + 1);
    if (y > 0) enqueue(index - width);
    if (y + 1 < height) enqueue(index + width);
    if (z > 0) enqueue(index - plane);
    if (z + 1 < depth) enqueue(index + plane);
  }
  if (tail !== volume) throw Error('实心体素填充不完整');
}

function voxelAsset({ bvh, rig, sampleSurface }, resolution, mode, name, sourceId, signal, warn, progress) {
  const bounds = bvh.getBoundingBox(new THREE.Box3());
  const extents = bounds.getSize(new THREE.Vector3()).toArray();
  const voxelSize = Math.max(...extents) / resolution;
  if (!Number.isFinite(voxelSize) || voxelSize <= 0) throw Error('模型没有有效尺寸');
  const dimensions = extents.map(size => Math.max(1, Math.min(resolution, Math.ceil(size / voxelSize - 1e-9))));
  const origin = bounds.min.toArray();
  const [width, height, depth] = dimensions;
  const plane = width * height;
  const grid = mode === 'solid' ? new Uint8Array(plane * depth) : null;
  const cells = {};
  const owners = rig ? {} : null;
  const box = new THREE.Box3();
  const identity = new THREE.Matrix4();
  const center = new THREE.Vector3();
  const material = {};
  let occupied = 0;
  let visited = 0;

  function sample(x, y, z, result) {
    center.set(origin[0] + (x + 0.5) * voxelSize, origin[1] + (y + 0.5) * voxelSize, origin[2] + (z + 0.5) * voxelSize);
    sampleSurface(center, result);
  }

  function storeCell(x, y, z, { color, owner }) {
    const key = x + ',' + y + ',' + z;
    cells[key] = color;
    if (owners) owners[key] = owner;
  }

  function colorCell(x, y, z) {
    sample(x, y, z, material);
    storeCell(x, y, z, material);
  }

  // Test contiguous regions against the BVH before subdividing them.
  function visit(x, y, z, endX, endY, endZ) {
    if ((++visited & 8191) === 0) signal?.throwIfAborted();
    const nx = endX - x;
    const ny = endY - y;
    const nz = endZ - z;
    box.min.set(origin[0] + x * voxelSize, origin[1] + y * voxelSize, origin[2] + z * voxelSize);
    box.max.set(origin[0] + endX * voxelSize, origin[1] + endY * voxelSize, origin[2] + endZ * voxelSize);
    if (!bvh.intersectsBox(box, identity)) return;
    if (nx >= ny && nx >= nz && nx > 1) {
      const mid = x + (nx >> 1);
      visit(x, y, z, mid, endY, endZ);
      visit(mid, y, z, endX, endY, endZ);
    } else if (ny >= nz && ny > 1) {
      const mid = y + (ny >> 1);
      visit(x, y, z, endX, mid, endZ);
      visit(x, mid, z, endX, endY, endZ);
    } else if (nz > 1) {
      const mid = z + (nz >> 1);
      visit(x, y, z, endX, endY, mid);
      visit(x, y, mid, endX, endY, endZ);
    } else {
      if (++occupied > maxCells) throw Error('体素数量超过 5,000,000，请降低分辨率。');
      if (grid) grid[z * plane + y * width + x] = 1;
      else colorCell(x, y, z);
    }
  }

  visit(0, 0, 0, width, height, depth);
  if (!occupied) throw Error('模型没有生成体素');
  if (grid) {
    const filled = grid.length - markExterior(grid, dimensions);
    if (filled > maxCells) throw Error('实心体素数量超过 5,000,000，请降低分辨率。');
    if (filled > occupied) colorSolidInterior(grid, dimensions, filled, sample, storeCell, signal, progress);
    else {
      warn('没有检测到封闭的内部空间，已保留表面体素。');
      for (let index = 0; index < grid.length; index++) {
        if ((index & 8191) === 0) signal?.throwIfAborted();
        if (grid[index] === 1) colorCell(index % width, Math.floor(index / width) % height, Math.floor(index / plane));
      }
    }
  }
  return { id: randomUUID(), name, dimensions, voxelSize, origin, cells, sourceId, resolution, ...(rig && { rig, owners }) };
}

export async function voxelize({ files, resolution = 64, mode = 'shell', name, signal, progress }) {
  if (!Array.isArray(files) || files.length === 0 || files.length > 256
    || files.some(file => typeof file.name !== 'string' || !(file.data instanceof Uint8Array))) {
    throw Error('请上传 GLB 或 OBJ 模型及其材质和贴图');
  }
  if (files.reduce((total, file) => total + file.data.byteLength, 0) > 256 * 1024 ** 2) throw Error('源文件合计超过 256 MiB');
  if (![32, 64, 128, 256, 512].includes(resolution)) throw Error('无效的体素分辨率');
  if (mode !== 'shell' && mode !== 'solid') throw Error('体素模式必须为 shell 或 solid');
  const mains = files.filter(file => /\.(glb|obj)$/i.test(file.name));
  if (mains.length !== 1) throw Error('每次请选择一个 GLB 或 OBJ 模型');
  const [main] = mains;
  const displayName = name?.trim() || main.name.replaceAll('\\', '/').split('/').at(-1).replace(/\.[^.]+$/, '');
  const warnings = [];
  const warn = warning => { if (!warnings.includes(warning)) warnings.push(warning); };
  signal?.throwIfAborted();
  const model = await loadModel(files, main, warn);
  progress?.(0.18, '已读取模型及材质');
  signal?.throwIfAborted();
  const sourceId = randomUUID();
  const index = buildTriangleIndex(model);
  progress?.(0.32, '正在生成体素');
  const asset = voxelAsset(index, resolution, mode, displayName, sourceId, signal, warn, progress);
  progress?.(0.85, '正在打包模型与源文件');
  const source = {
    id: sourceId,
    name: main.name,
    files: files.map(file => ({ name: file.name, data: gzipSync(file.data).toString('base64'), encoding: 'gzip-base64' })),
  };
  const node = {
    id: randomUUID(), name: displayName, assetId: asset.id, kind: 'mesh',
    position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], visible: true, locked: false, tags: [],
  };
  const project = { schemaVersion: 1, id: randomUUID(), name: displayName, assets: [asset], nodes: [node], sources: [source], updatedAt: new Date().toISOString() };
  if (asset.rig) validateProject(project);
  return { project, warnings };
}

export const readProject = decodeProject;

export async function exportProject(project, format) {
  if (format === 'vxlproj') return encodeProject(project);
  if (format === 'forgeax') {
    validateProject(project);
    return await exportForgeax(project);
  }
  if (format === 'glb') {
    // GLTFExporter reads the final binary Blob through the browser FileReader API.
    globalThis.FileReader ??= class {
      readAsArrayBuffer(blob) {
        blob.arrayBuffer().then(result => {
          this.result = result;
          this.onloadend?.();
        });
      }
    };
    return new Uint8Array(await exportSceneGlb(project));
  }
  throw Error('不支持的导出格式 ' + format);
}
