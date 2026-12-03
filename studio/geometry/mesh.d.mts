import type { Project } from '../../voxel-editor/src/core/types';

export function encodeSceneGlb(project: Project, mergedQuads?: number): Promise<ArrayBuffer>;
