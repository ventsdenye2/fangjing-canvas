type Vec3 = [number, number, number];

export interface VoxelJoint {
  name: string;
  parent: number;
  position: Vec3;
  rotation: [number, number, number, number];
  scale: Vec3;
}

export interface VoxelAnimationTrack {
  joint: number;
  path: 'position' | 'rotation' | 'scale';
  times: number[];
  values: number[];
  interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
}

export interface VoxelAnimationClip {
  name: string;
  duration: number;
  tracks: VoxelAnimationTrack[];
}

export interface VoxelRig {
  joints: VoxelJoint[];
  clips: VoxelAnimationClip[];
}

export function isVoxelRig(rig: unknown): rig is VoxelRig;
export function validateAssetRig(asset: { cells: Record<string, string>; rig?: unknown; owners?: unknown }, cellCount: number): void;
