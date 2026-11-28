import { Euler, Matrix4, Quaternion, Vector3, MathUtils } from 'three';

function matrix(transform) {
  const position = new Vector3(...transform.position);
  const rotation = new Euler(...transform.rotation.map(MathUtils.degToRad));
  const scale = new Vector3(...transform.scale);
  return new Matrix4().compose(position, new Quaternion().setFromEuler(rotation), scale);
}

export function combineTransform(parent, child) {
  const composed = matrix(parent).multiply(matrix(child));
  const position = new Vector3();
  const rotation = new Quaternion();
  const scale = new Vector3();
  if (composed.determinant() === 0) throw Error('场景组或子对象的缩放为零，无法保留拆组后的变换');
  composed.decompose(position, rotation, scale);
  const recomposed = new Matrix4().compose(position, rotation, scale);
  const magnitude = Math.max(1, ...composed.elements.slice(0, 12).map(Math.abs));
  if (composed.elements.some((value, index) => Math.abs(value - recomposed.elements[index]) > magnitude * 1e-8)) {
    throw Error('场景组的非均匀缩放和子对象旋转形成了剪切，无法用位置、旋转和缩放保留拆组后的形状');
  }
  return {
    position: position.toArray(),
    rotation: new Euler().setFromQuaternion(rotation).toArray().slice(0, 3).map(MathUtils.radToDeg),
    scale: scale.toArray(),
  };
}
