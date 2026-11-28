import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const file=join(process.env.FANGJING_INSTALL_HOME||join(homedir(),'.fangjing-canvas'),'install.json');
const {root}=JSON.parse(await readFile(file,'utf8'));
await import(pathToFileURL(join(root,'studio','mcp.mjs')).href);
