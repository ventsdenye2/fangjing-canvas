// Adapted from Voxel Studio (MIT). See LICENSE.
import { sceneVisibility } from './scene-visibility.mjs';
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { generateMergedFaces } from './voxel-surface.mjs';
import { buildRigClips, buildRigSkeleton } from './rig.mjs';

export function buildVoxelGeometry(asset, faces = generateMergedFaces(asset)) {
    const vertices = faces.length * 4;
    const positions = new Float32Array(vertices * 3);
    const normals = new Float32Array(vertices * 3);
    const colors = new Float32Array(vertices * 3);
    const indices = vertices <= 65536 ? new Uint16Array(faces.length * 6) : new Uint32Array(faces.length * 6);
    const color = new THREE.Color();
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
    let offset = 0;
    for (let faceIndex = 0; faceIndex < faces.length; faceIndex++) {
        const face = faces[faceIndex];
        const start = faceIndex * 4;
        const indexOffset = faceIndex * 6;
        indices[indexOffset] = start;
        indices[indexOffset + 1] = start + 1;
        indices[indexOffset + 2] = start + 2;
        indices[indexOffset + 3] = start;
        indices[indexOffset + 4] = start + 2;
        indices[indexOffset + 5] = start + 3;
        color.set(face.color);
        for (const [u, v] of corners) {
            for (let axis = 0; axis < 3; axis++) {
                const coordinate = face.origin[axis] + u * face.u[axis] + v * face.v[axis];
                positions[offset + axis] = asset.origin[axis] + coordinate * asset.voxelSize;
                normals[offset + axis] = face.normal[axis];
            }
            colors[offset] = color.r;
            colors[offset + 1] = color.g;
            colors[offset + 2] = color.b;
            offset += 3;
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeBoundingSphere();
    return geometry;
}

function buildRigGeometries(asset, mergedQuads) {
    const byOwner = new Map();
    for (const face of generateMergedFaces(asset, true, mergedQuads)) {
        if (!byOwner.has(face.owner)) byOwner.set(face.owner, []);
        byOwner.get(face.owner).push(face);
    }
    return [...byOwner].map(([owner, faces]) => {
        const geometry = buildVoxelGeometry(asset, faces);
        const count = geometry.getAttribute('position').count;
        const indices = new Uint16Array(count * 4);
        const weights = new Float32Array(count * 4);
        for (let i = 0; i < count * 4; i += 4) {
            indices[i] = owner;
            weights[i] = 1;
        }
        geometry.setAttribute('skinIndex', new THREE.BufferAttribute(indices, 4));
        geometry.setAttribute('skinWeight', new THREE.BufferAttribute(weights, 4));
        return [owner, geometry];
    });
}

export function buildProjectScene(project, geometryResolver, visibleOnly = false, animated = false, mergedQuads) {
    const visibility = visibleOnly ? sceneVisibility(project) : null;
    const root = new THREE.Group();
    root.name = project.name;
    const assets = new Map(project.assets.map(asset => [asset.id, asset]));
    const objects = new Map();
    const meshes = new Map();
    for (const node of project.nodes) {
        const asset = node.assetId ? assets.get(node.assetId) : undefined;
        let object;
        if (node.kind === 'mesh' && asset && (!visibility || visibility.get(node.id))) {
            let resources = meshes.get(asset.id);
            if (!resources) {
                resources = {
                    ...(animated && asset.rig ? { parts: buildRigGeometries(asset, mergedQuads) }
                        : { geometry: geometryResolver?.(asset) ?? buildVoxelGeometry(asset, generateMergedFaces(asset, false, mergedQuads)) }),
                    material: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }),
                };
                meshes.set(asset.id, resources);
            }
            if (resources.parts) {
                object = new THREE.Group();
                const skeleton = buildRigSkeleton(asset.rig, object);
                for (const [owner, geometry] of resources.parts) {
                    const mesh = new THREE.SkinnedMesh(geometry, resources.material);
                    mesh.name = `${node.name} - ${asset.rig.joints[owner].name}`;
                    mesh.bind(skeleton, new THREE.Matrix4());
                    object.add(mesh);
                }
                root.animations.push(...buildRigClips(asset.rig, skeleton.bones));
            } else object = new THREE.Mesh(resources.geometry, resources.material);
        }
        else {
            object = new THREE.Group();
        }
        object.name = node.name;
        object.position.fromArray(node.position);
        object.rotation.set(...node.rotation.map(THREE.MathUtils.degToRad));
        object.scale.fromArray(node.scale);
        object.visible = node.visible;
        object.userData = { nodeId: node.id, assetId: node.assetId, kind: node.kind, tags: node.tags, locked: node.locked };
        objects.set(node.id, object);
    }
    for (const node of project.nodes) {
        const object = objects.get(node.id);
        const parent = node.parentId ? objects.get(node.parentId) ?? root : root;
        parent.add(object);
    }
    return root;
}

export async function encodeSceneGlb(project, mergedQuads) {
    const scene = buildProjectScene(project, undefined, true, true, mergedQuads);
    const exporter = new GLTFExporter();
    exporter.register(writer => ({ afterParse() {
        // The default exporter assumes the first joint is the common root. glTF
        // permits omitting this hint and infers the ancestor from the hierarchy.
        for (const skin of writer.json.skins ?? []) delete skin.skeleton;
    } }));
    return await exporter.parseAsync(scene, { binary: true, onlyVisible: true, animations: scene.animations });
}
