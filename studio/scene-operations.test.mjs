import test from 'node:test';
import assert from 'node:assert/strict';
import { exportProject, readProject } from './geometry/index.mjs';
import { composeScene, removeSceneEntry, runSceneOperation, updateSceneEntry } from './scene-operations.mjs';

const transform = (position = [0, 0, 0]) => ({ position, rotation: [0, 0, 0], scale: [1, 1, 1] });
const fixture = () => ({
  models: [{ id: 'model', name: 'cube', project: {
    assets: [{ id: 'asset', name: 'cube', dimensions: [1, 1, 1], origin: [0, 0, 0], voxelSize: 1, cells: { '0,0,0': '#ff0000' } }],
    nodes: [{ id: 'mesh', name: 'cube', kind: 'mesh', assetId: 'asset', visible: true, locked: false, tags: [], ...transform() }],
    sources: [],
  } }],
  scenes: [{ id: 'scene', name: 'scene', instances: [
    { id: 'first', modelId: 'model', name: 'first', ...transform([1, 0, 0]) },
    { id: 'second', modelId: 'model', name: 'second', ...transform([2, 0, 0]) },
  ] }],
});
const run = (project, type, input) => runSceneOperation(project, { type: 'scene.' + type, sceneId: 'scene', ...input });

test('groups, duplicates and unlocks subtrees while preserving world transforms during ungroup', () => {
  const project = fixture();
  const scene = project.scenes[0];
  const group = run(project, 'group', { instanceIds: ['first', 'second'], name: 'group' });
  const duplicate = run(project, 'duplicate', { instanceId: group.id });
  assert.notEqual(duplicate.id, group.id);
  assert.equal(scene.instances.filter(node => node.parentId === duplicate.id).length, 2);
  updateSceneEntry(project, { sceneId: scene.id, instanceId: group.id, position: [3, 2, 1], scale: [2, 2, 2] });
  run(project, 'visibility', { instanceId: group.id, visible: false });
  run(project, 'lock', { instanceId: group.id, locked: true });
  assert.throws(() => updateSceneEntry(project, { sceneId: scene.id, instanceId: 'first', position: [0, 0, 0] }), /锁定/);
  run(project, 'lock', { instanceId: group.id, locked: false });
  run(project, 'ungroup', { instanceId: group.id });
  assert.deepEqual(scene.instances.find(node => node.id === 'first').position, [5, 2, 1]);
  assert.equal(scene.instances.find(node => node.id === 'first').visible, false);
  removeSceneEntry(project, { sceneId: scene.id, instanceId: duplicate.id });
  assert.equal(scene.instances.length, 2);
});

test('scene export stores grouping and shared assets while GLB observes inherited visibility', async () => {
  const project = fixture();
  const group = run(project, 'group', { instanceIds: ['first'], name: 'hidden-holder' });
  run(project, 'visibility', { instanceId: group.id, visible: false });
  const composition = composeScene(project, 'scene');
  assert.equal(composition.assets.length, 1);
  const archive = readProject(await exportProject(composition, 'vxlproj'));
  assert.deepEqual(archive, composition);
  assert.equal(archive.nodes.find(node => node.id === 'first').parentId, group.id);
  const glb = Buffer.from(await exportProject(composition, 'glb'));
  const json = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  const names = json.nodes.map(node => node.name);
  assert.ok(names.includes('second'));
  assert.ok(!names.includes('first') && !names.includes('hidden-holder'));
});
