import { expect, it } from 'vitest';
import { Vector3 } from 'three';
import type { VoxelRig } from '../../../../studio/geometry/rig.mjs';
import { createVoxelPose } from './voxelPose';

it('moves rigidly around the owning joint and preserves independent sample times', () => {
  const rig: VoxelRig = {
    joints: [
      { name: 'Arm', parent: 1, position: [1, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      { name: 'Root', parent: -1, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    ],
    clips: [{ name: 'Move', duration: 2, tracks: [
      { joint: 0, path: 'rotation', interpolation: 'STEP', times: [0, 1, 2], values: [0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0] },
      { joint: 1, path: 'position', interpolation: 'LINEAR', times: [0, 2], values: [0, 0, 0, 0, 4, 0] },
    ] }],
  };
  const a = createVoxelPose(rig);
  const b = createVoxelPose(rig);
  a.sample(rig.clips[0], 1);
  b.sample(rig.clips[0], 0.5);
  expect(new Vector3(2, 0, 0).applyMatrix4(a.matrices[0]).toArray()).toEqual([0, 2, 0]);
  expect(new Vector3(2, 0, 0).applyMatrix4(b.matrices[0]).toArray()).toEqual([2, 1, 0]);
  a.sample(undefined, 0);
  expect(new Vector3(2, 0, 0).applyMatrix4(a.matrices[0]).toArray()).toEqual([2, 0, 0]);
});

it('evaluates cubic position tracks with tangent duration scaling', () => {
  const rig: VoxelRig = {
    joints: [{ name: 'Root', parent: -1, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }],
    clips: [{ name: 'Ease', duration: 2, tracks: [{ joint: 0, path: 'position', interpolation: 'CUBICSPLINE', times: [0, 2],
      values: [0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0],
    }] }],
  };
  const pose = createVoxelPose(rig);
  pose.sample(rig.clips[0], 1);
  expect(new Vector3().applyMatrix4(pose.matrices[0]).x).toBe(2);
});
