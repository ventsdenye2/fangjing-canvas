import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const installHome = process.env.FANGJING_INSTALL_HOME || join(homedir(), '.fangjing-canvas');
try {
  const { root } = JSON.parse(await readFile(join(installHome, 'install.json'), 'utf8'));
  if (typeof root !== 'string' || !isAbsolute(root)) throw Error('Invalid installation root');
  await import(pathToFileURL(join(root, 'studio', 'mcp.mjs')).href);
} catch (error) {
  console.error('无法启动方境无限画布。请在项目目录运行 npm run setup -- --host=chatgpt。', error.message);
  process.exitCode = 1;
}
