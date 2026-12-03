import { useEffect, useMemo, useState } from 'react';
import { Color } from 'three';
import { inVoxelBox, type VoxelBox } from '../core/voxel-box';
import type { Vec3, VoxelAsset, VoxelRig } from '../core/types';
import { alignRig, fitRig, jointColor, type RigAlignment } from '../core/voxel-rig';
import { assignVoxelOwnersAsync } from '../core/worker-mesh';

export type BindingPreview = { asset: VoxelAsset; rig: VoxelRig; tinted?: VoxelAsset };

export default function BindingPanel({ asset, source, locked, box, cell, onPreview, onApply, onError }: {
  asset: VoxelAsset;
  source: VoxelRig | null;
  locked: boolean;
  box?: VoxelBox;
  cell: Vec3 | null;
  onPreview: (preview: BindingPreview | null) => void;
  onApply: (rig: VoxelRig, owners: Record<string, number>) => void;
  onError: (error: string) => void;
}) {
  const [alignment, setAlignment] = useState<RigAlignment | null>(() => source && !asset.rig ? fitRig(asset, source) : null);
  const [visible, setVisible] = useState(Boolean(alignment));
  const [colors, setColors] = useState(true);
  const [joint, setJoint] = useState(0);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ asset: VoxelAsset; rig: VoxelRig; owners: Record<string, number> } | null>(null);
  const rig = useMemo(() => alignment && source ? alignRig(source, alignment) : asset.rig, [alignment, source, asset.rig]);
  const validDraft = draft?.asset === asset && draft.rig === rig ? draft : null;
  const owners = alignment ? validDraft?.owners : asset.owners;
  const ownershipView = useMemo(() => {
    if (!visible || !colors || !owners || !rig) return undefined;
    const muted = new Color('#707780');
    const shades = rig.joints.map((_, index) => {
      const color = new Color(jointColor(index));
      if (index !== joint) color.lerp(muted, 0.8);
      return '#' + color.getHexString();
    });
    const cells: Record<string, string> = {};
    let count = 0;
    for (const key in asset.cells) {
      if (owners[key] === joint) count++;
      cells[key] = shades[owners[key]] ?? asset.cells[key];
    }
    return { tinted: { ...asset, cells }, count };
  }, [asset, owners, visible, colors, rig, joint]);
  const tinted = ownershipView?.tinted;
  useEffect(() => {
    onPreview(visible && rig ? { asset, rig, tinted } : null);
    return () => onPreview(null);
  }, [asset, onPreview, rig, tinted, visible]);
  const cellKey = cell?.join(',');
  const cellJoint = cellKey ? owners?.[cellKey] : undefined;

  async function autoAssign() {
    if (!rig || !alignment) return;
    setBusy(true);
    try {
      const owners = await assignVoxelOwnersAsync({ ...asset, owners: undefined }, rig);
      setDraft({ asset, rig, owners });
      setVisible(true);
      setColors(true);
    } catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  function assign(keys: string[]) {
    if (!rig || !owners || !rig.joints[joint] || !keys.length) return;
    const next = { ...owners };
    for (const key of keys) next[key] = joint;
    if (alignment) setDraft({ asset, rig, owners: next });
    else onApply(rig, next);
  }

  return <section className="inspector-section" aria-label="骨架绑定">
    <h3>骨架绑定</h3>
    {source && !alignment && <button className="wide" disabled={locked} onClick={() => { setAlignment(fitRig(asset, source)); setVisible(true); }}>对齐关联骨架</button>}
    {alignment && source && <>
      {(['position', 'rotation'] as const).map(field => <div className="transform-field" key={field}>
        <span>{field === 'position' ? '骨架位置' : '骨架旋转（度）'}</span>
        <div>{['X', 'Y', 'Z'].map((axis, index) => <label key={axis}><small>{axis}</small><input type="number" step={field === 'position' ? asset.voxelSize : 1} aria-label={`${field === 'position' ? '骨架位置' : '骨架旋转'} ${axis}`} disabled={busy || locked} value={alignment[field][index]} onChange={event => {
          const value = event.target.valueAsNumber;
          if (Number.isFinite(value)) setAlignment({ ...alignment, [field]: alignment[field].map((component, axis) => axis === index ? value : component) as Vec3 });
        }} /></label>)}</div>
      </div>)}
      <label className="stack-label">骨架缩放<input type="number" step="any" disabled={busy || locked} value={alignment.scale} onChange={event => {
        if (event.target.valueAsNumber > 0 && Number.isFinite(event.target.valueAsNumber)) setAlignment({ ...alignment, scale: event.target.valueAsNumber });
      }} /></label>
      <div className="button-row"><button disabled={busy || locked} onClick={() => setAlignment(fitRig(asset, source))}>适配模型</button><button disabled={busy || locked} onClick={() => void autoAssign()}>{busy ? '正在分配…' : '预览自动分配'}</button></div>
      <div className="button-row"><button className="primary" disabled={!validDraft || locked || busy} onClick={() => {
        if (!validDraft) return;
        onApply(validDraft.rig, validDraft.owners);
        setAlignment(null); setDraft(null);
      }}>确认绑定</button><button disabled={busy} onClick={() => { setAlignment(null); setDraft(null); }}>取消对齐</button></div>
    </>}
    {rig && <label><input type="checkbox" checked={visible} onChange={event => setVisible(event.target.checked)} /> 显示骨架</label>}
    {owners && visible && rig && <>
      <label><input type="checkbox" checked={colors} onChange={event => setColors(event.target.checked)} /> 显示骨骼归属颜色</label>
      {colors && <>
        <p className="muted">单击选中体素，或使用 3D 框选选择一组体素。</p>
        <label className="stack-label">目标骨骼 <select value={joint} style={{ color: jointColor(joint) }} onChange={event => setJoint(Number(event.target.value))}>
          {rig.joints.map((item, index) => <option key={index} value={index}>{item.name || `骨骼 ${index + 1}`}</option>)}
        </select></label>
        <p role="status" aria-label="骨骼控制体素数">{rig.joints[joint]?.name} · {ownershipView?.count ?? 0} 个体素</p>
        {cellJoint !== undefined && <p className="muted">选中 {cellKey} · {rig.joints[cellJoint]?.name || `骨骼 ${cellJoint + 1}`}</p>}
        <div className="button-row">
          <button disabled={locked || !cellKey || cellJoint === undefined} onClick={() => { if (cellKey) assign([cellKey]); }}>赋予选中体素</button>
          <button disabled={locked || !box} onClick={() => { if (box) assign(Object.keys(asset.cells).filter(key => inVoxelBox(key.split(',').map(Number), box))); }}>赋予框选体素</button>
        </div>
      </>}
    </>}
  </section>;
}
