export const MAX_MERGED_QUADS: number;

type Vec3 = [number, number, number];
type SurfaceAsset = { dimensions: Vec3; cells: Record<string, string>; owners?: Record<string, number> };
export type SurfaceQuad = { origin: Vec3; normal: Vec3; u: Vec3; v: Vec3; color: string; owner?: number };

export function generateMergedFaces(asset: SurfaceAsset, separateOwners?: boolean, limit?: number): SurfaceQuad[];
