import * as THREE from 'three';

export const RIG_PATHS = { position: 3, rotation: 4, scale: 3 };
const MAX_JOINTS = 65536; // glTF JOINTS_0 uses an unsigned 16-bit index at most.
const finiteFloat = value => Number.isFinite(value) && Number.isFinite(Math.fround(value));
const vector = (value, length) => Array.isArray(value) && value.length === length && value.every(finiteFloat);
const assert = (condition, message) => { if (!condition) throw Error(message); };
const isJointIndex = (index, count) => Number.isInteger(index) && index >= 0 && index < count;

function validateRig(rig) {
  assert(rig && Array.isArray(rig.joints) && rig.joints.length > 0 && rig.joints.length <= MAX_JOINTS && Array.isArray(rig.clips), 'Invalid voxel rig');
  const count = rig.joints.length;
  for (const joint of rig.joints) {
    assert(joint && typeof joint.name === 'string' && (joint.parent === -1 || isJointIndex(joint.parent, count))
      && vector(joint.position, 3) && vector(joint.rotation, 4) && Math.abs(Math.hypot(...joint.rotation) - 1) < 0.001
      && vector(joint.scale, 3) && joint.scale.every(value => Math.fround(value) !== 0), 'Invalid voxel joint');
  }
  const ancestry = new Uint8Array(count);
  for (let joint = 0; joint < count; joint++) {
    let cursor = joint;
    while (cursor !== -1 && ancestry[cursor] !== 2) {
      assert(ancestry[cursor] === 0, 'Cyclic voxel rig');
      ancestry[cursor] = 1;
      cursor = rig.joints[cursor].parent;
    }
    for (cursor = joint; cursor !== -1 && ancestry[cursor] === 1; cursor = rig.joints[cursor].parent) ancestry[cursor] = 2;
  }
  for (const clip of rig.clips) {
    assert(clip && typeof clip.name === 'string' && finiteFloat(clip.duration) && clip.duration >= 0 && Array.isArray(clip.tracks) && clip.tracks.length > 0, 'Invalid voxel animation clip');
    const targets = new Set();
    for (const track of clip.tracks) {
      assert(track && isJointIndex(track.joint, count) && Object.hasOwn(RIG_PATHS, track.path)
        && ['LINEAR', 'STEP', 'CUBICSPLINE'].includes(track.interpolation) && Array.isArray(track.times) && track.times.length > 0,
      'Invalid voxel animation track');
      const target = `${track.joint}:${track.path}`;
      assert(!targets.has(target), 'Duplicate voxel animation target');
      targets.add(target);
      const cubic = track.interpolation === 'CUBICSPLINE';
      assert(vector(track.values, track.times.length * RIG_PATHS[track.path] * (cubic ? 3 : 1)), 'Invalid voxel animation values');
      let previous = -Infinity;
      for (const time of track.times) {
        assert(finiteFloat(time) && time >= 0 && time <= clip.duration && Math.fround(time) > previous, 'Invalid voxel animation time');
        previous = Math.fround(time);
      }
      if (track.path === 'rotation') {
        for (let index = cubic ? 4 : 0; index < track.values.length; index += cubic ? 12 : 4) {
          const [x, y, z, w] = track.values.slice(index, index + 4);
          assert(Math.abs(Math.hypot(x, y, z, w) - 1) < 0.001, 'Invalid voxel animation rotation');
        }
      }
    }
  }
}

export function isVoxelRig(rig) {
  try {
    validateRig(rig);
    return true;
  } catch {
    return false;
  }
}

export function validateAssetRig(asset, cellCount) {
  const { rig, owners } = asset;
  if (rig === undefined && owners === undefined) return;
  validateRig(rig);
  assert(owners && typeof owners === 'object' && !Array.isArray(owners), 'Missing voxel joint owners');
  let ownerCount = 0;
  for (const key in owners) {
    if (!Object.hasOwn(owners, key)) continue;
    assert(Object.hasOwn(asset.cells, key) && isJointIndex(owners[key], rig.joints.length), 'Invalid voxel joint owner');
    ownerCount++;
  }
  assert(ownerCount === cellCount, 'Missing voxel joint owners');
}

export function captureRig({ scene, animations, parser }) {
  const skinned = [];
  scene.traverse(mesh => { if (mesh.isSkinnedMesh && mesh.skeleton?.bones.length) skinned.push(mesh); });
  if (!skinned.length) return null;
  const nodes = new Set();
  const bindWorld = new Map();
  const inverse = new THREE.Matrix4();
  for (const mesh of skinned) {
    // Multi-primitive GLTF nodes may use a Group above the individual meshes.
    let skin;
    for (let node = mesh; node && skin === undefined; node = node.parent) {
      const source = parser.json.nodes[parser.associations.get(node)?.nodes];
      skin = source?.skin;
    }
    const hasBindPose = parser.json.skins[skin]?.inverseBindMatrices !== undefined;
    const { skeleton } = mesh;
    skeleton.bones.forEach((bone, index) => {
      for (let node = bone; node && node !== scene; node = node.parent) nodes.add(node);
      if (bindWorld.has(bone) || !hasBindPose) return;
      const bind = skeleton.boneInverses[index];
      if (bind.determinant() === 0) throw Error('模型包含不可逆的骨骼绑定矩阵');
      bindWorld.set(bone, bind.clone().invert());
    });
  }
  if (nodes.size > MAX_JOINTS) throw Error('模型骨骼数量超过 glTF 关节索引范围');
  const objects = [];
  scene.traverse(node => { if (nodes.has(node)) objects.push(node); });
  if (objects.length !== nodes.size) throw Error('模型骨骼未完整包含在当前场景中');
  const indices = new Map(objects.map((node, index) => [node, index]));
  const byName = new Map(objects.map((node, index) => [node.name || node.uuid, index]));
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const joints = objects.map(node => {
    const parent = indices.get(node.parent) ?? -1;
    const parentWorld = bindWorld.get(node.parent);
    const world = bindWorld.get(node);
    if (!world) bindWorld.set(node, parentWorld ? parentWorld.clone().multiply(node.matrix) : node.matrixWorld);
    const local = world ? (parentWorld ? inverse.copy(parentWorld).invert().multiply(world) : world) : node.matrix;
    local.decompose(position, rotation, scale);
    const name = node.userData.name ?? node.name;
    return { name: name || `Joint ${indices.get(node) + 1}`, parent, position: position.toArray(), rotation: rotation.normalize().toArray(), scale: scale.toArray() };
  });
  const clips = animations.flatMap(clip => {
    const tracks = clip.tracks.flatMap(track => {
      const separator = track.name.lastIndexOf('.');
      const joint = byName.get(track.name.slice(0, separator));
      const property = track.name.slice(separator + 1);
      const path = property === 'quaternion' ? 'rotation' : property;
      if (joint === undefined || !Object.hasOwn(RIG_PATHS, path)) return [];
      const interpolation = track.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline ? 'CUBICSPLINE'
        : track.getInterpolation() === THREE.InterpolateDiscrete ? 'STEP' : 'LINEAR';
      return [{ joint, path, times: Array.from(track.times), values: Array.from(track.values), interpolation }];
    });
    return tracks.length ? [{ name: clip.name, duration: clip.duration, tracks }] : [];
  });
  const deformJoints = new Set();
  const skins = new Map(skinned.map(mesh => {
    const index = mesh.skeleton.bones.map(bone => indices.get(bone));
    for (const joint of index) deformJoints.add(joint);
    const matrices = mesh.skeleton.bones.map((bone, i) => (bindWorld.get(bone) ?? bone.matrixWorld)
      .clone().multiply(mesh.skeleton.boneInverses[i]).multiply(mesh.bindMatrix));
    const joints = mesh.geometry.getAttribute('skinIndex');
    const weights = mesh.geometry.getAttribute('skinWeight');
    if (!joints || !weights) throw Error('模型骨骼缺少关节索引或权重');
    return [mesh, { index, matrices, joints, weights }];
  }));
  const pivots = [...deformJoints].map(joint => [joint, new THREE.Vector3().setFromMatrixPosition(bindWorld.get(objects[joint]) ?? objects[joint].matrixWorld)]);
  return { rig: { joints, clips }, skins, pivots };
}

export function buildRigSkeleton(rig, root) {
  const bones = rig.joints.map(joint => {
    const bone = new THREE.Bone();
    bone.name = joint.name;
    bone.position.fromArray(joint.position);
    bone.quaternion.fromArray(joint.rotation);
    bone.scale.fromArray(joint.scale);
    return bone;
  });
  bones.forEach((bone, index) => (bones[rig.joints[index].parent] ?? root).add(bone));
  root.updateMatrixWorld(true);
  return new THREE.Skeleton(bones);
}

// GLTFExporter recognizes the same marker GLTFLoader places on cubic spline tracks.
const cubicSplineFactory = Object.assign(function () {}, { isInterpolantFactoryMethodGLTFCubicSpline: true });

export function buildRigClips(rig, bones) {
  return rig.clips.map(clip => new THREE.AnimationClip(clip.name, clip.duration, clip.tracks.map(source => {
    const rotation = source.path === 'rotation';
    const Track = rotation ? THREE.QuaternionKeyframeTrack : THREE.VectorKeyframeTrack;
    const property = rotation ? 'quaternion' : source.path;
    const track = new Track(`${bones[source.joint].uuid}.${property}`, source.times, source.values,
      source.interpolation === 'STEP' ? THREE.InterpolateDiscrete : THREE.InterpolateLinear);
    if (source.interpolation === 'CUBICSPLINE') track.createInterpolant = cubicSplineFactory;
    return track;
  })));
}
