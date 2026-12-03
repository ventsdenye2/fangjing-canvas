import { Box3, Euler, Matrix4, MathUtils, Quaternion, Vector3 } from 'three';
import type { Vec3, VoxelAsset, VoxelRig } from './types';
export { isVoxelRig } from '../../../studio/geometry/rig.mjs';

export type RigAlignment = { position: Vec3; rotation: Vec3; scale: number };

export function jointPositions(rig: VoxelRig): Vector3[] {
  const matrices: Matrix4[] = [];
  function world(index: number): Matrix4 {
    if (matrices[index]) return matrices[index];
    const joint = rig.joints[index];
    const matrix = new Matrix4().compose(new Vector3(...joint.position), new Quaternion(...joint.rotation), new Vector3(...joint.scale));
    if (joint.parent !== -1) matrix.premultiply(world(joint.parent));
    return matrices[index] = matrix;
  }
  return rig.joints.map((_, index) => new Vector3().setFromMatrixPosition(world(index)));
}

export function fitRig(asset: VoxelAsset, rig: VoxelRig): RigAlignment {
  const rigBounds = new Box3().setFromPoints(jointPositions(rig));
  const min = new Vector3(...asset.origin);
  const size = new Vector3(...asset.dimensions).multiplyScalar(asset.voxelSize);
  const rigSize = rigBounds.getSize(new Vector3());
  const scale = rigSize.y > 0 ? size.y / rigSize.y : Math.max(...size.toArray()) / (Math.max(...rigSize.toArray()) || 1);
  const modelAnchor = min.addScaledVector(size, 0.5);
  modelAnchor.y = asset.origin[1];
  const rigAnchor = rigBounds.getCenter(new Vector3());
  rigAnchor.y = rigBounds.min.y;
  return { position: modelAnchor.addScaledVector(rigAnchor, -scale).toArray(), rotation: [0, 0, 0], scale };
}

export function alignRig(rig: VoxelRig, alignment: RigAlignment): VoxelRig {
  const rotation = new Quaternion().setFromEuler(new Euler(...alignment.rotation.map(MathUtils.degToRad) as Vec3));
  const offset = new Vector3(...alignment.position);
  const position = (value: Vec3, tangent = false): Vec3 => new Vector3(...value).applyQuaternion(rotation).multiplyScalar(alignment.scale).addScaledVector(offset, tangent ? 0 : 1).toArray();
  return {
    joints: rig.joints.map(joint => joint.parent === -1 ? {
      ...joint, position: position(joint.position), rotation: rotation.clone().multiply(new Quaternion(...joint.rotation)).toArray(),
      scale: joint.scale.map(value => value * alignment.scale) as Vec3,
    } : joint),
    clips: rig.clips.map(clip => ({ ...clip, tracks: clip.tracks.map(track => {
      if (rig.joints[track.joint].parent !== -1) return track;
      const stride = track.path === 'rotation' ? 4 : 3;
      const values: number[] = [];
      for (let index = 0; index < track.values.length; index += stride) {
        const value = track.values.slice(index, index + 3) as Vec3;
        values.push(...(track.path === 'rotation' ? rotation.clone().multiply(new Quaternion(...value, track.values[index + 3])).toArray() :
          track.path === 'scale' ? value.map(component => component * alignment.scale) :
          position(value, track.interpolation === 'CUBICSPLINE' && (index / stride) % 3 !== 1)));
      }
      return { ...track, values };
    }) })),
  };
}

export function nearestJoint(rig: VoxelRig) {
  const positions = jointPositions(rig);
  const segments = rig.joints.flatMap((joint, child) => joint.parent === -1 ? [] : [{ start: joint.parent, end: child }]);
  const projection = new Vector3();
  const relative = new Vector3();
  const spans = segments.map(({ start, end }) => {
    const vector = new Vector3().subVectors(positions[end], positions[start]);
    return { start, vector, lengthSquared: vector.lengthSq() };
  });
  return (point: Vector3) => {
    let owner = 0;
    let closest = Infinity;
    for (const [index, position] of positions.entries()) {
      const distance = point.distanceToSquared(position);
      if (distance < closest) { owner = index; closest = distance; }
    }
    for (const { start, vector, lengthSquared } of spans) {
      if (!lengthSquared) continue;
      const weight = MathUtils.clamp(relative.subVectors(point, positions[start]).dot(vector) / lengthSquared, 0, 1);
      const distance = point.distanceToSquared(projection.copy(positions[start]).addScaledVector(vector, weight));
      if (distance < closest) { owner = start; closest = distance; }
    }
    return owner;
  };
}

export function assignVoxelOwners(asset: VoxelAsset, rig: VoxelRig, cells = asset.cells, origin = asset.origin) {
  const point = new Vector3();
  const base = new Vector3(...origin);
  const shift = origin.map((value, axis) => Math.round((value - asset.origin[axis]) / asset.voxelSize));
  const rebased = shift.some(Boolean);
  let nearest: ReturnType<typeof nearestJoint> | undefined;
  const owners: Record<string, number> = {};
  for (const key of Object.keys(cells)) {
    const original = rebased ? key.split(',').map((value, axis) => Number(value) + shift[axis]).join(',') : key;
    const previous = asset.owners?.[original];
    if (previous !== undefined) { owners[key] = previous; continue; }
    nearest ??= nearestJoint(rig);
    point.fromArray(key.split(',').map(Number)).addScalar(0.5).multiplyScalar(asset.voxelSize).add(base);
    owners[key] = nearest(point);
  }
  return owners;
}

export function jointColor(index: number) {
  return `hsl(${(index * 137.5 + 28) % 360}, 72%, 62%)`;
}
