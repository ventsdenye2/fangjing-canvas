import { extname } from 'node:path';

const fileExtensions = /\.(?:glb|gltf|fbx|obj|stl|usdz|3mf|vxlproj|zip|json|jpg|jpeg|png|webp|gif|mp4|webm|mp3|wav|ogg|txt|md)$/i;
const defaultTitles = /^(?:3d\s*模型|模型|生成的?模型|生成的?3d(?:模型)?|3d\s*model|generated\s*(?:3d|model)|model|untitled)$/i;
const providerTitle = /^(?:tripo-|rig-check-)(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{24,})(?:[-_][a-z0-9_-]+)?(?:\.[a-z0-9]+)?$/i;
const roles = {
    'animations/rig-check': '骨骼检测', 'animations/rig': '绑定模型', 'animations/retarget': '动画模型',
    'models/texture': '材质模型', 'models/convert': '格式转换', 'mesh/segment': '分割模型', 'mesh/complete': '修复模型',
    'mesh/decimate': '低面数模型', 'mesh/uv': 'UV 展开', 'generation/image-to-multiview': '多视图',
    'generation/edit-multiview': '编辑多视图', 'generation/text-to-image': '生成图', 'generation/image-to-image': '编辑图',
};
const views = { front: '正视图', back: '后视图', left: '左视图', right: '右视图', top: '俯视图', bottom: '仰视图' };

export function assetTitle(name) {
    return typeof name === 'string' ? name.replace(fileExtensions, '') : '';
}

function cleanTitle(name) {
    return assetTitle(name).normalize('NFC').replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ').replace(/\s+/gu, ' ').trim().replace(/^\.+|\.+$/gu, '').trim();
}

export function renamedFile(name, previous) {
    const extension = extname(previous);
    const supplied = extension && typeof name === 'string' && name.toLowerCase().endsWith(extension.toLowerCase()) ? name.slice(0, -extension.length) : name;
    const title = cleanTitle(supplied);
    return title ? `${title}${extension}` : '';
}

function meaningful(value) {
    const title = cleanTitle(value);
    return title && !defaultTitles.test(title) && !providerTitle.test(title) ? title : '';
}

function summarizePrompt(prompt) {
    const subject = meaningful(prompt).replace(/^(?:(?:请帮我|帮我|给我|请)\s*)?(?:(?:生成|制作|创建|建模|做)\s*)?(?:出?一[个只件套幅]\s*)?/u, '')
        .replace(/^(?:please\s+)?(?:generate|create|make|model)\s+(?:(?:a|an|the)\s+)?/i, '');
    return Array.from(subject.split(/[。！？！?\n]/u)[0].trim()).slice(0, 40).join('');
}

export function tripoTitle(input, sourceAssets, node) {
    const explicit = cleanTitle(input.name);
    if (explicit) return explicit;
    const role = roles[input.operation] || '3D 模型';
    const subject = summarizePrompt(input.prompt) || sourceAssets.map(({ name }) => meaningful(name)).find(Boolean) || meaningful(node?.title);
    if (!subject) return role;
    return input.operation || !input.prompt?.trim() ? `${subject} · ${role}` : subject;
}

export function tripoFilename(title, output, index, count) {
    const extension = extname(output.name);
    const match = output.name.match(/(?:^|[-_])(front|back|left|right|top|bottom)(?:[-_](?:image|view))?\.[^./]+$/i);
    const role = match ? views[match[1].toLowerCase()] : count > 1 ? `结果 ${index + 1}` : '';
    return `${title}${role ? ` · ${role}` : ''}${extension}`;
}

export function automaticNodeTitle(node, previousAsset) {
    const title = node.title?.trim();
    return !title || title === node.metadata?.assetAutoTitle || title === previousAsset?.name || title === assetTitle(previousAsset?.name)
        || defaultTitles.test(title) || providerTitle.test(title);
}
