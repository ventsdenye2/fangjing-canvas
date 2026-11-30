import test from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import sharp from 'sharp';
import { Vector3 } from 'three';
import { voxelize, readProject, exportProject } from './index.mjs';
import { buildVoxelGeometry } from './mesh.mjs';

const textFile = (name, text) => ({ name, data: Buffer.from(text) });
const cube = textFile('cube.obj', [
  'v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0', 'v 0 0 1', 'v 1 0 1', 'v 1 1 1', 'v 0 1 1',
  'f 1 4 3 2', 'f 5 6 7 8', 'f 1 2 6 5', 'f 2 3 7 6', 'f 3 4 8 7', 'f 4 1 5 8',
].join('\n'));
const png = await sharp(Buffer.from([255, 0, 0, 0, 255, 0]), { raw: { width: 2, height: 1, channels: 3 } }).png().toBuffer();

test('shell and solid preserve bounds and round-trip in all export formats', async () => {
  const { project } = await voxelize({ files: [cube], resolution: 32 });
  const { project: solid } = await voxelize({ files: [cube], resolution: 32, mode: 'solid' });
  assert.deepEqual(project.assets[0].dimensions, [32, 32, 32]);
  assert.equal(Object.keys(project.assets[0].cells).length, 32 ** 3 - 30 ** 3);
  assert.equal(Object.keys(solid.assets[0].cells).length, 32 ** 3);
  assert.deepEqual(readProject(await exportProject(project, 'vxlproj')), project);
  const glb = await exportProject(project, 'glb');
  assert.equal(Buffer.from(glb.subarray(0, 4)).toString(), 'glTF');
  const reimported = await voxelize({ files: [{ name: 'export.glb', data: glb }], resolution: 32 });
  assert.deepEqual(reimported.project.assets[0].dimensions, project.assets[0].dimensions);
  const forgeax = unzipSync(await exportProject(project, 'forgeax'));
  const metadata = JSON.parse(strFromU8(forgeax['voxel-studio.metadata.json']));
  assert.equal(metadata.projectId, project.id);
  assert.match(strFromU8(forgeax['assets/voxel-studio.pack.ts']), /definePack/);
});

test('OBJ resolves its MTL and relative PNG texture and keeps both colors', async () => {
  const files = [
    textFile('mesh/plane.obj', [
      'mtllib materials/colors.mtl', 'usemtl paint',
      'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'vt 0 0', 'vt 1 0', 'vt 0 1', 'f 1/1 2/2 3/3',
    ].join('\n')),
    textFile('mesh/materials/colors.mtl', 'newmtl paint\nKd 1 1 1\nmap_Kd ../../textures/colors.png'),
    { name: 'textures/colors.png', data: png },
  ];
  const { project, warnings } = await voxelize({ files, resolution: 32 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(new Set(Object.values(project.assets[0].cells)), new Set(['#ff0000', '#00ff00']));
  const { warnings: missing } = await voxelize({ files: files.slice(0, 2), resolution: 32 });
  assert.equal(missing.length, 1);
});

test('GLB samples an embedded base-color texture and applies scene transforms', async () => {
  const position = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const data = Buffer.concat([Buffer.from(position.buffer), Buffer.from(uv.buffer), png]);
  const manifest = {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, translation: [3, 4, 5] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }], images: [{ bufferView: 2, mimeType: 'image/png' }],
    buffers: [{ byteLength: data.byteLength }],
    bufferViews: [
      { buffer: 0, byteLength: position.byteLength },
      { buffer: 0, byteOffset: position.byteLength, byteLength: uv.byteLength },
      { buffer: 0, byteOffset: position.byteLength + uv.byteLength, byteLength: png.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
    ],
  };
  const json = Buffer.from(JSON.stringify(manifest));
  const padded = (body, fill) => Buffer.concat([body, Buffer.alloc((4 - body.length % 4) % 4, fill)]);
  const chunk = (name, body) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(body.length, 0);
    header.write(name, 4, 'ascii');
    return Buffer.concat([header, body]);
  };
  const body = Buffer.concat([chunk('JSON', padded(json, 32)), chunk('BIN\0', padded(data, 0))]);
  const header = Buffer.alloc(12);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + body.length, 8);
  const { project, warnings } = await voxelize({ files: [{ name: 'textured.glb', data: Buffer.concat([header, body]) }], resolution: 32 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(project.assets[0].dimensions, [32, 32, 1]);
  assert.deepEqual(project.assets[0].origin.map(Math.round), [3, 4, 5]);
  assert.deepEqual(new Set(Object.values(project.assets[0].cells)), new Set(['#ff0000', '#00ff00']));
});

test('solid fill retains every shell color and cannot propagate through a gap into a different enclosure', async () => {
  const positions = ['0 0 0','1 0 0','1 1 0','0 1 0','0 0 1','1 0 1','1 1 1','0 1 1'];
  const faces = [[1,4,3,2],[5,6,7,8],[1,2,6,5],[2,3,7,6],[3,4,8,7],[4,1,5,8]];
  const block = (material, offset, shift) => [
    `o ${material}`, `usemtl ${material}`,
    ...positions.map((entry) => {
      const [x, y, z] = entry.split(' ').map(Number);
      return `v ${x + shift} ${y} ${z}`;
    }),
    ...faces.map((face) => `f ${face.map((index) => index + offset).join(' ')}`),
  ];
  const files = [
    textFile('boxes.obj', ['mtllib boxes.mtl', ...block('red', 0, 0), ...block('green', 8, 1.5)].join('\n')),
    textFile('boxes.mtl', 'newmtl red\nKd 1 0 0\nnewmtl green\nKd 0 1 0'),
  ];
  const { project: shell } = await voxelize({ files, resolution: 32, mode: 'shell' });
  const { project: solid } = await voxelize({ files, resolution: 32, mode: 'solid' });
  const a = solid.assets[0];
  const cell = (point) => point.map((value, index) => Math.floor((value - a.origin[index]) / a.voxelSize)).join(',');
  assert.equal(shell.assets[0].cells[cell([0.5, 0.5, 0.5])], undefined);
  assert.equal(a.cells[cell([0.5, 0.5, 0.5])], '#ff0000');
  assert.equal(a.cells[cell([2, 0.5, 0.5])], '#00ff00');
  assert.equal(a.cells[cell([1.25, 0.5, 0.5])], undefined);
  for (const [key, color] of Object.entries(shell.assets[0].cells)) assert.equal(a.cells[key], color, key);
});

test('indexed preview preserves row boundaries, face winding and colors', () => {
  const geometry = buildVoxelGeometry({
    origin: [2, 3, 4], dimensions: [2, 2, 1], voxelSize: 1, cells: { '1,0,0': '#ff0000', '0,1,0': '#00ff00' },
  });
  const { position, normal, color } = geometry.attributes;
  assert.equal(position.count, 12 * 4);
  assert.equal(geometry.index.count, 12 * 6);
  assert.ok(geometry.index.array instanceof Uint16Array);
  assert.deepEqual(new Set(Array.from({ length: color.count }, (_, i) => `${color.getX(i)},${color.getY(i)},${color.getZ(i)}`)), new Set(['1,0,0', '0,1,0']));
  for (let i = 0; i < geometry.index.count; i += 3) {
    const first = geometry.index.getX(i);
    const a = new Vector3().fromBufferAttribute(position, first);
    const b = new Vector3().fromBufferAttribute(position, geometry.index.getX(i + 1));
    const c = new Vector3().fromBufferAttribute(position, geometry.index.getX(i + 2));
    assert.ok(b.sub(a).cross(c.sub(a)).dot(new Vector3().fromBufferAttribute(normal, first)) > 0);
  }
});
