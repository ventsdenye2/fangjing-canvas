import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { FjModel, FjScene, Vec, VoxelAsset } from "@/services/api/fangjing";

export type VoxelHit = { cell: Vec; face: Vec; nodeId: string; color: string };
type Props = { models: FjModel[]; model?: FjModel; scene?: FjScene; selectedInstance?: string; onVoxel: (hit: VoxelHit) => void; onInstance: (id: string) => void; onGround: (position: Vec) => void };
const neighbors: Vec[] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];

function assetMesh(asset: VoxelAsset, geometry: THREE.BoxGeometry, material: THREE.MeshStandardMaterial) {
    const surface: { cell: Vec; color: string }[] = [];
    for (const key in asset.cells) {
        const cell = key.split(",").map(Number) as Vec;
        if (neighbors.some(([x, y, z]) => !asset.cells[`${cell[0] + x},${cell[1] + y},${cell[2] + z}`])) surface.push({ cell, color: asset.cells[key] });
    }
    const mesh = new THREE.InstancedMesh(geometry, material, surface.length);
    const matrix = new THREE.Matrix4();
    const color = new THREE.Color();
    surface.forEach(({ cell, color: value }, index) => {
        matrix.makeScale(asset.voxelSize, asset.voxelSize, asset.voxelSize);
        matrix.setPosition(...(cell.map((v, axis) => asset.origin[axis] + (v + 0.5) * asset.voxelSize) as Vec));
        mesh.setMatrixAt(index, matrix);
        mesh.setColorAt(index, color.set(value));
    });
    mesh.userData.surface = surface;
    return mesh;
}

function applyTransform(object: THREE.Object3D, item: { position: Vec; rotation: Vec; scale: Vec }) {
    object.position.set(...item.position);
    object.rotation.set(...(item.rotation.map(THREE.MathUtils.degToRad) as Vec));
    object.scale.set(...item.scale);
}

function modelGroup(model: FjModel, geometry: THREE.BoxGeometry, material: THREE.MeshStandardMaterial, instanceId?: string) {
    const root = new THREE.Group();
    const groups = new Map(model.project.nodes.map((node) => [node.id, new THREE.Group()]));
    for (const node of model.project.nodes) {
        const group = groups.get(node.id)!;
        ((node.parentId && groups.get(node.parentId)) || root).add(group);
        applyTransform(group, node);
        group.visible = node.visible;
        const asset = model.project.assets.find(({ id }) => id === node.assetId);
        if (!asset) continue;
        const mesh = assetMesh(asset, geometry, material);
        mesh.userData.nodeId = node.id;
        mesh.userData.instanceId = instanceId;
        mesh.userData.locked = node.locked;
        group.add(mesh);
    }
    return root;
}

export default function VoxelViewport(props: Props) {
    const host = useRef<HTMLDivElement>(null);
    const handlers = useRef(props);
    handlers.current = props;
    const [error, setError] = useState("");
    const contentKey = props.scene
        ? `${JSON.stringify(props.scene)}:${props.scene.instances.map(({ modelId }) => props.models.find(({ id }) => id === modelId)?.project.updatedAt || "").join(",")}`
        : `${props.model?.id || ""}:${props.model?.project.updatedAt || ""}`;
    const runtime = useRef<{ world: THREE.Scene; content: THREE.Group; geometry: THREE.BoxGeometry; material: THREE.MeshStandardMaterial; camera: THREE.PerspectiveCamera; controls: OrbitControls; focused: string; outline?: THREE.BoxHelper } | null>(null);

    useEffect(() => {
        const element = host.current!;
        let renderer: THREE.WebGLRenderer;
        try {
            renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        } catch {
            setError("浏览器无法启动 WebGL。你仍可通过检视面板输入坐标。");
            return;
        }
        const world = new THREE.Scene();
        const content = new THREE.Group();
        const camera = new THREE.PerspectiveCamera(42, 1, 0.001, 10000);
        const controls = new OrbitControls(camera, renderer.domElement);
        camera.position.set(4, 3, 4);
        controls.enableDamping = true;
        controls.update();
        const grid = new THREE.GridHelper(100, 100, 0x65748b, 0x394156);
        grid.material.transparent = true;
        grid.material.opacity = 0.31;
        const light = new THREE.DirectionalLight(0xffffff, 2.4);
        light.position.set(-3, 8, 6);
        world.add(content, grid, light, new THREE.HemisphereLight(0xdbe7fe, 0x4b445b, 2.2));
        const geometry = new THREE.BoxGeometry(1, 1, 1);
        const material = new THREE.MeshStandardMaterial({ roughness: 0.82 });
        runtime.current = { world, content, geometry, material, camera, controls, focused: "" };
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.domElement.setAttribute("aria-label", "可旋转的体素三维视图");
        element.append(renderer.domElement);
        const resize = new ResizeObserver(() => {
            const { clientWidth, clientHeight } = element;
            if (clientWidth && clientHeight) {
                renderer.setSize(clientWidth, clientHeight, false);
                camera.aspect = clientWidth / clientHeight;
                camera.updateProjectionMatrix();
            }
        });
        resize.observe(element);
        renderer.setAnimationLoop(() => {
            controls.update();
            renderer.render(world, camera);
        });
        const ray = new THREE.Raycaster();
        const start = new THREE.Vector2();
        const down = (event: PointerEvent) => start.set(event.clientX, event.clientY);
        const pick = (event: PointerEvent) => {
            if (event.button !== 0 || start.distanceTo(new THREE.Vector2(event.clientX, event.clientY)) > 5) return;
            const rect = renderer.domElement.getBoundingClientRect();
            ray.setFromCamera(new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2), camera);
            const hit = ray.intersectObject(content, true).find(({ object }) => {
                for (let current: THREE.Object3D | null = object; current; current = current.parent) if (!current.visible) return false;
                return true;
            });
            if (hit?.object.userData.instanceId) handlers.current.onInstance(hit.object.userData.instanceId);
            else if (hit?.instanceId != null && hit.face && !hit.object.userData.locked) {
                const { surface, nodeId } = hit.object.userData;
                handlers.current.onVoxel({ ...surface[hit.instanceId], nodeId, face: hit.face.normal.toArray() });
            } else if (handlers.current.scene) {
                const target = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
                if (target) handlers.current.onGround(target.toArray().map((v) => Math.round(v * 100) / 100) as Vec);
            }
        };
        renderer.domElement.addEventListener("pointerdown", down);
        renderer.domElement.addEventListener("pointerup", pick);
        return () => {
            resize.disconnect();
            renderer.setAnimationLoop(null);
            renderer.domElement.removeEventListener("pointerdown", down);
            renderer.domElement.removeEventListener("pointerup", pick);
            renderer.domElement.remove();
            controls.dispose();
            content.traverse((object) => {
                if (object instanceof THREE.InstancedMesh) object.dispose();
            });
            runtime.current?.outline?.dispose();
            geometry.dispose();
            material.dispose();
            grid.dispose();
            renderer.dispose();
            runtime.current = null;
        };
    }, []);

    useEffect(() => {
        const view = runtime.current;
        if (!view) return;
        const { content, geometry, material, camera, controls } = view;
        content.traverse((object) => {
            if (object instanceof THREE.InstancedMesh) object.dispose();
        });
        content.clear();
        if (props.scene) {
            const groups = new Map(props.scene.instances.map((entry) => [entry.id, new THREE.Group()]));
            for (const instance of props.scene.instances) {
                const group = groups.get(instance.id)!;
                group.name = instance.id;
                group.visible = instance.visible !== false;
                applyTransform(group, instance);
                ((instance.parentId && groups.get(instance.parentId)) || content).add(group);
                const model = props.models.find(({ id }) => id === instance.modelId);
                if (model) group.add(modelGroup(model, geometry, material, instance.id));
            }
        } else if (props.model) content.add(modelGroup(props.model, geometry, material));
        const focused = props.scene?.id || props.model?.id || "";
        if (focused !== view.focused) {
            view.focused = focused;
            const sphere = new THREE.Box3().setFromObject(content).getBoundingSphere(new THREE.Sphere());
            const radius = Math.max(0.12, sphere.radius || 1);
            controls.target.copy(sphere.center);
            camera.position.copy(sphere.center).addScaledVector(new THREE.Vector3(1, 0.8, 1), radius * 2.1);
            controls.update();
        }
    }, [contentKey]);

    useEffect(() => {
        const view = runtime.current;
        if (!view) return;
        if (view.outline) {
            view.outline.removeFromParent();
            view.outline.dispose();
            view.outline = undefined;
        }
        const instance = props.selectedInstance && view.content.getObjectByName(props.selectedInstance);
        if (instance) {
            view.outline = new THREE.BoxHelper(instance, 0x9fbcff);
            view.world.add(view.outline);
        }
    }, [props.selectedInstance, contentKey]);

    return (
        <div className="fj-viewport-host" ref={host}>
            {error && <p className="fj-render-error">{error}</p>}
        </div>
    );
}
