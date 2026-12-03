// World-space BVH and barycentric material sampling adapted from Voxel Studio (MIT).
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { captureRig } from './rig.mjs';

export function buildTriangleIndex(model) {
  const { scene } = model;
  scene.updateMatrixWorld(true);
  const captured = captureRig(model);
  const rig = captured?.rig;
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
  const faceSkins = rig ? new Uint32Array(triangleCount) : null;
  const faceVertices = rig ? new Uint32Array(triangleCount * 3) : null;
  const skins = [null];
  const materials = [];
  const materialIds = new Map();
  const fallback = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const point = new THREE.Vector3();
  const skinnedPoint = new THREE.Vector3();
  const sourcePoint = new THREE.Vector3();
  const world = new THREE.Matrix4();
  let face = 0;
  for (const child of meshes) {
    const geometry = child.geometry;
    const { position, color } = geometry.attributes;
    const { index } = geometry;
    const count = index?.count ?? position.count;
    const instances = child.isInstancedMesh ? child.count : 1;
    const skin = captured?.skins.get(child);
    const skinId = skin ? skins.push(skin) - 1 : 0;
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
        if (skin) faceSkins[face] = skinId;
        const channel = material.map?.channel ?? 0;
        const uv = geometry.getAttribute(channel === 0 ? 'uv' : 'uv' + channel);
        if (uv) faceHasUV[face] = 1;
        for (let vertex = 0; vertex < 3; vertex++) {
          const source = index ? index.getX(offset + vertex) : offset + vertex;
          if (skin) {
            faceVertices[face * 3 + vertex] = source;
            sourcePoint.fromBufferAttribute(position, source);
            point.set(0, 0, 0);
            for (let i = 0; i < 4; i++) {
              const weight = skin.weights.getComponent(source, i);
              if (weight === 0) continue;
              const matrix = skin.matrices[skin.joints.getComponent(source, i)];
              if (!matrix || !Number.isFinite(weight) || weight < 0) throw Error('模型包含无效的骨骼权重');
              point.addScaledVector(skinnedPoint.copy(sourcePoint).applyMatrix4(matrix), weight);
            }
          } else child.getVertexPosition(source, point).applyMatrix4(world);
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
  const jointIndices = new Uint16Array(12);
  const jointWeights = new Float64Array(12);

  function dominantJoint(face) {
    const skin = skins[faceSkins[face]];
    let count = 0;
    if (skin) {
      for (let vertex = 0; vertex < 3; vertex++) {
        const source = faceVertices[face * 3 + vertex];
        for (let i = 0; i < 4; i++) {
          const weight = skin.weights.getComponent(source, i) * barycentric.getComponent(vertex);
          if (weight <= 0) continue;
          const joint = skin.index[skin.joints.getComponent(source, i)];
          let entry = 0;
          while (entry < count && jointIndices[entry] !== joint) entry++;
          if (entry === count) {
            jointIndices[count++] = joint;
            jointWeights[entry] = weight;
          } else jointWeights[entry] += weight;
        }
      }
    }
    let owner = 0;
    if (count) {
      let maximum = -Infinity;
      for (let i = 0; i < count; i++) {
        if (jointWeights[i] > maximum || (jointWeights[i] === maximum && jointIndices[i] < owner)) {
          maximum = jointWeights[i];
          owner = jointIndices[i];
        }
      }
    } else {
      let minimum = Infinity;
      for (const [joint, pivot] of captured.pivots) {
        const distance = pivot.distanceToSquared(hit.point);
        if (distance < minimum || (distance === minimum && joint < owner)) {
          minimum = distance;
          owner = joint;
        }
      }
    }
    return owner;
  }

  function sampleSurface(center, result) {
    if (!bvh.closestPointToPoint(center, hit)) {
      result.color = '#ffffff';
      if (rig) result.owner = 0;
      return;
    }
    const face = hit.faceIndex;
    triangle.a.fromBufferAttribute(position, face * 3);
    triangle.b.fromBufferAttribute(position, face * 3 + 1);
    triangle.c.fromBufferAttribute(position, face * 3 + 2);
    if (!triangle.getBarycoord(hit.point, barycentric)) barycentric.set(1, 0, 0);
    if (rig) result.owner = dominantJoint(face);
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
    result.color = '#' + color.getHexString();
  }

  return { bvh, rig, sampleSurface };
}
