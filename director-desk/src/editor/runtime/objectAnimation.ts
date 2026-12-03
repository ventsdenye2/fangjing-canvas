import { useEffect, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { create } from 'zustand';

type Clip = { name: string; duration: number };
type Playback = { clip: number; playing: boolean; loop: boolean; speed: number; time: number; seek: number };
type Entry = { source: string; clips: Clip[]; playback: Playback };
const initial: Playback = { clip: 0, playing: false, loop: true, speed: 1, time: 0, seek: 0 };
export const useObjectAnimations = create<{ entries: Record<string, Entry> }>(() => ({ entries: {} }));

export function updateObjectAnimation(id: string, patch: Partial<Playback>) {
  useObjectAnimations.setState(({ entries }) => {
    const entry = entries[id];
    if (!entry) return { entries };
    const seek = patch.time === undefined ? entry.playback.seek : entry.playback.seek + 1;
    return { entries: { ...entries, [id]: { ...entry, playback: { ...entry.playback, ...patch, seek } } } };
  });
}

export function useAnimationPlayer(id: string, source: string, clips: Clip[], apply: (clip: Clip | undefined, index: number, time: number) => void) {
  const clock = useRef({ clip: -1, time: 0, publishedTime: 0, seek: -1, source: '', playing: false });
  function removeEntry() {
    useObjectAnimations.setState(({ entries }) => {
      if (entries[id]?.source !== source) return { entries };
      const rest = { ...entries };
      delete rest[id];
      return { entries: rest };
    });
  }
  useEffect(() => removeEntry, [id, source]);
  useEffect(() => {
    if (!clips.length) { removeEntry(); return; }
    useObjectAnimations.setState(({ entries }) => {
      const previous = entries[id];
      const playback = previous?.source === source && previous.playback.clip < clips.length ? previous.playback : { ...initial };
      return { entries: { ...entries, [id]: { source, clips, playback } } };
    });
  }, [id, source, clips]);

  useFrame((_, delta) => {
    const entry = useObjectAnimations.getState().entries[id];
    if (!entry || entry.source !== source) return;
    const { playback } = entry;
    const clip = clips[playback.clip];
    const elapsed = clock.current;
    const changed = elapsed.source !== source || elapsed.clip !== playback.clip || elapsed.seek !== playback.seek;
    if (changed) {
      elapsed.source = source;
      elapsed.clip = playback.clip;
      elapsed.seek = playback.seek;
      elapsed.time = elapsed.publishedTime = playback.time;
    }
    if (clip && playback.playing && clip.duration > 0) elapsed.time += delta * playback.speed;
    const done = playback.playing && (!clip || clip.duration === 0 || !playback.loop && elapsed.time >= clip.duration);
    if (clip && elapsed.time > clip.duration) elapsed.time = playback.loop && clip.duration > 0 ? elapsed.time % clip.duration : clip.duration;
    if (changed || playback.playing) apply(clip, playback.clip, elapsed.time);
    const paused = elapsed.playing && !playback.playing;
    elapsed.playing = playback.playing && !done;
    if (done || paused || Math.abs(elapsed.time - elapsed.publishedTime) >= 0.08) {
      elapsed.publishedTime = elapsed.time;
      useObjectAnimations.setState(({ entries }) => ({ entries: { ...entries, [id]: { ...entry,
        playback: { ...playback, time: elapsed.time, playing: !done && playback.playing },
      } } }));
    }
  }, -1);
}
