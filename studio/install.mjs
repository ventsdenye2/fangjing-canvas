import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, writeFile, rename, copyFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const args=process.argv.slice(2), host=args.find(x=>x.startsWith('--host='))?.slice(7)||'manual';
if(!['workbuddy','chatgpt','both','manual'].includes(host))throw Error('Use --host=workbuddy, chatgpt, both or manual');
if(Number(process.versions.node.split('.')[0])<22)throw Error('Node.js 22.18+ required');
const npm=process.env.npm_execpath;
function run(cmd,args,cwd=root){
 const r=spawnSync(cmd,args,{cwd,stdio:'inherit',windowsHide:true});
 if(r.status!==0)throw Error('Command failed: '+cmd+' '+args.join(' '));
}
if(!args.includes('--register-only')){
 if(!npm)throw Error('Start through npm run setup -- --host=workbuddy (or chatgpt)');
 for(const folder of ['.','studio/geometry','director-desk','web'])run(process.execPath,[npm,'ci','--include=optional',...(folder==='web'?['--legacy-peer-deps']:[]),'--no-audit','--no-fund'],resolve(root,folder));
 for(const folder of ['director-desk','web'])run(process.execPath,[npm,'run','build'],resolve(root,folder));
}
const home=process.env.FANGJING_INSTALL_HOME||join(homedir(),'.fangjing-canvas');
await mkdir(home,{recursive:true,mode:0o700});
async function save(file,data){const temp=file+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(data,null,2)+'\n',{mode:0o600});await rename(temp,file);}
await save(join(home,'install.json'),{root});
const entry={command:process.execPath,args:[join(root,'studio','mcp.mjs')]};
await save(join(home,'workbuddy-connector.json'),{mcpServers:{'fangjing-canvas':entry}});
if(host==='workbuddy'||host==='both'){
 const file=process.env.FANGJING_WORKBUDDY_CONFIG||join(homedir(),'.workbuddy','mcp.json');
 await mkdir(dirname(file),{recursive:true});
 let config={};try{config=JSON.parse(await readFile(file,'utf8'));await copyFile(file,file+'.fangjing-backup-'+Date.now());}catch(e){if(e.code!=='ENOENT')throw e;}
 config.mcpServers??={};config.mcpServers['fangjing-canvas']=entry;await save(file,config);
}
if(host==='chatgpt'||host==='both'){
 // Use a native executable or invoke the installed npm CLI javascript directly.
 if(process.platform==='win32'){
 const lookup=spawnSync('where.exe',['codex.exe'],{encoding:'utf8',windowsHide:true});
 const exe=lookup.stdout.trim().split(/\r?\n/)[0];
 if(!exe)throw Error('Open ChatGPT Desktop plugin marketplace for this repository, or install the Codex CLI and rerun registration.');
 run(exe,['plugin','marketplace','add',root]);run(exe,['plugin','add','fangjing-canvas@fangjing-local']);
 }else{run('codex',['plugin','marketplace','add',root]);run('codex',['plugin','add','fangjing-canvas@fangjing-local']);}
}
const {ensureService,base}=await import('./client.mjs');await ensureService();
console.log('Dashboard: '+base+'/dashboard\n请在 Dashboard 的密码框填写 Tripo API Key，保存后点击测试连接。');
