import { decodeSourceFiles } from './source-codec';
import type { ModelSource, Project } from './types';

function encodeFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

export async function convertEmbeddedSource(source: ModelSource, resolution: number, mode: 'shell' | 'solid', signal: AbortSignal) {
  const files = await decodeSourceFiles(source.files);
  const payload = await Promise.all(files.map(async (file, index) => ({
    name: file.name.split(/[\\/]/).pop() || file.name,
    relativePath: source.files[index].name,
    data: await encodeFile(file),
  })));
  signal.throwIfAborted();
  const response = await fetch('/api/voxel/editor-convert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: payload, resolution, mode, name: source.name.replace(/\.(glb|obj)$/i, '') }),
    signal,
  });
  const result = await response.json().catch(() => null) as { project?: Project; warnings?: string[]; error?: string } | null;
  if (!response.ok || !result?.project) throw new Error(result?.error || '本地体素转换失败。');
  return { project: result.project, warnings: result.warnings ?? [] };
}
