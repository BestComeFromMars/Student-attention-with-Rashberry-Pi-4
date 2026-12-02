import {FrameEncoder} from './frame-encoder';
import {getRuntimeProfileHints} from './detection-settings';
import type {Box} from './types';

export interface GeometryFrame {frameId:number;boxes:{key:string;box:Box}[];processingMs:number;discarded?:boolean}
export interface CameraFrame extends GeometryFrame {image:ImageBitmap;capturedAt:number;mediaTime:number}

/** One immutable image owns one geometry result and one presentation commit.
 * Four bounded requests hide transport jitter; semantic work never joins them.
 */
export class PixelCamera {
  private encoder:FrameEncoder|null=null;
  private active=true;
  private presented=0;
  private fetchedPi=0;
  private piDecode:Promise<void>=Promise.resolve();
  private piDecodePending=0;
  private inFlight=0;
  private failures=0;

  private latest:{image:ImageBitmap;id:number;at:number;borrows:number;retired:boolean}|null=null;
  private callback=0;
  private raf=0;
  private controller=new AbortController();
  private resolveReady!:(ready:boolean)=>void;
  private ready=new Promise<boolean>(resolve=>{this.resolveReady=resolve;});
  constructor(private endpoint:()=>Promise<string>,private video:HTMLVideoElement|null,
    private pi:boolean|null,private present:(frame:CameraFrame|null)=>void,
    private nextFrame:()=>number){}

  private retire(slot:{image:ImageBitmap;borrows:number;retired:boolean}|null){
    if(!slot)return;
    slot.retired=true;
    if(slot.borrows<=0)slot.image.close();
  }

  private async latestFrame(){
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const ready=await Promise.race([this.ready,new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),2000);})]);
      if(!ready)throw Object.assign(new Error('Chưa nhận được hình từ luồng bám camera.'),{status:503});
    }finally{clearTimeout(timer);}
    const slot=this.latest;
    if(!slot)throw new Error('Chưa có khung hình để phân tích.');
    return slot;
  }

  async frameReference(){
    const {id,at}=await this.latestFrame();
    return {id,at};
  }

  async snapshot(){
    const slot=await this.latestFrame();
    slot.borrows++;
    try{
      const image=await createImageBitmap(slot.image);
      return {image,id:slot.id,at:slot.at};
    }finally{
      slot.borrows--;
      if(slot.retired&&slot.borrows<=0)slot.image.close();
    }
  }

  async start(){
    if(this.pi){
      await this.capturePi();
      const loopPi=async()=>{
        while(this.active){
          const ok=await this.capturePi();
          if(!this.active)break;
          if(!ok)await new Promise<void>(resolve=>setTimeout(resolve,120));
        }
      };
      void loopPi();
      return;
    }
    await this.capture();
    const next=()=>{
      if(!this.active)return;
      if(this.video&&typeof this.video.requestVideoFrameCallback==='function'){
        this.callback=this.video.requestVideoFrameCallback(()=>{this.callback=0;void this.capture();next();});
      }else this.raf=requestAnimationFrame(()=>{void this.capture();next();});
    };
    next();
  }

  private async capture(){
    if(this.pi){
      await this.capturePi();
      return;
    }
    const source=this.video;
    const width=source?.videoWidth,height=source?.videoHeight;
    if(!this.active||this.inFlight>=4||!source||!width||!height)return;
    this.inFlight++;
    const frameId=this.nextFrame(),capturedAt=performance.now(),mediaTime=source.currentTime;
    let bitmap:ImageBitmap|null=null;
    try{
      bitmap=await createImageBitmap(source);
      if(!this.active){bitmap.close();return;}
      const trackEdge=getRuntimeProfileHints().maxTrackEdge||640;
      const scale=Math.min(1,trackEdge/Math.max(width,height));
      this.encoder??=new FrameEncoder();
      const encoded=await this.encoder.encode(bitmap,Math.round(width*scale),Math.round(height*scale));
      encoded.bitmap.close();
      const endpoint=await this.endpoint();
      const response=await fetch(endpoint+'/track',{method:'POST',body:encoded.image,
        headers:{'Content-Type':'image/jpeg','X-Frame-Id':String(frameId),'X-Frame-Captured-At':String(capturedAt)},
        signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(2000)])});
      if(!response.ok)throw new Error('Bám hình ảnh thất bại: '+response.status);
      const result=await response.json() as GeometryFrame;
      if(result.frameId!==frameId||!Array.isArray(result.boxes))throw new Error('Sai khung hình bám ảnh.');
      if(!this.active||result.discarded||frameId<=this.presented){bitmap.close();return;}
      this.failures=0;
      this.presented=frameId;
      const previous=this.latest;
      this.latest={image:bitmap,id:frameId,at:capturedAt,borrows:0,retired:false};
      this.resolveReady(true);
      this.present({...result,image:bitmap,capturedAt,mediaTime});
      this.retire(previous);bitmap=null;
    }catch{
      bitmap?.close();
      if(this.active&&++this.failures>=3)this.present(null);
    }finally{this.inFlight--;}
  }

  private async capturePi():Promise<boolean>{
    if(!this.active || this.inFlight)return true;
    this.inFlight++;
    try{
      if(this.piDecodePending>=2)await this.piDecode;
      if(!this.active)return true;
      const response=await fetch((await this.endpoint())+'/track/pi',{
        method:'POST',headers:{'X-Previous-Frame':String(this.fetchedPi),'X-Wait-Ms':'400'},
        signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(4000)])});
      if(response.status===204)return true;
      if(!response.ok)throw new Error('Pi geometry unavailable');
      const packet=await response.arrayBuffer();
      const end=4+new DataView(packet).getUint32(0);
      if(end>=packet.byteLength)throw new Error('Incomplete Pi frame');
      const result=JSON.parse(new TextDecoder().decode(new Uint8Array(packet,4,end-4))) as GeometryFrame & {frameAgeMs:number};
      if(result.discarded || result.frameId<=this.fetchedPi)return true;
      const capturedAt=performance.now()-result.frameAgeMs;
      const isFirst=!this.latest;
      this.fetchedPi=result.frameId;
      this.failures=0;
      const jpegSlice=new Uint8Array(packet,end);
      this.piDecodePending++;
      const task=this.piDecode.then(async()=>{
        let bitmap:ImageBitmap|null=null;
        try{
          if(!this.active||result.frameId<=this.presented)return;
          bitmap=await createImageBitmap(new Blob([jpegSlice],{type:'image/jpeg'}));
          if(!this.active||result.frameId<=this.presented)return;
          const previous=this.latest;
          this.latest={image:bitmap,id:result.frameId,at:capturedAt,borrows:0,retired:false};
          this.presented=result.frameId;
          this.resolveReady(true);
          this.present({...result,image:bitmap,capturedAt,mediaTime:0});
          this.retire(previous);
          bitmap=null;
        }catch{
          if(this.active && ++this.failures>=3)this.present(null);
        }finally{
          bitmap?.close();
          this.piDecodePending--;
        }
      });
      this.piDecode=task;
      if(isFirst)await task;
      return true;
    }catch{
      if(this.active && ++this.failures>=3)this.present(null);
      return false;
    }finally{this.inFlight--;}
  }

  stop(){
    if(!this.active)return;this.active=false;this.controller.abort();this.resolveReady(false);
    if(this.callback)this.video?.cancelVideoFrameCallback(this.callback);
    cancelAnimationFrame(this.raf);this.encoder?.dispose();this.retire(this.latest);this.latest=null;

    this.present(null);
  }
}
