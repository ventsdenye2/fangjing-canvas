import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
export const base='http://127.0.0.1:'+(process.env.FANGJING_PORT||47831);
export async function request(path,body) {
  const res=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await res.json();if(!res.ok)throw Error(data.error?.message||data.error||('HTTP '+res.status));return data;
}
export async function ensureService(){
  async function ready(){try{const r=await fetch(base+'/api/health',{signal:AbortSignal.timeout(800)});return (await r.json()).service==='fangjing-canvas';}catch{return false;}}
  if(await ready())return;
  const child=spawn(process.execPath,[fileURLToPath(new URL('./server/index.mjs',import.meta.url))],{stdio:'ignore',windowsHide:true,detached:true});child.unref();
  for(let i=0;i<60;i++){await delay(250);if(await ready())return;}
  throw Error('Local service unavailable. Run npm start in the Fangjing repository to see diagnostics.');
}
