import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createInterface,type Interface} from 'node:readline';
import {resolve} from 'node:path';
import {HttpError} from './errors.js';
import type {Box} from './types.js';

export interface PixelSeed {key:string;box:Box;frameId:number;owner?:number}
export interface PixelFrame {frameId:number;boxes:{key:string;box:Box}[];processingMs:number}

/** A separate, bounded geometry process; semantic inference never blocks it. Auto-respawns on unexpected exit. */
export function createPixelTracker(python:string,backend:string,env:NodeJS.ProcessEnv){
  let sequence=0,closed=false,child:ChildProcessWithoutNullStreams|null=null,lines:Interface|null=null;
  let respawnTimer:ReturnType<typeof setTimeout>|undefined;
  const pending=new Map<number,{resolve:(r:PixelFrame)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const fail=(error:Error)=>{for(const job of pending.values()){clearTimeout(job.timer);job.reject(error);}pending.clear();};
  const spawnWorker=()=>{
    if(closed||child)return;
    const proc=spawn(python,['-u',resolve(backend,'ai/pixel_tracking.py')],{
      cwd:backend,env,windowsHide:true,stdio:['pipe','pipe','pipe'],
    });
    child=proc;
    proc.on('error',fail);proc.stdin.on('error',fail);
    proc.stderr.on('data',()=>{});
    const rl=createInterface({input:proc.stdout});
    lines=rl;
    rl.on('line',line=>{
      let message;try{message=JSON.parse(line);}catch{return;}
      const job=pending.get(message.id);if(!job)return;
      pending.delete(message.id);clearTimeout(job.timer);
      if(message.error)job.reject(new HttpError(422,message.error));else job.resolve(message);
    });
    proc.on('exit',()=>{
      if(child===proc){child=null;rl.close();if(lines===rl)lines=null;}
      fail(new HttpError(503,'Luồng bám hình ảnh đang khởi động lại.'));
      if(!closed&&!respawnTimer){
        respawnTimer=setTimeout(()=>{respawnTimer=undefined;spawnWorker();},500);
        respawnTimer.unref?.();
      }
    });
  };
  spawnWorker();
  const write=(message:unknown)=>{
    if(closed)return;
    if(!child)spawnWorker();
    if(child&&!child.stdin.destroyed)child.stdin.write(JSON.stringify(message)+'\n');
  };
  return {
    track(jpeg:Buffer,session:string,frameId:number,capturedAt?:number):Promise<PixelFrame>{
      if(closed)return Promise.reject(new HttpError(503,'Luồng bám hình ảnh đã dừng.'));
      if(!child)spawnWorker();
      if(!child)return Promise.reject(new HttpError(503,'Luồng bám hình ảnh đang khởi động lại.'));
      if(pending.size>=8)return Promise.reject(new HttpError(429,'Luồng bám hình ảnh đang bận.'));
      const id=++sequence;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{pending.delete(id);reject(new HttpError(504,'Bám hình ảnh quá thời gian.'));},2000);
        pending.set(id,{resolve,reject,timer});write({type:'frame',id,session,frameId,capturedAt,image:jpeg.toString('base64')});
      });
    },
    seed(session:string,seeds:PixelSeed[],prune=false){write({type:'seed',session,seeds,prune});},
    release(session:string){write({type:'release',session});},
    async close(){
      if(closed)return;closed=true;
      if(respawnTimer){clearTimeout(respawnTimer);respawnTimer=undefined;}
      fail(new HttpError(503,'Backend đang dừng.'));
      lines?.close();lines=null;
      const proc=child;child=null;
      if(!proc)return;
      proc.stdin.end();
      const killTree=()=>{
        if(process.platform==='win32'&&proc.pid){
          try{spawn('taskkill',['/PID',String(proc.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});}catch{}
        }
        proc.kill();
      };
      await new Promise<void>(yes=>{const timer=setTimeout(()=>{killTree();yes();},2000);
        proc.once('exit',()=>{clearTimeout(timer);yes();});if(proc.exitCode!==null){clearTimeout(timer);yes();}});
    },
  };
}
