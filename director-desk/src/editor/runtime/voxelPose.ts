import { Matrix4, Quaternion, Vector3 } from 'three';
import type { VoxelAnimationClip, VoxelAnimationTrack, VoxelRig } from '../../../../studio/geometry/rig.mjs';

export function createVoxelPose(rig: VoxelRig) {
  const joints = rig.joints.map(joint => ({
    position: new Vector3(...joint.position), rotation: new Quaternion(...joint.rotation), scale: new Vector3(...joint.scale),
    world: new Matrix4(), inverseBind: new Matrix4(), deform: new Matrix4(),
  }));
  const ordered: number[] = [];
  const orderedSet = new Set<number>();
  function order(index: number) {
    if (orderedSet.has(index)) return;
    const parent = rig.joints[index].parent;
    if (parent !== -1) order(parent);
    orderedSet.add(index);
    ordered.push(index);
  }
  joints.forEach((_, index) => order(index));
  function updateWorld() {
    for (const index of ordered) {
      const joint = joints[index];
      const parent = rig.joints[index].parent;
      joint.world.compose(joint.position, joint.rotation, joint.scale);
      if (parent !== -1) joint.world.premultiply(joints[parent].world);
    }
  }
  updateWorld();
  for (const joint of joints) joint.inverseBind.copy(joint.world).invert();
  const rotation = new Quaternion();
  const scratch = new Array<number>(4);

  function applyTrack(track: VoxelAnimationTrack, time: number) {
    const { times, values, path, interpolation } = track;
    const dimension = path === 'rotation' ? 4 : 3;
    const cubic = interpolation === 'CUBICSPLINE';
    const stride = dimension * (cubic ? 3 : 1);
    let left = 0;
    let right = times.length - 1;
    if (time <= times[0]) right = left;
    else if (time >= times[right]) left = right;
    else while (right - left > 1) {
      const middle = (left + right) >>> 1;
      if (times[middle] <= time) left = middle;
      else right = middle;
    }
    const value = joints[track.joint][path];
    const from = left * stride + (cubic ? dimension : 0);
    const to = right * stride + (cubic ? dimension : 0);
    if (left === right || interpolation === 'STEP') { value.fromArray(values, from); return; }
    const duration = times[right] - times[left];
    const fraction = (time - times[left]) / duration;
    if (value instanceof Quaternion && !cubic) {
      value.fromArray(values, from).slerp(rotation.fromArray(values, to), fraction);
      return;
    }
    const square = fraction * fraction;
    const cube = square * fraction;
    for (let axis = 0; axis < dimension; axis++) {
      const start = values[from + axis];
      const end = values[to + axis];
      scratch[axis] = cubic
        ? (2 * cube - 3 * square + 1) * start + (cube - 2 * square + fraction) * duration * values[from + dimension + axis]
          + (-2 * cube + 3 * square) * end + (cube - square) * duration * values[to - dimension + axis]
        : start + fraction * (end - start);
    }
    value.fromArray(scratch);
    if (value instanceof Quaternion) value.normalize();
  }

  return {
    matrices: joints.map(joint => joint.deform),
    sample(clip: VoxelAnimationClip | undefined, time: number) {
      rig.joints.forEach((joint, index) => {
        joints[index].position.fromArray(joint.position);
        joints[index].rotation.fromArray(joint.rotation);
        joints[index].scale.fromArray(joint.scale);
      });
      for (const track of clip?.tracks ?? []) applyTrack(track, time);
      updateWorld();
      for (const joint of joints) joint.deform.multiplyMatrices(joint.world, joint.inverseBind);
    },
  };
}
