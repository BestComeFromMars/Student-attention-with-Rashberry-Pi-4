import type {BehaviorSignal,BodyPose,ObservationCalibration,DeskRestObservation} from './types.js';
import {defaultObservationSettings,type ObservationSettings} from './observation-settings.js';

const GAP=2600;
const PERSON_CORROBORATION_GAP=2000;
type Point={x:number;y:number};
type Features={mode:'hips'|'elbows';at:number;widthRatio:number;heightRatio:number;tilt:number;slope:number;headLow:boolean|null;headDeep?:boolean};
export interface PostureInput {
  heading:{value:number;source:string;at:number}|null;
  pose?:BodyPose;
  pitch?:number|null;
  smile:{left:number;right:number;at:number}|null;
  deskRest?:DeskRestObservation;
}
const finite=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n);
const fresh=(at:number,now:number,gap=GAP)=>finite(at)&&0<=now-at&&now-at<=gap;
const middle=(a:Point,b:Point):Point=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y);

/** Missing samples interrupt a dwell; duplicate replies cannot confirm or release it. */
class Dwell {
  private at=-Infinity;
  private since:number|null=null;
  private release:number|null=null;
  private samples=0;
  private confirmed=false;
  private active=false;
  get accumulating(){return this.since!==null&&this.active;}
  reset(){this.at=-Infinity;this.since=this.release=null;this.samples=0;this.confirmed=this.active=false;}
  update(active:boolean|null,at:number,now:number,required:number,releaseMs=0){
    if(active===null||!fresh(at,now)||at<this.at){
      this.since=this.release=null;this.samples=0;this.confirmed=false;this.active=false;
      return {state:'unavailable' as const,durationMs:0};
    }
    if(at-this.at>GAP){this.since=this.release=null;this.samples=0;this.confirmed=false;}
    if(at>this.at){
      this.at=at;this.active=active;
      if(active){
        this.release=null;this.since??=at;this.samples++;
        if(this.samples>=2&&at-this.since>=required)this.confirmed=true;
      }else{
        this.release??=at;
        if(!this.confirmed||at-this.release>=releaseMs){this.confirmed=false;this.since=null;this.samples=0;}
      }
    }
    return {state:this.confirmed?'confirmed' as const:this.active?'pending' as const:'clear' as const,
      durationMs:this.since===null?0:this.at-this.since};
  }
}

/** Camera-facing is the reference immediately; no per-student calibration delay. */
export class PostureBehavior {
  private readonly direction={head:new Dwell(),torso:new Dwell(),smile:new Dwell(),turned:false};
  private readonly slump=new Dwell();
  private elbows:{at:number;point:Point}[]=[];
  private lastElbowAt=-Infinity;
  private frontalShoulderRatio:number|null=null;
  private cameraYaw:number;
  constructor(private readonly startedAt:number,cameraYaw=0,private readonly thresholds:ObservationSettings['thresholds']=defaultObservationSettings().thresholds){this.cameraYaw=finite(cameraYaw)&&Math.abs(cameraYaw)<=90?cameraYaw:0;}
  setCameraYaw(cameraYaw:number){if(finite(cameraYaw)&&Math.abs(cameraYaw)<=90)this.cameraYaw=cameraYaw;}

  private features(pose:BodyPose|undefined,now:number):Features|null {
    if(!pose||!fresh(pose.observedAt,now)||!finite(pose.confidence)||pose.confidence<.25||pose.confidence>1||
      pose.source!=='YOLO11n-pose'||!finite(pose.aspectRatio)||
      pose.aspectRatio<=0||pose.keypoints.length!==17)return null;
    const point=(index:number):Point|null=>{
      const p=pose.keypoints[index];
      return p&&[p.x,p.y,p.confidence].every(finite)&&p.confidence>=.35&&p.confidence<=1&&
        p.x>=0&&p.x<=1&&p.y>=0&&p.y<=1?{x:p.x*pose.aspectRatio,y:p.y}:null;
    };
    const left=point(5),right=point(6);
    if(!left||!right)return null;
    const shoulder=middle(left,right),span=distance(left,right);
    if(span<.02)return null;
    const lh=point(11),rh=point(12),le=point(7),re=point(8);
    const headCandidates=[point(0),point(1),point(2),point(3),point(4)].filter((p):p is Point=>p!==null);
    const nose=point(0)??(headCandidates.length?headCandidates.reduce((a,b)=>a.y>=b.y?a:b):null);
    let anchor:Point,mode:Features['mode'];
    if(lh&&rh){anchor=middle(lh,rh);mode='hips';}
    else if(le&&re){
      anchor=middle(le,re);mode='elbows';
      if(pose.observedAt>this.lastElbowAt){
        if(pose.observedAt-this.lastElbowAt>GAP)this.elbows=[];
        this.lastElbowAt=pose.observedAt;
        this.elbows=this.elbows.filter(s=>pose.observedAt-s.at<=GAP*2).slice(-2);
        this.elbows.push({at:pose.observedAt,point:anchor});
      }
      if(this.elbows.length<3||pose.observedAt-this.elbows[0].at<600||
        this.elbows.some(s=>distance(s.point,anchor)>span*.1))return null;
    }else return null;
    const length=distance(shoulder,anchor);
    if(length<.02)return null;
    return {mode,at:pose.observedAt,widthRatio:span/length,heightRatio:(anchor.y-shoulder.y)/span,
      tilt:Math.atan2(Math.abs(anchor.x-shoulder.x),Math.max(0,anchor.y-shoulder.y))*180/Math.PI,
      slope:Math.atan2(Math.abs(left.y-right.y),Math.abs(left.x-right.x))*180/Math.PI,
      headLow:nose?nose.y>=shoulder.y-.15*span:null,
      headDeep:nose?nose.y>=shoulder.y+.12*span:false};
  }

  private headBelowShoulders(pose:BodyPose|undefined,now:number):{at:number;deep:boolean}|null {
    if(!pose||!fresh(pose.observedAt,now)||!finite(pose.confidence)||pose.confidence<.25||pose.confidence>1||
      pose.source!=='YOLO11n-pose'||!finite(pose.aspectRatio)||pose.aspectRatio<=0||pose.keypoints.length!==17)return null;
    const point=(index:number):Point|null=>{
      const p=pose.keypoints[index];
      return p&&[p.x,p.y,p.confidence].every(finite)&&p.confidence>=.35&&p.confidence<=1&&
        p.x>=0&&p.x<=1&&p.y>=0&&p.y<=1?{x:p.x*pose.aspectRatio,y:p.y}:null;
    };
    const left=point(5),right=point(6);
    if(!left||!right)return null;
    if((point(11)&&point(12))||(point(7)&&point(8)))return null;
    const shoulder=middle(left,right),span=distance(left,right);
    if(span<.02)return null;
    const headCandidates=[point(0),point(1),point(2),point(3),point(4)].filter((p):p is Point=>p!==null);
    const nose=point(0)??(headCandidates.length?headCandidates.reduce((a,b)=>a.y>=b.y?a:b):null);
    if(!nose)return null;
    return {at:pose.observedAt,deep:nose.y>=shoulder.y+.06*span};
  }

  private seatedTorsoTurn(pose:BodyPose|undefined,now:number,away:boolean|null,difference:number|null):boolean|null {
    if(away===null||!pose||!fresh(pose.observedAt,now)||!finite(pose.confidence)||pose.confidence<.25||pose.confidence>1||
      pose.source!=='YOLO11n-pose'||!finite(pose.aspectRatio)||pose.aspectRatio<=0||pose.keypoints.length!==17)return null;
    const ls=pose.keypoints[5],rs=pose.keypoints[6];
    if(!ls||!rs||![ls.x,ls.y,ls.confidence,rs.x,rs.y,rs.confidence].every(finite)||ls.confidence<.4||rs.confidence<.4)return null;
    const span=Math.hypot((ls.x-rs.x)*pose.aspectRatio,ls.y-rs.y);
    const boxH=pose.box?.height??0;
    if(span<.02||!finite(boxH)||boxH<.05)return null;
    const slope=Math.atan2(Math.abs(ls.y-rs.y),Math.abs((ls.x-rs.x)*pose.aspectRatio))*180/Math.PI;
    const ratio=span/boxH;
    // Learn this student's frontal shoulder-width-to-height ratio when facing the camera.
    if(difference!==null&&difference<=20&&slope<=15&&ls.x>rs.x){
      this.frontalShoulderRatio=this.frontalShoulderRatio===null?ratio:this.frontalShoulderRatio*.85+ratio*.15;
    }
    if(slope>18)return null;
    // Shoulders visually reversed (left shoulder left of right shoulder) => torso turned > 90 deg.
    const reversed=ls.x<rs.x-.005;
    if(reversed)return away;
    if(this.frontalShoulderRatio===null)return away?false:false;
    const narrowed=ratio<=this.frontalShoulderRatio*this.thresholds.torsoNarrowPercent/100;
    return away&&narrowed;
  }

  update(input:PostureInput,now:number):{signals:BehaviorSignal[];calibration:ObservationCalibration}{
    const heading=input.heading&&fresh(input.heading.at,now)&&finite(input.heading.value)&&Math.abs(input.heading.value)<=90?input.heading:null;
    const features=this.features(input.pose,now);
    const source=heading?.source??'unavailable';
    const direction=this.direction;
    if(!heading){
      direction.head.reset();direction.torso.reset();direction.smile.reset();direction.turned=false;
    }
    const difference=heading?Math.abs(heading.value-this.cameraYaw):null;
    // A nose/ear proxy is less precise than the measured face pose. Require
    // extra evidence at the entry boundary, without learning a sideways child
    // as the neutral camera direction. Existing release hysteresis is retained.
    const entryAngle=this.thresholds.headTurnAngleDeg+(source==='body_keypoints'&&!direction.head.accumulating?5:0);
    const away=difference===null?null:(direction.turned||direction.head.accumulating)?difference>this.thresholds.headTurnAngleDeg*.8:difference>=entryAngle;
    const headAt=heading?.at??now;
    const head=direction.head.update(away,headAt,now,this.thresholds.headTurnedMs,600);
    direction.turned=head.state==='confirmed';
    const ref=features?{heightRatio:features.mode==='hips'?1:.5,widthRatio:features.mode==='hips'?1:2,tilt:0,slope:0}:undefined;
    const compressed=features&&ref?features.heightRatio<=ref.heightRatio*this.thresholds.slumpHeightPercent/100:null;
    const tilted=features?features.tilt>=this.thresholds.slumpTiltDeg:null;
    let slumped:boolean|null=null,bodyTurn:boolean|null=null;
    if(features&&ref){
      slumped=(compressed===true&&(features.headLow===true||tilted===true))||
        (tilted===true&&features.headLow===true)||
        features.headDeep===true;
      if(features.headLow===null&&!(compressed===true&&tilted===true)&&!features.headDeep)slumped=null;
      if(away!==null){
        const narrowed=features.widthRatio/ref.widthRatio<=this.thresholds.torsoNarrowPercent/100;
        const upright=Math.abs(features.tilt-ref.tilt)<=15&&Math.abs(features.slope-ref.slope)<=12;
        bodyTurn=away&&narrowed&&upright;
        if(narrowed&&!upright)bodyTurn=null;
      }
    } else {
      const deepHead=this.headBelowShoulders(input.pose,now);
      if(deepHead?.deep)slumped=true;
      bodyTurn=this.seatedTorsoTurn(input.pose,now,away,difference);
    }
    const rest=input.deskRest;
    const restImageAt=rest?.imageAt??now;
    const trackedPerson=rest&&finite(rest.personConfirmedAt)&&finite(rest.trackedBodyAt)&&
      rest.personConfirmedAt<=rest.trackedBodyAt&&rest.trackedBodyAt===rest.observedAt&&fresh(rest.trackedBodyAt,restImageAt);
    const restKnown=rest&&fresh(restImageAt,now)&&fresh(rest.observedAt,restImageAt)&&
      (fresh(rest.personObservedAt??rest.observedAt,restImageAt,PERSON_CORROBORATION_GAP)||trackedPerson)&&
      finite(rest.confidence)&&rest.confidence>=0&&rest.confidence<=1&&finite(rest.personConfidence)&&rest.personConfidence>=0&&rest.personConfidence<=1;
    // Folded people can have a weak general-person score even when two models
    // repeatedly agree on their body. Keep that raw score; use the explicit
    // temporal corroboration rather than pretending it is a strong detection.
    const temporalPerson=rest?.temporalPerson===true&&rest.personObservedAt!==undefined&&rest.personConfidence>=.03&&
      finite(rest.candidateConfidence)&&rest.candidateConfidence>=.03&&rest.candidateConfidence<=1;
    const restMinConf=this.slump.accumulating?Math.min(this.thresholds.deskRestConfidencePercent/100,.17):this.thresholds.deskRestConfidencePercent/100;
    const restPositive=restKnown&&rest.active&&rest.confidence>=restMinConf&&(rest.personConfidence>=.1||temporalPerson||trackedPerson&&rest.personConfidence>=.03);
    const upright=features&&features.headLow===false&&features.tilt<30&&features.heightRatio>(features.mode==='hips'?.65:.33);
    const restAccepted=restPositive&&!upright;
    if(restAccepted)slumped=true;
    const poseAt=restAccepted?rest!.observedAt:features?.at??input.pose?.observedAt??now;
    const slumpNow=restAccepted?restImageAt:now;
    const torsoAt=Math.min(headAt,poseAt);
    const smileKnown=input.smile&&fresh(input.smile.at,now)&&[input.smile.left,input.smile.right].every(v=>finite(v)&&v>=0&&v<=1);
    const smileMin=this.thresholds.smilePercent/100;
    const smiling=smileKnown?(
      (input.smile!.left+input.smile!.right)/2>=smileMin||
      (Math.max(input.smile!.left,input.smile!.right)>=smileMin&&Math.min(input.smile!.left,input.smile!.right)>=smileMin*.55)
    ):null;
    const smileActive=away===null||head.state==='unavailable'?null:head.state==='confirmed'?smiling:false;
    const smileAt=Math.min(headAt,input.smile?.at??now);
    const signals:BehaviorSignal[]=[
      {type:'head_turned',label:'Quay lệch hướng lâu',...head,observedAt:headAt},
      {type:'torso_turned',label:'Có dấu hiệu quay thân sang bên',...direction.torso.update(bodyTurn,torsoAt,now,this.thresholds.torsoTurnedMs),observedAt:torsoAt},
      {type:'turned_smiling',label:'Quay sang bên kèm cười',...direction.smile.update(smileActive,smileAt,now,this.thresholds.turnedSmilingMs),observedAt:smileAt},
      {type:'upper_body_slumped',label:'Có dấu hiệu gục đầu/thân trên',...this.slump.update(slumped,poseAt,slumpNow,this.thresholds.slumpMs,600),observedAt:poseAt},
    ];
    return {signals,calibration:{state:'ready',headingReady:true,postureReady:true,reference:'camera',
      startedAt:this.startedAt,expiresAt:this.startedAt}};
  }
}
