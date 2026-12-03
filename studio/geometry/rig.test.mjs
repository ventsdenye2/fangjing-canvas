import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { exportProject, readProject, voxelize } from './index.mjs';
import { generateMergedFaces } from './voxel-surface.mjs';
import { createStudioServer } from '../server/index.mjs';

globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then(result => { this.result = result; this.onloadend?.(); });
  }
};

async function skinnedFixture(geometry, weightsAt, posed = false) {
  const scene = new THREE.Scene();
  const root = new THREE.Bone();
  root.name = 'Root';
  const left = new THREE.Bone();
  left.name = 'Left';
  left.position.x = -0.5;
  const right = new THREE.Bone();
  right.name = 'Right';
  right.position.x = 0.5;
  root.add(left, right);
  scene.add(root);
  scene.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton([root, left, right]);
  const indices = [];
  const weights = [];
  const position = geometry.getAttribute('position');
  for (let vertex = 0; vertex < position.count; vertex++) {
    const [joints, influences] = weightsAt(position.getX(vertex), vertex);
    indices.push(...joints);
    weights.push(...influences);
  }
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(indices, 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial());
  mesh.bind(skeleton, new THREE.Matrix4());
  scene.add(mesh);
  if (posed) root.position.set(4, 3, 2);
  const lift = new THREE.AnimationClip('Lift', 1, [
    new THREE.VectorKeyframeTrack('Left.position', [0, 1], [-0.5, 0, 0, -0.5, 2, 0]),
    new THREE.VectorKeyframeTrack('Right.scale', [0, 1], [1, 1, 1, 2, 1, 1], THREE.InterpolateDiscrete),
  ]);
  return new Uint8Array(await new GLTFExporter().parseAsync(scene, { binary: true, animations: [lift] }));
}

test('skinned GLB samples combined barycentric bone weights from bind-pose triangles', async () => {
  const triangle = new THREE.BufferGeometry();
  triangle.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 2, 0, 0, 0, 2, 0], 3));
  const data = await skinnedFixture(triangle, (_, vertex) => [[vertex === 1 ? 2 : 1, 0, 0, 0], [0.55, 0.45, 0, 0]], true);
  const { project } = await voxelize({ files: [{ name: 'triangle.glb', data }], resolution: 32 });
  const { origin, rig, owners } = project.assets[0];
  assert.deepEqual(origin, [0, 0, 0]);
  assert.deepEqual(rig.joints.map(({ name, parent }) => [name, parent]), [['Root', -1], ['Left', 0], ['Right', 0]]);
  assert.equal(owners['0,0,0'], 1);
  assert.equal(owners['29,0,0'], 2);
  assert.equal(owners['11,9,0'], 0, 'the shared second influence outweighs both vertex-level winners');
});

test('solid conversion preserves owners, meshes their contact faces, and exports an independently playable GLB', async () => {
  const data = await skinnedFixture(new THREE.BoxGeometry(2, 2, 2), x => [[x < 0 ? 1 : 2, 0, 0, 0], [1, 0, 0, 0]]);
  const files = [{ name: 'cube.glb', data }];
  const { project: shell } = await voxelize({ files, resolution: 32 });
  const { project } = await voxelize({ files, resolution: 32, mode: 'solid' });
  const asset = project.assets[0];
  assert.equal(Object.keys(asset.owners).length, 32 ** 3);
  assert.equal(asset.owners['4,16,16'], 1);
  assert.equal(asset.owners['27,16,16'], 2);
  for (const [key, owner] of Object.entries(shell.assets[0].owners)) assert.equal(asset.owners[key], owner);
  assert.equal(generateMergedFaces(asset).length, 6);
  const faces = generateMergedFaces(asset, true);
  const contact = faces.filter(face => face.origin[0] === 16 && face.normal[0] !== 0);
  assert.deepEqual(contact.map(face => [face.owner, face.normal[0]]).sort(), [[1, 1], [2, -1]]);
  asset.rig.clips.push({ name: 'Spline', duration: 1, tracks: [{
    joint: 2, path: 'position', interpolation: 'CUBICSPLINE', times: [0, 1],
    values: [0, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0, 1, 0, 0, 0],
  }] });
  project.nodes[0].position = [10, 0, -2];
  const reopened = readProject(await exportProject(project, 'vxlproj'));
  assert.deepEqual(reopened, project);
  delete reopened.assets[0].owners['4,16,16'];
  await assert.rejects(exportProject(reopened, 'vxlproj'), /Missing voxel joint owners/);

  const glb = await exportProject(project, 'glb');
  const output = await new GLTFLoader().parseAsync(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), '');
  const parts = [];
  output.scene.traverse(object => { if (object.isSkinnedMesh) parts.push(object); });
  assert.equal(parts.length, 2);
  const byBone = new Map();
  for (const part of parts) {
    const joints = part.geometry.getAttribute('skinIndex');
    const weights = part.geometry.getAttribute('skinWeight');
    const owner = joints.getX(0);
    for (let i = 0; i < joints.count; i++) {
      assert.equal(joints.getX(i), owner);
      assert.deepEqual([weights.getX(i), weights.getY(i), weights.getZ(i), weights.getW(i)], [1, 0, 0, 0]);
    }
    byBone.set(part.skeleton.bones[owner].name, part);
  }
  const left = byBone.get('Left');
  const right = byBone.get('Right');
  function vertex(part) {
    const point = part.getVertexPosition(0, new THREE.Vector3());
    return part.localToWorld(point);
  }
  output.scene.updateMatrixWorld(true);
  const leftRest = vertex(left);
  const rightRest = vertex(right);
  assert.ok(leftRest.x >= 9 - 1e-5 && leftRest.x <= 10 + 1e-5, `Left bind vertex ${leftRest.toArray()}`);
  assert.ok(rightRest.x >= 10 - 1e-5 && rightRest.x <= 11 + 1e-5, `Right bind vertex ${rightRest.toArray()}`);
  const mixer = new THREE.AnimationMixer(output.scene);
  const lift = output.animations.find(clip => clip.name === 'Lift');
  mixer.clipAction(lift).play();
  mixer.setTime(0.5);
  output.scene.updateMatrixWorld(true);
  assert.ok(Math.abs(vertex(left).y - leftRest.y - 1) < 1e-5);
  assert.ok(vertex(right).distanceTo(rightRest) < 1e-5);
  assert.ok(output.animations.find(clip => clip.name === 'Spline').tracks[0].createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline);
});

test('unsaved rig preview returns a playable GLB without storing models or resources', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fangjing-preview-'));
  const server = await createStudioServer({ dataDir: directory });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/voxel/preview`;
    const post = project => fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project }),
    });
    const invalid = await post({});
    assert.equal(invalid.status, 400);
    await invalid.json();
    const data = await skinnedFixture(new THREE.BoxGeometry(2, 2, 2), x => [[x < 0 ? 1 : 2, 0, 0, 0], [1, 0, 0, 0]]);
    const { project } = await voxelize({ files: [{ name: 'cube.glb', data }], resolution: 32 });
    const preview = await post({ ...project, sources: [] });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'model/gltf-binary');
    assert.equal(preview.headers.get('cache-control'), 'no-store');
    const gltf = await new GLTFLoader().parseAsync(await preview.arrayBuffer(), '');
    assert.deepEqual(gltf.animations.map(({ name }) => name), ['Lift']);
    assert.deepEqual(await readdir(join(directory, 'models')), []);
    assert.deepEqual(await readdir(join(directory, 'resources')), []);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
