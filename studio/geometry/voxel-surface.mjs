// Adapted from Voxel Studio (MIT). See LICENSE.
import { DEFAULT_RESOURCE_LIMITS, getResourceLimits, assertBudget } from './resource-limits.mjs';
export const MAX_MERGED_QUADS = DEFAULT_RESOURCE_LIMITS.mergedQuads;
/** Greedy surface meshing with one bounded 2D mask at a time. */
export function generateMergedFaces(asset, separateOwners = false, limit = getResourceLimits().mergedQuads) {
    const quads = [];
    const owners = separateOwners ? asset.owners : undefined;
    const keys = Object.keys(asset.cells);
    if (!keys.length)
        return quads;
    const [width, height, depth] = asset.dimensions;
    const planeSize = width * height;
    const strides = [1, width, planeSize];
    const bitmap = new Uint8Array(Math.ceil(planeSize * depth / 8));
    const occupied = new Uint32Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const first = key.indexOf(',');
        const second = key.indexOf(',', first + 1);
        const index = Number(key.slice(0, first)) + width * Number(key.slice(first + 1, second)) + planeSize * Number(key.slice(second + 1));
        occupied[i] = index;
        bitmap[index >>> 3] |= 1 << (index & 7);
    }
    const signs = [-1, 1];
    for (let axis = 0; axis < 3; axis++) {
        const uAxis = (axis + 1) % 3;
        const vAxis = (axis + 2) % 3;
        const columns = asset.dimensions[uAxis];
        const rows = asset.dimensions[vAxis];
        // Exposure tests use one bit per location. Color lookup is needed only for exposed faces.
        const slices = new Map();
        const coordinate = [0, 0, 0];
        const stride = strides[axis];
        for (const index of occupied) {
            coordinate[0] = index % width;
            coordinate[1] = Math.floor(index / width) % height;
            coordinate[2] = Math.floor(index / planeSize);
            const owner = owners?.[coordinate.join(',')];
            for (const sign of signs) {
                const neighborAxis = coordinate[axis] + sign;
                const neighbor = index + stride * sign;
                if (neighborAxis >= 0 && neighborAxis < asset.dimensions[axis] && (bitmap[neighbor >>> 3] & (1 << (neighbor & 7)))) {
                    if (!owners)
                        continue;
                    coordinate[axis] = neighborAxis;
                    const sameOwner = owners[coordinate.join(',')] === owner;
                    coordinate[axis] -= sign;
                    // Each moving part retains both sides of a boundary with another part.
                    if (sameOwner)
                        continue;
                }
                const plane = coordinate[axis] + (sign > 0 ? 1 : 0);
                const sliceKey = plane * 2 + (sign > 0 ? 1 : 0);
                let slice = slices.get(sliceKey);
                if (!slice) {
                    slice = [];
                    slices.set(sliceKey, slice);
                }
                slice.push(coordinate[uAxis] + columns * coordinate[vAxis]);
            }
        }
        const mask = new Uint32Array(columns * rows);
        for (const [sliceKey, cells] of slices) {
            const sign = sliceKey % 2 === 1 ? 1 : -1;
            const plane = Math.floor(sliceKey / 2);
            const palette = [null];
            const colorIds = new Map();
            const point = [0, 0, 0];
            point[axis] = plane - (sign > 0 ? 1 : 0);
            for (const index of cells) {
                point[uAxis] = index % columns;
                point[vAxis] = Math.floor(index / columns);
                const key = point.join(',');
                const color = asset.cells[key].toLowerCase();
                const owner = owners?.[key];
                const match = owners ? `${color}:${owner}` : color;
                let colorId = colorIds.get(match);
                if (!colorId) {
                    colorId = palette.length;
                    palette.push(owners ? { color, owner } : { color });
                    colorIds.set(match, colorId);
                }
                mask[index] = colorId;
            }
            for (let y = 0; y < rows; y++) {
                for (let x = 0; x < columns; x++) {
                    const colorId = mask[x + y * columns];
                    if (!colorId)
                        continue;
                    let width = 1;
                    while (x + width < columns && mask[x + width + y * columns] === colorId)
                        width++;
                    let height = 1;
                    let matches = true;
                    while (y + height < rows && matches) {
                        for (let dx = 0; dx < width; dx++) {
                            if (mask[x + dx + (y + height) * columns] !== colorId) {
                                matches = false;
                                break;
                            }
                        }
                        if (matches)
                            height++;
                    }
                    const origin = [0, 0, 0];
                    const u = [0, 0, 0];
                    const v = [0, 0, 0];
                    const normal = [0, 0, 0];
                    origin[axis] = plane;
                    origin[uAxis] = x;
                    origin[vAxis] = y;
                    u[uAxis] = width;
                    v[vAxis] = height;
                    normal[axis] = sign;
                    quads.push({ origin, u: sign > 0 ? u : v, v: sign > 0 ? v : u, normal, ...palette[colorId] });
                    assertBudget(quads.length, limit, '单个资产合并表面数');
                    for (let dy = 0; dy < height; dy++)
                        mask.fill(0, x + (y + dy) * columns, x + width + (y + dy) * columns);
                    x += width - 1;
                }
            }
        }
    }
    return quads;
}
