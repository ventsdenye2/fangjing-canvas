// World-space BVH and barycentric material sampling adapted from Voxel Studio (MIT).
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export function buildTriangleIndex(scene) {
  scene.updateMatrixWorld(true);
  const meshes = [];
  let triangleCount = 0;
  scene.traverse(child => {
    if (!child.isMesh || !child.geometry.getAttribute('position')) return;
    meshes.push(child);
    triangleCount += Math.floor((child.geometry.index?.count ?? child.geometry.attributes.position.count) / 3)
      * (child.isInstancedMesh ? child.count : 1);
  });
  if (!triangleCount || triangleCount > 2_000_000) throw Error('模型三角面数必须在 1 至 2,000,000 之间');
  const positions = new Float32Array(triangleCount * 9);
  const uvValues = new Float32Array(triangleCount * 6);
  const colorValues = new Float32Array(triangleCount * 9).fill(1);
  const faceMaterials = new Uint32Array(triangleCount);
  const faceHasUV = new Uint8Array(triangleCount);
  const materials = [];
  const materialIds = new Map();
  const fallback = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const point = new THREE.Vector3();
  const world = new THREE.Matrix4();
  let face = 0;
  for (const child of meshes) {
    const geometry = child.geometry;
    const { position, color } = geometry.attributes;
    const { index } = geometry;
    const count = index?.count ?? position.count;
    const instances = child.isInstancedMesh ? child.count : 1;
    for (let instance = 0; instance < instances; instance++) {
      if (child.isInstancedMesh) child.getMatrixAt(instance, world).premultiply(child.matrixWorld);
      else world.copy(child.matrixWorld);
      for (let offset = 0; offset + 2 < count; offset += 3) {
        const group = Array.isArray(child.material) && geometry.groups.find(g => offset >= g.start && offset < g.start + g.count);
        const material = (Array.isArray(child.material) ? child.material[group?.materialIndex ?? 0] : child.material) ?? fallback;
        if (!materialIds.has(material)) {
          if (material.map?.matrixAutoUpdate) material.map.updateMatrix();
          materialIds.set(material, materials.length);
          materials.push(material);
        }
        faceMaterials[face] = materialIds.get(material);
        const channel = material.map?.channel ?? 0;
        const uv = geometry.getAttribute(channel === 0 ? 'uv' : 'uv' + channel);
        if (uv) faceHasUV[face] = 1;
        for (let vertex = 0; vertex < 3; vertex++) {
          const source = index ? index.getX(offset + vertex) : offset + vertex;
          child.getVertexPosition(source, point).applyMatrix4(world);
          if (![point.x, point.y, point.z].every(Number.isFinite)) throw Error('模型含无效的顶点坐标');
          point.toArray(positions, face * 9 + vertex * 3);
          if (uv) {
            uvValues[face * 6 + vertex * 2] = uv.getX(source);
            uvValues[face * 6 + vertex * 2 + 1] = uv.getY(source);
          }
          if (color) {
            colorValues[face * 9 + vertex * 3] = color.getX(source);
            colorValues[face * 9 + vertex * 3 + 1] = color.getY(source);
            colorValues[face * 9 + vertex * 3 + 2] = color.getZ(source);
          }
        }
        face++;
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(positions, 3);
  geometry.setAttribute('position', position);
  const bvh = new MeshBVH(geometry, { indirect: true });
  const triangle = new THREE.Triangle();
  const barycentric = new THREE.Vector3();
  const color = new THREE.Color();
  const sample = new THREE.Color();
  const white = new THREE.Color('white');
  const uv = new THREE.Vector2();
  const hit = { point: new THREE.Vector3() };

  function sampleColor(center) {
    if (!bvh.closestPointToPoint(center, hit)) return '#ffffff';
    const face = hit.faceIndex;
    triangle.a.fromBufferAttribute(position, face * 3);
    triangle.b.fromBufferAttribute(position, face * 3 + 1);
    triangle.c.fromBufferAttribute(position, face * 3 + 2);
    if (!triangle.getBarycoord(hit.point, barycentric)) barycentric.set(1, 0, 0);
    const material = materials[faceMaterials[face]];
    color.copy(material.color ?? white);
    const lerp = (array, stride, channel) => {
      const start = face * stride * 3 + channel;
      return array[start] * barycentric.x + array[start + stride] * barycentric.y + array[start + stride * 2] * barycentric.z;
    };
    if (material.vertexColors) {
      sample.setRGB(lerp(colorValues, 3, 0), lerp(colorValues, 3, 1), lerp(colorValues, 3, 2));
      color.multiply(sample);
    }
    const texture = material.map;
    const pixels = texture?.image;
    if (pixels?.data && faceHasUV[face]) {
      uv.set(lerp(uvValues, 2, 0), lerp(uvValues, 2, 1));
      texture.transformUv(uv);
      const x = Math.min(pixels.width - 1, Math.max(0, Math.floor(uv.x * pixels.width)));
      const y = Math.min(pixels.height - 1, Math.max(0, Math.floor(uv.y * pixels.height)));
      const index = (y * pixels.width + x) * 4;
      sample.setRGB(pixels.data[index] / 255, pixels.data[index + 1] / 255, pixels.data[index + 2] / 255, THREE.SRGBColorSpace);
      color.multiply(sample);
    }
    return '#' + color.getHexString();
  }

  return { bvh, sampleColor };
}
