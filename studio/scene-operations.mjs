import { randomUUID } from 'node:crypto';
import { combineTransform } from './geometry/combine-transform.mjs';

const defaultTransform = () => ({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
const key = value => typeof value === 'string' && value.trim();

function fail(message, status = 400) {
  throw Object.assign(Error(message), { status });
}

function sceneFor(project, action) {
  return project.scenes.find(scene => scene.id === action.sceneId) ?? fail('找不到场景', 404);
}

function entriesFor(scene) {
  return new Map(scene.instances.map(instance => [instance.id, instance]));
}

function entryFor(entries, id) {
  return entries.get(id) ?? fail('找不到场景对象', 404);
}

function assertEditable(entries, instance, includeSelf = true) {
  for (let current = includeSelf ? instance : entries.get(instance.parentId); current; current = entries.get(current.parentId)) {
    if (current.locked) fail('场景对象或其父组已锁定', 409);
  }
}

function subtree(scene, root) {
  const children = new Map();
  for (const instance of scene.instances) {
    const siblings = children.get(instance.parentId);
    if (siblings) siblings.push(instance);
    else children.set(instance.parentId, [instance]);
  }
  const members = [root];
  for (let index = 0; index < members.length; index++) {
    for (const child of children.get(members[index].id) ?? []) members.push(child);
  }
  return members;
}

function setParent(instance, parentId) {
  if (parentId) instance.parentId = parentId;
  else delete instance.parentId;
}

export function updateSceneEntry(project, action) {
  const entries = entriesFor(sceneFor(project, action));
  const instance = entryFor(entries, action.instanceId);
  assertEditable(entries, instance);
  for (const field of ['position', 'rotation', 'scale']) {
    const value = action[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) fail('无效的场景变换 ' + field);
    instance[field] = value;
  }
  if (action.name !== undefined) instance.name = key(action.name) || fail('请输入场景对象名称');
  return instance;
}

export function removeSceneEntry(project, action) {
  const scene = sceneFor(project, action);
  const entries = entriesFor(scene);
  const instance = entryFor(entries, action.instanceId);
  assertEditable(entries, instance);
  const members = subtree(scene, instance);
  if (members.some(member => member.locked)) fail('组内包含已锁定的对象', 409);
  const ids = new Set(members.map(member => member.id));
  scene.instances = scene.instances.filter(member => !ids.has(member.id));
  const selection = project.selection;
  if (ids.has(selection?.instanceId) || ids.has(selection?.id)) project.selection = null;
  return instance;
}

export function runSceneOperation(project, action) {
  const scene = sceneFor(project, action);
  const entries = entriesFor(scene);
  if (action.type === 'scene.group') {
    if (!Array.isArray(action.instanceIds) || !action.instanceIds.length) fail('请至少选择一个场景对象');
    const members = [...new Set(action.instanceIds)].map(id => entryFor(entries, id));
    const { parentId } = members[0];
    if (members.some(instance => instance.parentId !== parentId)) fail('请选择同一父组内的对象');
    members.forEach(instance => assertEditable(entries, instance));
    const group = { id: randomUUID(), kind: 'group', name: key(action.name ?? '组') || fail('请输入组名'),
      visible: true, locked: false, ...defaultTransform() };
    setParent(group, parentId);
    scene.instances.push(group);
    for (const member of members) setParent(member, group.id);
    return group;
  }
  const entry = entryFor(entries, action.instanceId);
  switch (action.type) {
    case 'scene.ungroup': {
      if (entry.kind !== 'group') fail('所选对象不是场景组');
      assertEditable(entries, entry);
      const children = scene.instances.filter(instance => instance.parentId === entry.id);
      if (children.some(child => child.locked)) fail('组内包含已锁定的对象', 409);
      const transforms = children.map(child => {
        try { return combineTransform(entry, child); }
        catch (error) { return fail(error.message); }
      });
      for (const [index, child] of children.entries()) {
        Object.assign(child, transforms[index]);
        if (entry.visible === false) child.visible = false;
        setParent(child, entry.parentId);
      }
      scene.instances = scene.instances.filter(instance => instance !== entry);
      const selection = project.selection;
      if (selection?.instanceId === entry.id || selection?.id === entry.id) project.selection = null;
      return { instanceIds: children.map(child => child.id) };
    }
    case 'scene.duplicate': {
      assertEditable(entries, entry, false);
      const members = subtree(scene, entry);
      const ids = new Map(members.map(instance => [instance.id, randomUUID()]));
      const copies = members.map(instance => {
        const copy = { ...structuredClone(instance), id: ids.get(instance.id) };
        setParent(copy, ids.get(instance.parentId) ?? instance.parentId);
        return copy;
      });
      copies[0].name = key(action.name ?? entry.name + ' 副本') || fail('请输入副本名称');
      scene.instances.push(...copies);
      return copies[0];
    }
    case 'scene.visibility':
      assertEditable(entries, entry);
      if (typeof action.visible !== 'boolean') fail('无效的可见状态');
      entry.visible = action.visible;
      return entry;
    case 'scene.lock':
      assertEditable(entries, entry, false);
      if (typeof action.locked !== 'boolean') fail('无效的锁定状态');
      entry.locked = action.locked;
      return entry;
    default:
      return fail('未知的场景操作');
  }
}

export function composeScene(project, sceneId) {
  const scene = sceneFor(project, { sceneId });
  const result = { schemaVersion: 1, id: scene.id, name: scene.name, assets: [], nodes: [], sources: [], updatedAt: new Date().toISOString() };
  const models = new Map(project.models.map(model => [model.id, model]));
  const included = new Set();
  for (const instance of scene.instances) {
    const { id, name, position, rotation, scale, parentId } = instance;
    result.nodes.push({
      id, name, kind: 'group', position, rotation, scale, ...(parentId ? { parentId } : {}),
      locked: instance.locked === true, visible: instance.visible !== false, tags: [],
    });
    if (instance.kind === 'group') continue;
    const model = models.get(instance.modelId) ?? fail('找不到场景对象引用的体素模型', 404);
    const modelRef = reference => reference === undefined ? undefined : model.id + ':' + reference;
    const nodeRef = reference => instance.id + ':' + reference;
    if (!included.has(model.id)) {
      included.add(model.id);
      result.assets.push(...model.project.assets.map(asset => ({ ...asset, id: modelRef(asset.id),
        ...(asset.sourceId === undefined ? {} : { sourceId: modelRef(asset.sourceId) }),
      })));
      result.sources.push(...model.project.sources.map(source => ({ ...source, id: modelRef(source.id) })));
    }
    for (const node of model.project.nodes) {
      result.nodes.push({
        ...node,
        id: nodeRef(node.id),
        ...(node.assetId === undefined ? {} : { assetId: modelRef(node.assetId) }),
        ...(node.prefabAssetId === undefined ? {} : { prefabAssetId: modelRef(node.prefabAssetId) }),
        parentId: node.parentId === undefined ? instance.id : nodeRef(node.parentId),
      });
    }
  }
  return result;
}
