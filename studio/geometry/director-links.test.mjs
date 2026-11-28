import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDirector, attachVoxel, reflectScenes } from './director-links.mjs';
import { saveDirectorProject, runDirectorProjectCommand } from '../creative.mjs';

test('conversion preserves the source pose and syncs grouped scene edits without moving the prefab', () => {
    const project = { models: [{ id: 'table' }], scenes: [], directorProjects: [] };
    const desk = saveDirectorProject(project, { directorId: 'desk' });
    runDirectorProjectCommand(project, {
        directorId: 'desk',
        command: { action: 'add_geometry', geometry: 'box', name: 'Table' },
    });
    const object = desk.project.objects[0];
    object.transform.position = [4, 1, 2];
    object.transform.rotation = [0, Math.PI / 2, 0];
    attachVoxel(project, { directorId: 'desk', objectId: object.id, modelId: 'table' });
    const scene = project.scenes[0],
        instance = scene.instances[0];
    assert.deepEqual(instance.position, [4, 1, 2]);
    assert.deepEqual(instance.rotation, [0, 90, 0]);
    scene.instances.push({ id: 'group', kind: 'group', position: [2, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
    instance.parentId = 'group';
    instance.modelId = 'copy';
    reflectScenes(project);
    assert.deepEqual(object.transform.position, [6, 1, 2]);
    assert.equal(object.voxel.modelId, 'table');
    const previous = structuredClone(desk.project.objects);
    object.transform.position = [8, 2, 3];
    applyDirector(project, desk, previous);
    assert.deepEqual(instance.position, [6, 2, 3]);
    assert.equal(instance.modelId, 'copy');
    desk.project.objects = [];
    applyDirector(project, desk, previous);
    assert.deepEqual(
        scene.instances.map((i) => i.id),
        ['group'],
    );
});
