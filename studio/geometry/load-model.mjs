import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import sharp from 'sharp';

const directory = name => name.slice(0, name.lastIndexOf('/') + 1);
const decoder = new TextDecoder();

function normalize(name) {
  let parts = [];
  for (const part of name.replaceAll('\\', '/').split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/').toLowerCase();
}

function localDependencies(files) {
  const paths = new Map();
  const basenames = new Map();
  for (const file of files) {
    const path = normalize(file.name);
    const basename = path.split('/').at(-1);
    if (paths.has(path)) throw Error('上传包含重复路径 ' + file.name);
    paths.set(path, file);
    basenames.set(basename, basenames.has(basename) ? null : file);
  }
  return reference => {
    if (/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(reference)) return undefined;
    let decoded = reference;
    try { decoded = decodeURIComponent(reference); } catch { /* Literal percent in a local filename. */ }
    const path = normalize(decoded);
    return paths.get(path) ?? basenames.get(path.split('/').at(-1));
  };
}

function dataUri(reference) {
  const match = /^data:[^,]*?(;base64)?,([\s\S]*)$/i.exec(reference);
  if (!match) return undefined;
  return match[1] ? Buffer.from(match[2], 'base64') : Buffer.from(decodeURIComponent(match[2]));
}

export async function loadModel(files, main, warn) {
  const lookup = localDependencies(files);
  const mainDirectory = directory(main.name.replaceAll('\\', '/'));
  const readLocal = reference => dataUri(reference) ?? lookup(reference)?.data;
  const images = new Map();
  let decodedPixels = 0;
  const image = (key, read) => {
    if (!images.has(key)) {
      if (images.size >= 128) throw Error('贴图数量超过 128 张');
      images.set(key, Promise.resolve().then(async () => {
        try {
          const bytes = await read();
          if (!bytes?.byteLength) throw Error('missing image');
          const pixels = sharp(bytes instanceof ArrayBuffer ? Buffer.from(bytes) : bytes, { limitInputPixels: 16_777_216 });
          const { width, height } = await pixels.metadata();
          if (decodedPixels + width * height > 33_554_432) throw Error('texture memory budget');
          decodedPixels += width * height;
          return await pixels.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        } catch {
          warn('无法读取贴图 ' + String(key).slice(0, 120) + '，已使用材质底色。');
          return null;
        }
      }));
    }
    return images.get(key);
  };

  if (/\.obj$/i.test(main.name)) {
    const text = decoder.decode(main.data);
    const obj = new OBJLoader();
    const pending = [];
    const references = [...text.matchAll(/^\s*mtllib[ \t]+([^\r\n]+)/gim)].map(match => match[1].trim());
    const libraries = references.length
      ? references.map(reference => {
          const file = lookup(mainDirectory + reference);
          if (!file) warn('找不到材质库 ' + reference + '，已使用默认颜色。');
          return file;
        }).filter(Boolean)
      : files.filter(file => /\.mtl$/i.test(file.name));
    const creators = libraries.map(file => {
      const creator = new MTLLoader().parse(decoder.decode(file.data), directory(file.name.replaceAll('\\', '/')));
      creator.loadTexture = url => {
        const texture = new THREE.Texture();
        pending.push(image(url, () => readLocal(url)).then(result => {
          if (result) texture.image = { data: result.data, width: result.info.width, height: result.info.height };
        }));
        return texture;
      };
      return creator;
    });
    if (creators.length) {
      obj.setMaterials({
        create(name) {
          const creator = creators.find(candidate => Object.hasOwn(candidate.materialsInfo, name));
          return creator?.create(name);
        },
      });
    }
    const scene = obj.parse(text);
    await Promise.all(pending);
    return { scene, animations: [] };
  }

  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  loader.register(parser => {
    const embeddedBuffer = parser.loadBuffer.bind(parser);
    parser.loadBuffer = async index => {
      const entry = parser.json.buffers[index];
      if (entry.uri === undefined) return await embeddedBuffer(index);
      const bytes = readLocal(entry.uri.startsWith('data:') ? entry.uri : mainDirectory + entry.uri);
      if (!bytes || bytes.byteLength < entry.byteLength) throw Error('找不到完整的 GLB 依赖 ' + entry.uri.slice(0, 120));
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    };
    // Preserve the loader's sampler, material and UV-transform handling.
    parser.loadImageSource = async index => {
      const entry = parser.json.images[index];
      const key = entry.uri ? entry.uri : 'GLB 图片 ' + (index + 1);
      const result = await image(key, () => entry.bufferView === undefined
        ? readLocal(entry.uri.startsWith('data:') ? entry.uri : mainDirectory + entry.uri)
        : parser.getDependency('bufferView', entry.bufferView));
      if (!result) throw Error('Failed to load image');
      return new THREE.DataTexture(result.data, result.info.width, result.info.height);
    };
    return { name: 'FANGJING_headless_images' };
  });
  const buffer = main.data.buffer.slice(main.data.byteOffset, main.data.byteOffset + main.data.byteLength);
  return await loader.parseAsync(buffer, mainDirectory);
}
