import { updateObjectAnimation, useObjectAnimations } from '../runtime/objectAnimation';

export function AnimationInspector({ objectId }: { objectId: string }) {
  const entry = useObjectAnimations(state => state.entries[objectId]);
  if (!entry) return null;
  const { playback, clips } = entry;
  const clip = clips[playback.clip];
  return <section className="voxel-inspector-group" aria-label="动画">
    <h3>动画</h3>
    <div className="voxel-inspector-row"><label>片段 <select value={playback.clip} onChange={event => updateObjectAnimation(objectId, { clip: Number(event.target.value), time: 0, playing: false })}>
      <option value={-1}>绑定姿势</option>
      {clips.map((item, index) => <option key={index} value={index}>{item.name || `动画 ${index + 1}`}</option>)}
    </select></label></div>
    <div className="voxel-inspector-row">
      <button className="ui-button" disabled={!clip || clip.duration === 0} onClick={() => updateObjectAnimation(objectId, {
        playing: !playback.playing, ...(!playback.playing && playback.time >= (clip?.duration ?? 0) && { time: 0 }),
      })}>{playback.playing ? '暂停' : '播放'}</button>
      <button className="ui-button" disabled={!clip} onClick={() => updateObjectAnimation(objectId, { playing: false, time: 0 })}>回到开头</button>
      <label><input type="checkbox" checked={playback.loop} onChange={event => updateObjectAnimation(objectId, { loop: event.target.checked })} />循环</label>
    </div>
    {clip && <div className="voxel-inspector-row">
      <input aria-label="动画时间" type="range" min={0} max={clip.duration} step="any" value={Math.min(playback.time, clip.duration)} onChange={event => updateObjectAnimation(objectId, { time: Number(event.target.value), playing: false })} />
      <output>{playback.time.toFixed(2)} / {clip.duration.toFixed(2)} 秒</output>
    </div>}
    <div className="voxel-inspector-row"><label>速度 <select value={playback.speed} onChange={event => updateObjectAnimation(objectId, { speed: Number(event.target.value) })}>
      {[0.25, 0.5, 1, 1.5, 2].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
    </select></label></div>
  </section>;
}
