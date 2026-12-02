import {useLayoutEffect,useRef,useState} from 'react';
import {flushSync} from 'react-dom';
import type {ObservationSession} from '../lib/session';
import type {StudentTrack,TrackedObject} from '../lib/types';
import {currentGeometry} from '../lib/current-geometry';
import AnimatedOverlays from './AnimatedOverlays';
import {createOverlayLayoutState} from './OverlayLabel';

export default function PixelPreview({session,scope,onReady}:{session:ObservationSession;scope:string;onReady?:(ready:boolean)=>void}){
  const canvas=useRef<HTMLCanvasElement>(null),layout=useRef(createOverlayLayoutState());
  const readyRef=useRef(false),hadGeometryRef=useRef(false),onReadyRef=useRef(onReady);
  onReadyRef.current=onReady;
  const [geometry,setGeometry]=useState<{tracks:StudentTrack[];objects:TrackedObject[]}>({tracks:[],objects:[]});
  useLayoutEffect(()=>{
    const detach=session.attachPresenter(frame=>{
      const target=canvas.current;if(!target)return;
      if(!frame){
        target.style.visibility='hidden';
        if(readyRef.current){readyRef.current=false;onReadyRef.current?.(false);}
        if(hadGeometryRef.current){hadGeometryRef.current=false;flushSync(()=>setGeometry({tracks:[],objects:[]}));}
        return;
      }
      const context=target.getContext('2d',{alpha:false});if(!context)return;
      const state=session.getSnapshot(),shown=currentGeometry(state.tracks,state.objects??[],frame);
      if(target.width!==frame.image.width||target.height!==frame.image.height){target.width=frame.image.width;target.height=frame.image.height;}
      // A browser cannot paint in the middle of this task: image + SVG commit
      // atomically. There is no interpolation toward an old AI rectangle.
      context.drawImage(frame.image,0,0);
      const hasGeometry=shown.tracks.length>0||shown.objects.length>0;
      if(hasGeometry||hadGeometryRef.current){
        hadGeometryRef.current=hasGeometry;
        flushSync(()=>setGeometry(shown));
      }
      target.dataset.frameId=String(frame.frameId);
      target.dataset.geometryFrameId=String(frame.frameId);
      target.dataset.mediaTime=String(frame.mediaTime);
      target.dataset.captureAgeMs=String(performance.now()-frame.capturedAt);
      target.style.visibility='visible';
      if(!readyRef.current){readyRef.current=true;onReadyRef.current?.(true);}
      target.dispatchEvent(new CustomEvent('pixelpresented',{bubbles:true,detail:{frameId:frame.frameId,
        geometryFrameId:frame.frameId,mediaTime:frame.mediaTime,capturedAt:frame.capturedAt,
        presentedAt:performance.now(),processingMs:frame.processingMs,boxes:frame.boxes}}));
    });
    return ()=>{
      detach();
      if(readyRef.current){readyRef.current=false;onReadyRef.current?.(false);}
    };
  },[session,scope]);
  return <><canvas ref={canvas} className="pixel-preview" aria-label="Video và bbox cùng khung hình"
    style={{visibility:'hidden'}}/>
    <AnimatedOverlays tracks={geometry.tracks} objects={geometry.objects} scope={scope} layoutState={layout.current} instant/>
  </>;
}
