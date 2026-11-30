import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access, mkdir, readFile, writeFile, rename, copyFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const args=process.argv.slice(2), host=args.find(x=>x.startsWith('--host='))?.slice(7)||'manual';
if(!['workbuddy','chatgpt','both','manual'].includes(host))throw Error('Use --host=workbuddy, chatgpt, both or manual');
const [major,minor]=process.versions.node.split('.').map(Number);
if(major<22 || (major===22 && minor<18))throw Error('Node.js 22.18+ required');
const npm=process.env.npm_execpath;
function run(cmd,args,cwd=root){
 const r=spawnSync(cmd,args,{cwd,stdio:'inherit',windowsHide:true});
 if(r.error)throw r.error;
 if(r.status!==0)throw Error('Command failed: '+cmd+' '+args.join(' '));
}
async function codexCommand(){
 if(process.platform!=='win32')return ['codex'];
 const lookup=(name)=>{
  const result=spawnSync('where.exe',[name],{encoding:'utf8',windowsHide:true});
  return result.stdout?.trim().split(/\r?\n/).filter(Boolean)??[];
 };
 const [native]=lookup('codex.exe');
 if(native)return [native];
 // A global npm install places codex.cmd on PATH, with its native binary elsewhere.
 for(const shim of lookup('codex').filter(file=>/\.cmd$/i.test(file))){
  const script=join(dirname(shim),'node_modules','@openai','codex','bin','codex.js');
  if(await access(script).then(()=>true,()=>false))return [process.execPath,script];
 }
 throw Error('未找到 Codex CLI。请启动 ChatGPT 桌面端或安装 Codex CLI，再运行插件注册。');
}
if(!args.includes('--register-only')){
 if(!npm)throw Error('Start through npm run setup -- --host=workbuddy (or chatgpt)');
 const prebuilt=args.includes('--prebuilt');
 if(prebuilt)await access(join(root,'web','dist','index.html'));
 const folders=prebuilt?['.','studio/geometry']:['.','studio/geometry','director-desk','voxel-editor','web'];
 for(const folder of folders)run(process.execPath,[npm,'ci','--include=optional',...(folder==='web'?['--legacy-peer-deps']:[]),'--no-audit','--no-fund'],resolve(root,folder));
 if(!prebuilt)for(const folder of ['director-desk','voxel-editor','web'])run(process.execPath,[npm,'run','build'],resolve(root,folder));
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
 const [command,...prefix]=await codexCommand();
 run(command,[...prefix,'plugin','marketplace','add',root]);
 run(command,[...prefix,'plugin','add','fangjing-canvas@fangjing-local']);
}
const {ensureService,base,request}=await import('./client.mjs');await ensureService();
const {configured}=await request('/api/tripo/settings');
console.log('方境画布 '+base+'/dashboard');
console.log(configured ? 'Tripo 已配置。' : '请打开画布中的 Tripo 设置，填写 API Key，保存后点击测试连接。');
