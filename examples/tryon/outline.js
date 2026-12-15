// Coordinates are always in the unmirrored input frame. Ratios are relative
// to shoulder span, so stepping towards the camera does not change body shape.
const sections=[.035,.31,.58,.79,1.01];
const jointOrder=[12,14,16,11,13,15,24,26,28,23,25,27];
const median=values=>values.length?values.sort((a,b)=>a-b)[Math.floor(values.length/2)]:null;
const pointsOn=(pose,w,h)=>jointOrder.map(i=>[pose[i].x*w,pose[i].y*h]);
const lerpPoint=(a,b,t)=>[blend(a[0],b[0],t),blend(a[1],b[1],t)];

function alignJoints(joints,reference,w,h){
  if(!reference)return joints;
  const span=dist(joints[0],joints[3]);
  return joints.map((joint,i)=>{
    const [u,v]=reference[i];
    const measured=[u*w,v*h];
    return dist(measured,joint)<span*.16?lerpPoint(joint,measured,.72):joint;
  });
}

// Scan from inside the torso in both directions. The first sustained gap is
// the edge. Ignore other people, isolated mask noise and disconnected arms.
function crossSection(inside,center,axis,span) {
  if(!inside(...center))return null;
  const edges=[];
  for(const sign of [-1,1]){
    let misses=0;
    for(let d=1;d<Math.ceil(span*1.06);d++){
      const x=center[0]+sign*d*axis[0], y=center[1]+sign*d*axis[1];
      misses=inside(x,y)?0:misses+1;
      if(misses>=2){edges.push(d-1.5);break;}
    }
  }
  return edges.length===2?edges:null;
}

function bodyProfile(p,inside,live,crop=null){
  const top=mid(p[0],p[3]), base=mid(p[6],p[9]), span=dist(p[0],p[3]);
  if(span<12 || base[1]-top[1]<10)return null;
  const axis=[(p[3][0]-p[0][0])/span,(p[3][1]-p[0][1])/span];
  if(axis[0]<.72)return null;
  const widths=sections.map((t,j)=>{
    const readings=[];
    for(const dt of [-.032,0,.032]){
      const c=lerpPoint(top,base,t+dt);
      const run=crossSection(inside,c,axis,span);
      if(!run)continue;
      // A cropped image edge is not a measurement of the wearer's side.
      if(crop && run.some((d,i)=>{
        const x=c[0]+(i?1:-1)*d*axis[0],y=c[1]+(i?1:-1)*d*axis[1];
        return x<2 || x>crop.w-2 || y<2 || y>crop.h-2;
      }))continue;
      if(live && j>0){
        // In a relaxed pose the arms sometimes touch the shirt. Do not count
        // the entire upper arm as extra chest or waist width.
        for(let side=0;side<2;side++){
          const k=side*3;
          const idx=c[1]<=p[k+1][1]?k:k+1;
          const a=p[idx], b=p[idx+1], f=(c[1]-a[1])/(b[1]-a[1]);
          if(f>=0 && f<=1){
            const arm=(blend(a[0],b[0],f)-c[0])*(side?1:-1);
            const inner=arm-(idx===k ? .105 : .078)*span;
            if(inner>.31*span && arm<run[side]+.045*span)run[side]=Math.min(run[side],inner);
          }
        }
      }
      const size=(run[0]+run[1])/span;
      if(Math.min(...run)>.205*span && size>.48 && size<1.93)readings.push(size);
    }
    return median(readings);
  });
  return widths.filter(Boolean).length>=(crop?2:3)?widths:null;
}

function sourceProfile(p,alpha,torso,w,h,bottom=false) {
  if(bottom){
    // A trouser waistband has no shoulder or chest pixels. Only compare
    // visible sections at the lower waist and hips to the live outline.
    const span=dist(p[0],p[3]), base=mid(p[6],p[9]),top=mid(p[0],p[3]);
    const inside=(x,y)=>x>=0&&x<w&&y>=0&&y<h&&alpha[Math.floor(y)*w+Math.floor(x)]===1;
    return sections.map(t=>{
      if(t<.75)return null;
      const widths=[];
      for(const d of [-.04,0,.04]){
        const run=crossSection(inside,lerpPoint(top,base,t+d),[1,0],span);
        if(run)widths.push((run[0]+run[1])/span);
      }
      return median(widths);
    });
  }
  // Measure the main panel of the fitted garment below the armpits. At the
  // shoulder seam, include the sleeve caps in the reference silhouette.
  function scan(isPanel){
    return bodyProfile(p,(x,y)=>{
      if(x<0||y<0||x>=w||y>=h)return false;
      const i=Math.floor(y)*w+Math.floor(x);
      return isPanel?torso[i*4+3]>70:!!alpha[i];
    },false);
  }
  const panel=scan(true), entire=scan(false);
  if(panel && entire && entire[0])panel[0]=entire[0];
  return panel;
}

// Measure the shoulder slope outside the neck. The chest may run all the
// way to the frame edges in laptop shots, so sample vertically on both sides.
function shoulderRise(points,inside,w,h){
  const left=points[0],right=points[3],span=dist(left,right);
  if(span<22 || right[0]-left[0]<span*.8)return null;
  const sides=[];
  for(const sign of [-1,1]){
    const heights=[];
    for(const offset of [.34,.37,.40,.43,.46]){
      const [x,y]=lerpPoint(left,right,.5+sign*offset);
      if(x<2 || x>w-2 || y<4 || y>=h-1 || !inside(x,y))continue;
      for(let i=1;i<span*.36 && y-i>2;i++){
        if(inside(x,y-i) || inside(x,y-i-1))continue;
        if(i>=span*.045)heights.push((i-.5)/span);
        break;
      }
    }
    if(heights.length<3)return null;
    sides.push(median(heights));
  }
  if(Math.abs(sides[0]-sides[1])>.10)return null;
  return (sides[0]+sides[1])/2;
}

function measuredProfile(pose,mask,previous,upperLook=null) {
  const w=mask.width,h=mask.height,data=mask.getAsFloat32Array();
  const raw=pointsOn(pose,w,h);
  const p=upperLook?upperBodyPoints(raw,upperLook,faceBounds(pose,w,h)):raw;
  const inside=(x,y)=>x>=0&&x<w&&y>=0&&y<h&&data[Math.floor(y)*w+Math.floor(x)]>.51;
  const rise=upperLook?shoulderRise(raw,inside,w,h):null;
  const widths=bodyProfile(p,inside,true,upperLook?{w,h}:null);
  if(!widths && rise===null)return null;
  const span=dist(p[0],p[3]);
  const limbs=[0,1,3,4,6,7,9,10].map(i=>{
    if(upperLook && i>=6)return null;
    const a=p[i], b=p[i+1], len=dist(a,b);
    if(len<.2*span || pose[jointOrder[i+1]].visibility<.68)return null;
    const axis=[(b[1]-a[1])/len,(a[0]-b[0])/len];
    const widths=[];
    for(const f of [.32,.5,.67]){
      const run=crossSection(inside,lerpPoint(a,b,f),axis,span);
      if(!run)continue;
      // Joined legs or arms in front of the torso have no reliable edges.
      const ratio=(run[0]+run[1])/span;
      if(ratio>.08 && ratio<(i<6 ? .43 : .62) && Math.max(...run)<2.8*Math.min(...run))widths.push(ratio);
    }
    return median(widths);
  });
  const smooth=(arr,old)=>arr.map((n,i)=>{
    const was=old?.[i];
    if(!was)return n;
    if(!n)return was;
    return was+clamp(n-was,-.16,.16)*.24;
  });
  const seam=rise!==null && previous?.seam!=null?blend(previous.seam,rise,.35):rise;
  return {widths:smooth(widths||sections.map(()=>null),previous?.widths),
          limbs:smooth(limbs,previous?.limbs),upper:!!upperLook,seam};
}

function widthProfile(source,live,shirt) {
  if(!source||!live)return null;
  const factors=sections.map((f,i)=>{
    const target=live.widths[i], original=source[i];
    if(!original || !target)return 1;
    // Keep a flared dress flared. Only pull a silhouette in where fabric is fitted.
    const minimum=!shirt && f>.5?1:.94;
    const cover=i===0?1.012:1.045;
    return clamp(target*cover/original,minimum,i===0?1.17:1.36);
  });
  return factors.map((n,i)=>.6*n+.2*(factors[i-1]??n)+.2*(factors[i+1]??n));
}

function profileAt(factors,t) {
  if(!factors)return 1;
  if(t<=sections[0])return factors[0];
  for(let i=1;i<sections.length;i++){
    if(t<=sections[i]){
      const u=(t-sections[i-1])/(sections[i]-sections[i-1]);
      return blend(factors[i-1],factors[i],u*u*(3-2*u));
    }
  }
  return blend(factors.at(-1),1,clamp((t-1)/.6,0,1));
}

function inFrame(point,margin=.012) {
  return point?.visibility>.5 && point.x>margin && point.x<1-margin && point.y>.01 && point.y<.995;
}

// Bound the visible person, including the space above the nose and below
// the ankle landmarks. All coordinates here are in original camera pixels.
function subjectBounds(p,w,h) {
  if(!p || ![0,11,12].every(i=>inFrame(p[i])))return null;
  const sx=(p[11].x+p[12].x)*.5*w;
  const sy=(p[11].y+p[12].y)*.5*h;
  const span=Math.max(Math.abs(p[11].x-p[12].x)*w,(sy-p[0].y*h)*1.4,w*.045);
  const crown=p[0].y*h-Math.max(span*.47,(sy-p[0].y*h)*1.14);
  const lower=[27,28].every(i=>inFrame(p[i]));
  const seen=[0,11,12,13,14,15,16,19,20,23,24,25,26,27,28,29,30,31,32]
    .filter(i=>inFrame(p[i],0)).map(i=>p[i]);
  const xs=seen.map(q=>q.x*w),ys=seen.map(q=>q.y*h);
  const pad=Math.max(span*.14,h*.023);
  return {
    left:Math.max(0,Math.min(sx-span*.89,...xs)-pad),
    right:Math.min(w,Math.max(sx+span*.89,...xs)+pad),
    top:Math.max(0,Math.min(crown,...ys)-pad),
    bottom:lower?Math.min(h,Math.max(...ys)+pad*1.36):h,
    lower
  };
}

// The video and garment are one composited layer. Size them together, never
// stretching an axis, and never crop a visible head, foot or raised hand.
function mirrorPlacement(w,h,vw,vh,bounds,previous){
  const contain=Math.min(vw/w,vh/h);
  const box=bounds||{left:0,right:w,top:0,bottom:h};
  const safe=Math.min(vw/(box.right-box.left),vh/(box.bottom-box.top));
  const fill=Math.max(vw/w,vh/h);
  const wanted=Math.min(safe,contain*3.25,Math.max(fill,contain*(box.lower?1.65:1)));
  // Zoom out immediately for safety, ease back in after movement.
  const old=previous && previous.vw===vw && previous.vh===vh?previous:null;
  const scale=old && old.scale<wanted ?
    (old.scale*1.035>wanted?old.scale:blend(old.scale,wanted,.075)):wanted;
  function translate(size,view,start,end,before){
    const extent=size*scale;
    if(extent<=view)return (view-extent)*.5;
    const target=view*.5-(start+end)*.5*scale;
    const eased=before==null?target:Math.abs(target-before)<view*.05?before:blend(before,target,.16);
    return clamp(eased,Math.max(view-extent,-start*scale),Math.min(0,view-end*scale));
  }
  const left=translate(w,vw,box.left,box.right,old?.left);
  const top=translate(h,vh,box.top,box.bottom,old?.top);
  return {vw,vh,scale,left,top};
}

// Keep preview eligibility separate from the stricter full-body photo gate.
// Never place a garment using a detector's off-screen estimates of the hips.
function previewFraming(pose,category,aspect) {
  if(!pose)return {mode:'waiting',hint:'Step into view'};
  if(![11,12].every(i=>inFrame(pose[i]))){
    return {mode:'waiting',hint:'Step back until both shoulders are visible'};
  }
  const span=(pose[11].x-pose[12].x)*aspect;
  const height=(pose[23].y+pose[24].y-pose[11].y-pose[12].y)/2;
  const waist=[23,24].every(i=>inFrame(pose[i])) && height>.05 && height>span*.66;
  if(waist)return {mode:'body',hint:''};
  if(category==='tops' && span>.12 && inFrame(pose[0]) &&
     Math.abs(pose[11].z-pose[12].z)*aspect<span*.95){
    return {mode:'upper',hint:'Step back to show head and shoes for Fit to me'};
  }
  return {mode:'waiting',hint:'Step back to show shoulders and hips'};
}

// The eye-to-mouth spacing follows distance from the camera. Use it to keep
// the jaw in front of a raised collar, including when the wearer looks down.
function faceBounds(pose,w,h) {
  if(![2,5,9,10].every(i=>inFrame(pose[i])))return null;
  const midpoint=(i,j)=>[(pose[i].x+pose[j].x)*w/2,(pose[i].y+pose[j].y)*h/2];
  const eyes=midpoint(2,5),mouth=midpoint(9,10);
  const spacing=mouth[1]-eyes[1], eyeWidth=dist([pose[2].x*w,pose[2].y*h],[pose[5].x*w,pose[5].y*h]);
  if(spacing<2 || eyeWidth<2 || spacing>h*.35)return null;
  const chin=mouth[1]+clamp(spacing*.72,eyeWidth*.46,eyeWidth*.95);
  return {cx:mouth[0],cy:eyes[1],rx:eyeWidth*1.03,ry:chin-eyes[1],chin};
}

function upperBodyPoints(points,look,face) {
  const t=points.map(p=>[...p]), top=mid(t[0],t[3]),span=dist(t[0],t[3]);
  const rise=face?clamp(face.chin+span*.19-top[1],0,span*.24):0;
  const base=mid(look.p[0],look.p[3]);
  for(const side of [0,3]){
    t[side][1]+=rise;
    for(let i=side+6;i<side+9;i++){
      const [x,y]=look.p[i];
      t[i]=[top[0]+(x-base[0])*span/look.span,top[1]+rise+(y-base[1])*span/look.span];
    }
  }
  return t;
}

// At the edge of the frame the hip locations are much noisier than the
// shoulders. Ease the shirt back onto measured hips as they come into view.
function shirtPoints(points,look,face,pose,upper){
  const confidence=Math.min(pose[23].visibility,pose[24].visibility);
  const margin=1-Math.max(pose[23].y,pose[24].y);
  const f=upper?0:clamp(Math.min((confidence-.5)/.32,(margin-.005)/.16),0,1);
  if(f>=1)return points;
  const local=upperBodyPoints(points,look,face);
  if(f===0)return local;
  const u=f*f*(3-2*f);
  return local.map((q,i)=>lerpPoint(q,points[i],u));
}

function jointAdvice(pose,aspect,forCapture=false) {
  if(!pose)return 'Step into view';
  const good=i=>inFrame(pose[i]);
  if(![11,12,23,24].every(good))return 'Keep both shoulders and hips visible';
  const span=(pose[11].x-pose[12].x)*aspect;
  const trunk=(pose[23].y+pose[24].y-pose[11].y-pose[12].y)/2;
  if(trunk<.075)return 'Move closer';
  if(span<trunk*.37 || Math.abs(pose[11].z-pose[12].z)*aspect>span*1.15)return 'Turn toward the camera';
  if(![0,27,28].every(good))return 'Step back to show your head and ankles';
  if(!forCapture)return '';
  if(![13,14,15,16,25,26].every(good))return 'Keep your arms and legs in frame';
  if(pose[15].y<pose[11].y+.40*trunk || pose[16].y<pose[12].y+.40*trunk ||
     pose[15].x<pose[23].x || pose[16].x>pose[24].x)return 'Relax your arms beside your body';
  return '';
}

function poseCrop(p,w,h) {
  const top=(p[11].y+p[12].y)/2, face=p[0].y;
  const upper=Math.max(0,face-Math.max(.07,top-face)*1.04);
  const feet=[27,28,29,30,31,32].filter(i=>p[i]?.visibility>.42).map(i=>p[i].y);
  const lower=Math.min(1,Math.max(...feet)+.068);
  const height=Math.min(h,Math.ceil(Math.max(.45,lower-upper)*h));
  const y=clamp(Math.floor(upper*h),0,h-height);
  const xs=[11,12,13,14,15,16,23,24,27,28].map(i=>p[i].x*w);
  const left=Math.min(...xs),right=Math.max(...xs);
  const width=Math.min(w,Math.ceil(Math.max(right-left+.1*height,height*2/3)));
  const x=clamp(Math.round((left+right-width)/2),0,w-width);
  return {x,y,w:width,h:height};
}

function skeletonGuide(pose) {
  if(!pose)return;
  const w=canvas.width,h=canvas.height;
  ctx.save();
  ctx.lineCap='round'; ctx.lineWidth=Math.max(1.5,h*.003);
  ctx.shadowColor='#001e1b';ctx.shadowBlur=4;
  for(const [a,b] of [[11,12],[11,13],[13,15],[12,14],[14,16],[11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28]]) {
    if(Math.min(pose[a].visibility,pose[b].visibility)<.45)continue;
    ctx.beginPath();ctx.strokeStyle='#8fead5';
    ctx.moveTo(w*pose[a].x,h*pose[a].y); ctx.lineTo(w*pose[b].x,h*pose[b].y);ctx.stroke();
  }
  for(const id of jointOrder) {
    const joint=pose[id];
    if(joint.visibility<.45)continue;
    ctx.beginPath();ctx.arc(joint.x*w,joint.y*h,ctx.lineWidth*1.8,0,Math.PI*2);
    ctx.fillStyle='#fff';ctx.fill();
  }
  ctx.restore();
}
