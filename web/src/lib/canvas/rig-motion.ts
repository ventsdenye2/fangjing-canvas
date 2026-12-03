import {
    AnimationClip,
    Bone,
    Box3,
    BufferAttribute,
    Euler,
    Group,
    Line3,
    Matrix3,
    Matrix4,
    Mesh,
    Object3D,
    PropertyBinding,
    Quaternion,
    QuaternionKeyframeTrack,
    Skeleton,
    SkinnedMesh,
    Uint16BufferAttribute,
    Vector3,
    VectorKeyframeTrack,
    InterpolateDiscrete,
    InterpolateLinear,
} from "three";
import { resolveMediaUrl } from "@/services/file-storage";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

type Joint = { name: string; parent: number; position: number[]; rotation: number[]; scale: number[] };
type Path = "position" | "rotation" | "scale";
type Track = { joint: number; path: Path; times: number[]; values: number[]; interpolation: "STEP" | "LINEAR" | "CUBICSPLINE" };
export type MotionClip = { name: string; duration: number; tracks: Track[] };
export type Rig = { joints: Joint[]; clips: MotionClip[] };
export type Alignment = NonNullable<CanvasNodeMetadata["rigAlignment"]>;
export const originAlignment: Alignment = { offset: [0, 0, 0], angle: [0, 0, 0], scale: 1 };
type Source = NonNullable<CanvasNodeMetadata["rigSource"]>;

export async function sourceUrl(source: Source) {
    if (source.resourceId) return "/api/resources/" + encodeURIComponent(source.resourceId);
    return source.storageKey ? resolveMediaUrl(source.storageKey, source.content) : source.content || "";
}

function matrix(j: Joint) {
    return new Matrix4().compose(new Vector3().fromArray(j.position), new Quaternion().fromArray(j.rotation), new Vector3().fromArray(j.scale));
}
function unpack(m: Matrix4) {
    const p = new Vector3(),
        q = new Quaternion(),
        s = new Vector3();
    m.decompose(p, q, s);
    return { position: p.toArray(), rotation: q.normalize().toArray(), scale: s.toArray() };
}
function worlds(joints: Joint[]) {
    const out: Matrix4[] = [];
    for (const j of joints) out.push(j.parent < 0 ? matrix(j) : out[j.parent].clone().multiply(matrix(j)));
    return out;
}

export async function readMotion(source: Source) {
    const url = await sourceUrl(source);
    if (!url) throw Error("找不到骨骼或模型文件");
    const fbx = /fbx/i.test(source.mimeType || "") || /\.fbx(?:$|[?#])/i.test(url);
    const file = fbx
        ? await import("three/addons/loaders/FBXLoader.js").then(({ FBXLoader }) => new FBXLoader().loadAsync(url))
        : await Promise.all([import("three/addons/loaders/GLTFLoader.js"), import("three/addons/libs/meshopt_decoder.module.js")]).then(
              ([{ GLTFLoader }, { MeshoptDecoder }]) => new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(url),
          );
    const graph = "scene" in file ? file.scene : file;
    const animations = file.animations;
    graph.updateMatrix();
    // FBXLoader can return the file's sole transform node as its scene root.
    const ownsRootTrack = animations.some((clip) =>
        clip.tracks.some((track) => PropertyBinding.findNode(graph, PropertyBinding.parseTrackName(track.name).nodeName) === graph),
    );
    const root = graph.matrix.equals(new Matrix4()) && !ownsRootTrack ? graph : new Group().add(graph);
    root.updateMatrixWorld(true);
    let hasMesh = false;
    const wanted = new Set<Object3D>();
    const bindWorld = new Map<Object3D, Matrix4>();
    // Keep the original ancestor hierarchy so track TRS stays in the space it was authored in.
    function include(node: Object3D | undefined | null) {
        for (let current = node; current && current !== root; current = current.parent) wanted.add(current);
    }
    root.traverse((o) => {
        if ((o as Bone).isBone) include(o);
        if ((o as Mesh).isMesh) hasMesh = true;
        const mesh = o as SkinnedMesh;
        if (!mesh.isSkinnedMesh) return;
        let hasBindPose = true;
        if ("parser" in file) {
            const parser = file.parser;
            let skin: number | undefined;
            for (let node: Object3D | null = mesh; node && skin === undefined; node = node.parent) {
                const index = (parser.associations.get(node) as { nodes?: number } | undefined)?.nodes;
                if (index !== undefined) skin = parser.json.nodes[index]?.skin;
            }
            hasBindPose = skin !== undefined && parser.json.skins[skin]?.inverseBindMatrices !== undefined;
        }
        mesh.skeleton.bones.forEach((bone, i) => {
            include(bone);
            const inverse = mesh.skeleton.boneInverses[i];
            if (hasBindPose && !bindWorld.has(bone) && inverse?.determinant()) bindWorld.set(bone, inverse.clone().invert());
        });
    });
    function trackTarget(trackName: string) {
        const binding = PropertyBinding.parseTrackName(trackName);
        const node =
            binding.objectName === "bones"
                ? root.getObjectByName(String(binding.objectIndex))
                : PropertyBinding.findNode(root, binding.nodeName);
        return { binding, node: node instanceof Object3D ? node : undefined };
    }
    // Animation-only GLBs can store joints as ordinary transform nodes without a skin.
    if (!wanted.size && !hasMesh) {
        root.traverse((o) => {
            if (o.type === "Group" || o.type === "Object3D") include(o);
        });
        for (const clip of animations) for (const track of clip.tracks) include(trackTarget(track.name).node);
    }
    const bones: Object3D[] = [];
    root.traverse((o) => {
        if (wanted.has(o)) bones.push(o);
    });
    const index = new Map(bones.map((b, i) => [b, i]));
    const joints = bones.map((b, i) => {
        const parent = b.parent ? (index.get(b.parent) ?? -1) : -1;
        const p = parent < 0 ? undefined : bones[parent];
        const parentWorld = p ? bindWorld.get(p) : undefined;
        const world = bindWorld.get(b);
        if (!world) bindWorld.set(b, parentWorld ? parentWorld.clone().multiply(b.matrix) : b.matrixWorld);
        const local = world && parentWorld ? parentWorld.clone().invert().multiply(world) : (world ?? (parent < 0 ? b.matrixWorld : b.matrix));
        return { name: b.userData.name || b.name || "Joint_" + i, parent, ...unpack(local) };
    });
    const clips = animations
        .map((clip, clipIndex) => {
            const tracks: Track[] = [];
            for (const t of clip.tracks) {
                const { binding, node } = trackTarget(t.name);
                const joint = node ? index.get(node) : undefined;
                if (joint === undefined || !["position", "quaternion", "scale"].includes(binding.propertyName)) continue;
                const path: Path = binding.propertyName === "quaternion" ? "rotation" : (binding.propertyName as Path);
                const size = path === "rotation" ? 4 : 3;
                const cubic = t.values.length === t.times.length * size * 3;
                if (!cubic && t.values.length !== t.times.length * size) continue;
                tracks.push({
                    joint,
                    path,
                    times: Array.from(t.times),
                    values: Array.from(t.values),
                    interpolation: cubic ? "CUBICSPLINE" : t.getInterpolation() === InterpolateDiscrete ? "STEP" : "LINEAR",
                });
            }
            return { name: clip.name || "动作 " + (clipIndex + 1), duration: clip.duration, tracks };
        })
        .filter((clip) => clip.tracks.length);
    return { root, bones, rig: { joints, clips }, hasMesh };
}

const localName = (name: string) =>
    name
        .toLowerCase()
        .split(/[:|]/)
        .at(-1)!
        .replace(/^mixamorig\d*/, "");
const normalized = (name: string) => localName(name).replace(/[^a-z0-9]/g, "");
function role(name: string) {
    const local = localName(name);
    const n = normalized(name);
    const sideTag = /(^|[._ -])([lr])($|[._ -])/.exec(local);
    const side = n.includes("left") || sideTag?.[2] === "l" ? "left" : n.includes("right") || sideTag?.[2] === "r" ? "right" : "";
    const part = local
        .replace(/left|right/g, "")
        .replace(/(^|[._ -])[lr](?=$|[._ -])/g, "")
        .replace(/[^a-z0-9]/g, "");
    const aliases: Record<string, string> = {
        pelvis: "hips",
        rootpelvis: "hips",
        spine01: "spine",
        spine02: "spine1",
        spine03: "spine2",
        chest: "spine2",
        clavicle: "shoulder",
        upperarm: "arm",
        lowerarm: "forearm",
        thigh: "upleg",
        upperleg: "upleg",
        calf: "leg",
        shin: "leg",
        lowerleg: "leg",
        ankle: "foot",
        ball: "toebase",
        wrist: "hand",
        neck01: "neck",
    };
    return side + (aliases[part] || part);
}
export function matchBones(source: Joint[], target: Joint[], overrides: Record<string, string> = {}) {
    return source.map((j) => {
        if (Object.hasOwn(overrides, j.name)) return target.findIndex((t) => t.name === overrides[j.name]);
        for (const key of [(s: string) => s, normalized, role]) {
            const hits = target.flatMap((t, i) => (key(t.name) === key(j.name) ? [i] : []));
            if (hits.length === 1) return hits[0];
            if (hits.length > 1) return -1;
        }
        return -1;
    });
}

export function retarget(clip: MotionClip, source: Joint[], target: Joint[], mapping: number[]): MotionClip {
    const sw = worlds(source),
        tw = worlds(target);
    const rotation = (m?: Matrix4) => (m ? new Quaternion().fromArray(unpack(m).rotation) : new Quaternion());
    const height = (ms: Matrix4[]) =>
        new Box3()
            .setFromPoints(ms.map((m) => new Vector3().setFromMatrixPosition(m)))
            .getSize(new Vector3())
            .length();
    const sourceSize = height(sw),
        targetSize = height(tw);
    const ratio = sourceSize && targetSize ? targetSize / sourceSize : 1;
    const tracks = clip.tracks.map((t) => {
        const dst = mapping[t.joint];
        if (dst === undefined || dst < 0) throw Error("请匹配关节 " + source[t.joint].name);
        const a = source[t.joint],
            b = target[dst];
        const basis = rotation(tw[b.parent]).invert().multiply(rotation(sw[a.parent]));
        const end = new Quaternion()
            .fromArray(a.rotation)
            .invert()
            .multiply(basis.clone().invert())
            .multiply(new Quaternion().fromArray(b.rotation));
        const positionFrame = new Matrix3().setFromMatrix4(
            (tw[b.parent]?.clone().invert() ?? new Matrix4()).multiply(sw[a.parent] ?? new Matrix4()),
        );
        const sourcePosition = new Vector3().fromArray(a.position),
            targetPosition = new Vector3().fromArray(b.position);
        const scaleRatio = new Vector3().fromArray(b.scale).divide(new Vector3().fromArray(a.scale));
        const values = t.values.slice(),
            stride = t.path === "rotation" ? 4 : 3;
        const v = new Vector3();
        for (let k = 0; k < values.length; k += stride) {
            const tangent = t.interpolation === "CUBICSPLINE" && (k / stride) % 3 !== 1;
            if (t.path === "rotation") new Quaternion().fromArray(values, k).premultiply(basis).multiply(end).toArray(values, k);
            else {
                v.fromArray(values, k);
                if (t.path === "scale") v.multiply(scaleRatio);
                else {
                    if (!tangent) v.sub(sourcePosition);
                    v.applyMatrix3(positionFrame).multiplyScalar(ratio);
                    if (!tangent) v.add(targetPosition);
                }
                v.toArray(values, k);
            }
        }
        return { ...t, joint: dst, values };
    });
    if (!tracks.length) throw Error("动作没有可绑定的骨骼轨道");
    if (new Set(tracks.map((t) => t.joint + "/" + t.path)).size !== tracks.length) throw Error("多个动作关节指向同一目标，请检查映射");
    return { ...clip, tracks };
}

export function alignJoints(joints: Joint[], alignment: Alignment) {
    const q = new Quaternion().setFromEuler(new Euler(...(alignment.angle.map((a) => (a * Math.PI) / 180) as [number, number, number])));
    const transform = new Matrix4().compose(new Vector3().fromArray(alignment.offset), q, new Vector3().setScalar(alignment.scale));
    return joints.map((j) => (j.parent < 0 ? { ...j, ...unpack(transform.clone().multiply(matrix(j))) } : j));
}

export function defaultAlignment(joints: Joint[], root: Object3D): Alignment {
    const from = new Box3().setFromPoints(worlds(joints).map((m) => new Vector3().setFromMatrixPosition(m)));
    const to = new Box3();
    root.updateMatrixWorld(true);
    root.traverse((object) => {
        const mesh = object as Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.computeBoundingBox();
        if (mesh.geometry.boundingBox) to.union(mesh.geometry.boundingBox.clone().applyMatrix4(meshBindMatrix(mesh)));
    });
    const h = from.max.y - from.min.y;
    if (!Number.isFinite(h) || !h || to.isEmpty()) return originAlignment;
    const scale = (to.max.y - to.min.y) / h || 1;
    return { scale, angle: [0, 0, 0], offset: to.getCenter(new Vector3()).sub(from.getCenter(new Vector3()).multiplyScalar(scale)).toArray() };
}

export function disposeMotion(root: Object3D) {
    root.traverse((o) => {
        const mesh = o as Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            for (const v of Object.values(m)) if (v && typeof v === "object" && "isTexture" in v) (v as { dispose(): void }).dispose();
            m.dispose();
        }
    });
}

function meshBindMatrix(mesh: Mesh) {
    const skin = mesh as SkinnedMesh;
    return skin.isSkinnedMesh ? skin.bindMatrix : mesh.matrixWorld;
}

export function bindMeshes(root: Object3D, joints: Joint[], existing: Object3D[], reuse: boolean) {
    const parent = new Group();
    parent.add(root);
    parent.updateMatrixWorld(true);
    if (reuse && existing.length === joints.length && existing.length) {
        let unbound = false;
        root.traverse((o) => {
            if ((o as Mesh).isMesh && !(o as SkinnedMesh).isSkinnedMesh) unbound = true;
        });
        if (!unbound) return { root: parent, bones: existing };
    }
    const bones = joints.map((j) => {
        const b = new Bone();
        b.name = j.name;
        b.position.fromArray(j.position);
        b.quaternion.fromArray(j.rotation);
        b.scale.fromArray(j.scale);
        return b;
    });
    joints.forEach((j, i) => (j.parent < 0 ? parent : bones[j.parent]).add(bones[i]));
    parent.updateMatrixWorld(true);
    const skeleton = new Skeleton(bones);
    const centers = bones.map((b) => b.getWorldPosition(new Vector3()));
    const segments = joints.flatMap((j, i) => (j.parent < 0 ? [] : [{ index: j.parent, line: new Line3(centers[j.parent], centers[i]) }]));
    const meshes: Mesh[] = [];
    root.traverse((o) => {
        if ((o as Mesh).isMesh) meshes.push(o as Mesh);
    });
    const existingIndices = new Map(existing.map((object, i) => [object, i]));
    const v = new Vector3(),
        hit = new Vector3();
    for (const mesh of meshes) {
        const geometry = mesh.geometry.clone(),
            pos = geometry.getAttribute("position");
        const old = mesh as SkinnedMesh;
        const sourceJoints = old.isSkinnedMesh ? old.skeleton.bones.map((b) => existingIndices.get(b)) : [];
        const sourceBind = meshBindMatrix(mesh).clone();
        const indices = new Uint16Array(pos.count * 4),
            weights = new Float32Array(pos.count * 4);
        const oldIndices = geometry.getAttribute("skinIndex"),
            oldWeights = geometry.getAttribute("skinWeight");
        for (let i = 0; i < pos.count; i++) {
            if (reuse && oldIndices && oldWeights && sourceJoints.length) {
                for (let c = 0; c < 4; c++) {
                    const weight = oldWeights.getComponent(i, c);
                    const joint = sourceJoints[oldIndices.getComponent(i, c)];
                    if (weight && joint === undefined) throw Error("模型包含缺失的加权骨骼");
                    indices[i * 4 + c] = joint ?? 0;
                    weights[i * 4 + c] = weight;
                }
            } else {
                v.fromBufferAttribute(pos, i).applyMatrix4(sourceBind);
                let best = Infinity,
                    owner = 0;
                for (let joint = 0; joint < centers.length; joint++) {
                    const distance = v.distanceToSquared(centers[joint]);
                    if (distance < best) {
                        best = distance;
                        owner = joint;
                    }
                }
                for (const s of segments) {
                    const d = s.line.closestPointToPoint(v, true, hit).distanceToSquared(v);
                    if (d < best) {
                        best = d;
                        owner = s.index;
                    }
                }
                indices[i * 4] = owner;
                weights[i * 4] = 1;
            }
        }
        geometry.setAttribute("skinIndex", new Uint16BufferAttribute(indices, 4));
        geometry.setAttribute("skinWeight", new BufferAttribute(weights, 4));
        const skin = new SkinnedMesh(geometry, mesh.material);
        skin.name = mesh.name;
        skin.position.copy(mesh.position);
        skin.quaternion.copy(mesh.quaternion);
        skin.scale.copy(mesh.scale);
        skin.morphTargetDictionary = mesh.morphTargetDictionary;
        skin.morphTargetInfluences = mesh.morphTargetInfluences;
        const holder = mesh.parent!;
        holder.add(skin);
        skin.updateWorldMatrix(true, false);
        skin.bind(skeleton, sourceBind);
        for (const child of [...mesh.children]) skin.add(child);
        holder.remove(mesh);
        mesh.geometry.dispose();
    }
    existing.forEach((b) => {
        b.name = "previous_" + b.uuid;
    });
    return { root: parent, bones };
}

export async function bakeGlb(root: Object3D, bones: Object3D[], clips: MotionClip[]) {
    const { GLTFExporter } = await import("three/addons/exporters/GLTFExporter.js");
    const animations = clips.map(
        (c) =>
            new AnimationClip(
                c.name,
                c.duration,
                c.tracks.map((t) => {
                    const K = t.path === "rotation" ? QuaternionKeyframeTrack : VectorKeyframeTrack;
                    const track = new K(
                        bones[t.joint].uuid + "." + (t.path === "rotation" ? "quaternion" : t.path),
                        t.times,
                        t.values,
                        t.interpolation === "STEP" ? InterpolateDiscrete : InterpolateLinear,
                    );
                    // GLTFExporter detects glTF cubic spline tracks through the loader's factory marker.
                    if (t.interpolation === "CUBICSPLINE")
                        Object.assign(track, {
                            createInterpolant: Object.assign(
                                () => {
                                    throw Error("Cubic interpolation is evaluated by the glTF reader");
                                },
                                { isInterpolantFactoryMethodGLTFCubicSpline: true },
                            ),
                        });
                    return track;
                }),
            ),
    );
    const exporter = new GLTFExporter();
    exporter.register((writer) => ({
        afterParse() {
            const { skins } = (writer as unknown as { json: { skins?: { skeleton?: number }[] } }).json;
            for (const skin of skins ?? []) delete skin.skeleton;
        },
    }));
    const binary = await exporter.parseAsync(root, { binary: true, animations, onlyVisible: false });
    return new Blob([binary as ArrayBuffer], { type: "model/gltf-binary" });
}

export const motionSource = (node: CanvasNodeData): Source => node.metadata?.rigSource || node.metadata || {};
