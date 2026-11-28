import { randomUUID } from 'node:crypto';
import { Box3, Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { saveDirectorProject } from '../creative.mjs';
import { lookup, required } from '../server/actions.mjs';

const radians = Math.PI / 180;
const identity = () => ({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);

function matrix(transform, factor) {
    const quaternion = new Quaternion().setFromEuler(new Euler(...transform.rotation.map((v) => v * factor)));
    return new Matrix4().compose(new Vector3(...transform.position), quaternion, new Vector3(...transform.scale));
}
function unpack(value, factor) {
    const position = new Vector3(),
        quaternion = new Quaternion(),
        scale = new Vector3();
    value.decompose(position, quaternion, scale);
    return {
        position: position.toArray(),
        rotation: new Euler()
            .setFromQuaternion(quaternion)
            .toArray()
            .slice(0, 3)
            .map((v) => v / factor),
        scale: scale.toArray(),
    };
}
function parents(scene, instance) {
    const result = [],
        seen = new Set([instance.id]);
    let parent = instance;
    while (parent.parentId) {
        parent = scene.instances.find((i) => i.id === parent.parentId);
        if (!parent || seen.has(parent.id)) break;
        seen.add(parent.id);
        result.unshift(parent);
    }
    return result;
}
function parentMatrix(chain) {
    return chain.reduce((m, p) => m.multiply(matrix(p, radians)), new Matrix4());
}
function normalization(project) {
    const bounds = new Box3();
    for (const node of project?.nodes ?? []) {
        const asset = project.assets.find((a) => a.id === node.assetId);
        if (!asset) continue;
        const min = new Vector3(...asset.origin);
        const max = new Vector3(...asset.dimensions).multiplyScalar(asset.voxelSize).add(min);
        const chain = parents({ instances: project.nodes }, node);
        bounds.union(new Box3(min, max).applyMatrix4(parentMatrix(chain).multiply(matrix(node, radians))));
    }
    if (bounds.isEmpty()) return { position: [0, 0, 0], scale: 1 };
    const size = bounds.getSize(new Vector3()),
        center = bounds.getCenter(new Vector3());
    const extent = Math.max(size.x, size.y, size.z);
    const scale = extent > 0 ? 2 / extent : 1;
    return { position: [-center.x * scale, -bounds.min.y * scale, -center.z * scale], scale };
}
export function normalizeExport(project, sceneId, composed) {
    const objects = project.directorProjects?.find((d) => d.id === sceneId)?.project.objects ?? [];
    for (const obj of objects) {
        const offset = obj.voxel?.normalization;
        if (!offset || (offset.scale === 1 && offset.position.every((v) => !v))) continue;
        const groupId = randomUUID();
        for (const node of composed.nodes)
            if (node.parentId === obj.id && node.id.startsWith(obj.id + ':')) node.parentId = groupId;
        composed.nodes.push({
            ...identity(),
            id: groupId,
            parentId: obj.id,
            kind: 'group',
            name: obj.name,
            position: offset.position,
            scale: Array(3).fill(offset.scale),
            visible: true,
            locked: false,
            tags: [],
        });
    }
    return composed;
}
function prop(id, name) {
    return { id, name, kind: 'prop', color: '#ffffff', visible: true, locked: false, transform: identity() };
}
function sceneFor(project, director) {
    let scene = project.scenes.find((s) => s.id === director.id);
    if (!scene) project.scenes.push((scene = { id: director.id, name: director.name, instances: [] }));
    return scene;
}
function directorFor(project, scene) {
    return (
        project.directorProjects?.find((d) => d.id === scene.id) ??
        saveDirectorProject(project, { directorId: scene.id, name: scene.name })
    );
}
export function reflectScenes(project) {
    for (const scene of project.scenes) {
        const director = directorFor(project, scene),
            objects = director.project.objects;
        let dirty = false;
        const ids = new Set();
        for (const inst of scene.instances.filter((i) => i.modelId)) {
            ids.add(inst.id);
            let obj = objects.find((o) => o.id === inst.id);
            if (!obj) {
                objects.push((obj = prop(inst.id, inst.name)));
                dirty = true;
            }
            const chain = parents(scene, inst);
            const transform = chain.length
                ? unpack(parentMatrix(chain).multiply(matrix(inst, radians)), 1)
                : { position: inst.position, scale: inst.scale, rotation: inst.rotation.map((v) => v * radians) };
            const patch = {
                name: inst.name,
                transform,
                visible: inst.visible !== false && chain.every((p) => p.visible !== false),
                locked: Boolean(inst.locked || chain.some((p) => p.locked)),
                voxel: {
                    normalization: { position: [0, 0, 0], scale: 1 },
                    ...obj.voxel,
                    sceneId: scene.id,
                    instanceId: inst.id,
                    modelId: inst.prefabModelId ?? inst.modelId,
                },
            };
            if (Object.keys(patch).some((k) => changed(patch[k], obj[k]))) {
                Object.assign(obj, patch);
                dirty = true;
            }
        }
        director.project.objects = objects.filter((o) => !o.voxel || ids.has(o.id));
        if (dirty || director.project.objects.length !== objects.length || director.name !== scene.name) {
            director.name = scene.name;
            director.updatedAt = new Date(Math.max(Date.now(), Date.parse(director.updatedAt) + 1)).toISOString();
        }
    }
    return project;
}
export function applyDirector(project, director, previous) {
    const bound = director.project.objects.filter((o) => o.voxel);
    if (!bound.length && !previous.some((o) => o.voxel)) return;
    const scene = sceneFor(project, director);
    scene.name = director.name;
    const ids = new Set(bound.map((o) => o.id)),
        oldIds = new Set(previous.filter((o) => o.voxel).map((o) => o.id));
    scene.instances = scene.instances.filter((i) => !oldIds.has(i.id) || ids.has(i.id));
    for (const obj of bound) {
        const prefab = lookup(project.models, obj.voxel.modelId, 'Voxel model');
        let inst = scene.instances.find((i) => i.id === obj.id);
        if (!inst) {
            const source = scene.instances.find((i) => i.id === obj.voxel.instanceId);
            scene.instances.push(
                (inst = { ...identity(), id: obj.id, kind: 'model', modelId: source?.modelId ?? prefab.id }),
            );
        }
        if (inst.prefabModelId && inst.prefabModelId !== prefab.id) inst.modelId = prefab.id;
        const prior = previous.find((o) => o.id === obj.id && o.voxel);
        const chain = parents(scene, inst);
        if (!prior || changed(prior.transform, obj.transform)) {
            Object.assign(
                inst,
                chain.length
                    ? unpack(parentMatrix(chain).invert().multiply(matrix(obj.transform, 1)), radians)
                    : { ...obj.transform, rotation: obj.transform.rotation.map((v) => v / radians) },
            );
        }
        if (!prior || prior.visible !== obj.visible) inst.visible = obj.visible;
        if (!prior || prior.locked !== obj.locked) inst.locked = obj.locked;
        inst.name = obj.name;
        inst.prefabModelId = prefab.id;
        obj.voxel = { ...obj.voxel, sceneId: scene.id, instanceId: inst.id };
    }
}
export function attachVoxel(project, action) {
    const id = required(action.directorId, 'director ID');
    const model = lookup(project.models, action.modelId, 'Model');
    const director =
        project.directorProjects?.find((d) => d.id === id) ?? saveDirectorProject(project, { directorId: id });
    const previous = structuredClone(director.project.objects);
    let object = action.objectId
        ? lookup(director.project.objects, action.objectId, 'Director object')
        : prop(randomUUID(), action.name || model.name);
    if (!action.objectId) director.project.objects.push(object);
    object.voxel = {
        modelId: model.id,
        sceneId: id,
        instanceId: object.id,
        sourceAssetIds: action.sourceAssetIds ?? [],
        normalization: normalization(model.project),
    };
    applyDirector(project, director, previous);
    const inst = sceneFor(project, director).instances.find((i) => i.id === object.id);
    inst.modelId = model.id;
    director.updatedAt = new Date(Math.max(Date.now(), Date.parse(director.updatedAt) + 1)).toISOString();
    return { directorId: id, objectId: object.id, instanceId: inst.id, modelId: model.id };
}
