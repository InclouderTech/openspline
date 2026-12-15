// Joint coordinates for each fitted JPEG are in pixel units, in DWPose order.
// Separate the fabric from the wearer once. No face, skin or scenery is painted.
const blend=(a,b,t)=>a+(b-a)*t;
const clamp=(v,a,b)=>Math.max(a,Math.min(v,b));
const mid=(a,b)=>[(a[0]+b[0])/2,(a[1]+b[1])/2];
const dist=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
function layer(w,h) {
  const c=document.createElement('canvas'); c.width=w; c.height=h;
  return c;
}
// Find the end of a short sleeve on several parallel paths down the arm.
// Ignore a hand crossing the shirt, single noisy labels and the image edge.
function cuffDistance(a,b,span,sample){
  const length=dist(a,b);
  if(length<span*.25 || b[1]-a[1]<length*.63)return null;
  const dx=(b[0]-a[0])/length,dy=(b[1]-a[1])/length;
  const hits=[];
  for(const offset of [-.09,-.06,-.03,0,.03,.06,.09]){
    let cloth=0,skin=0;
    for(let k=12;k<=55;k++){
      const d=k/60;
      const label=sample(a[0]+span*(dx*d+dy*offset),a[1]+span*(dy*d-dx*offset));
      if(label===4){cloth++;skin=0;}
      else if(label===2 && cloth>=7){
        if(++skin===3){hits.push((k-2)/60);break;}
      }else{cloth=skin=0;}
    }
  }
  return hits.length>=2?median(hits):null;
}
function buildLook(img,fit,garment,reference=null) {
  if(!fit) return null;
  const {width:w,height:h,joints,runs}=fit;
  // Match the captured user's pose to the rendered output. Require agreement
  // with the second detector before correcting the source joint locations.
  const p=alignJoints(joints,reference,w,h);
  const source=layer(w,h), base=source.getContext('2d');
  base.drawImage(img,0,0,w,h);
  const pixels=base.getImageData(0,0,w,h),raw=pixels.data;
  const alpha=new Uint8Array(w*h);
  for(let i=0;i<runs.length;i+=2)alpha.fill(1,runs[i],runs[i+1]);
  const textures=Array.from({length:5},()=>layer(w,h));
  const planes=textures.map(c=>c.getContext('2d').createImageData(w,h));
  const span=dist(p[0],p[3]);
  const bottom=garment.category==='bottoms';
  const longSleeves=garment.linked?!bottom && !garment.linked.short:['kurta','top','roadster'].includes(garment.id);
  const center=mid(p[6],p[9])[0];
  const at=(a,b,y)=>blend(a[0],b[0],clamp((y-a[1])/Math.max(1,b[1]-a[1]),0,1));
  const splits=[0,3].map(i=>blend(p[i+6][1],p[i+7][1],.35));
  // Overlap the bands around elbows and knees, preventing a bright line at flexion.
  for(let s=0;s<runs.length;s+=2) for(let i=runs[s];i<runs[s+1];i++) {
    const y=Math.floor(i/w), x=i%w;
    const side=x<center?0:1, k=side*3, sign=side?1:-1;
    const edge=alpha[i-1]+alpha[i+1]+alpha[i-w]+alpha[i+w];
    const put=n=>{
      const data=planes[n].data, j=i*4;
      data[j]=raw[j]; data[j+1]=raw[j+1]; data[j+2]=raw[j+2];
      data[j+3]=edge<4?90:255;
    };
    if(bottom) {
      if(y<splits[side]+span*.05) put(0);
      if(y>splits[side]-span*.06) {
        if(y<p[7+k][1]+span*.06) put(1+2*side);
        if(y>p[7+k][1]-span*.06) put(2+2*side);
      }
      continue;
    }
    const shoulder=p[k], elbow=p[k+1], wrist=p[k+2];
    const arm=y<elbow[1]?at(shoulder,elbow,y):at(elbow,wrist,y);
    const inner=arm-sign*span*.157;
    const cutoff=longSleeves?wrist[1]+span*.035:elbow[1]+span*.10;
    const ax=(x-inner)*sign, ay=y-shoulder[1];
    // A disconnected cuff must travel entirely with the forearm. Leaving
    // even a narrow strip on the torso produces spikes when the arm bends.
    const isolated=longSleeves && ay>span*.49 && y<=cutoff &&
      (side?runs[s]%w-center:center-(runs[s+1]-1)%w)>span*.33 &&
      Math.abs(x-arm)<span*.30;
    if(!isolated && (ay<span*.025 || ax<span*.048 || y>cutoff)) put(0);
    if(ay> -span*.135 && (isolated || ax> -span*.025) && y<=cutoff) {
      if(y<elbow[1]+span*.07) put(1+2*side);
      if(longSleeves && y>elbow[1]-span*.07) put(2+2*side);
    }
  }
  const profile=sourceProfile(p,alpha,planes[0].data,w,h,bottom);
  const limbWidths=planes.slice(1).map((plane,index)=>{
    const i=(bottom?6:0)+Math.floor(index/2)*3+index%2;
    const a=p[i], b=p[i+1], l=dist(a,b);
    if(l<3)return null;
    const axis=[(b[1]-a[1])/l,(a[0]-b[0])/l];
    function inside(x,y) {
      if(x<0||x>=w||y<0||y>=h)return false;
      return plane.data[(Math.floor(y)*w+Math.floor(x))*4+3]>80;
    }
    const widths=[];
    for(const f of [.3,.45,.6]){
      const run=crossSection(inside,lerpPoint(a,b,f),axis,span);
      if(run)widths.push((run[0]+run[1])/span);
    }
    return median(widths);
  });
  planes.forEach((data,i)=>textures[i].getContext('2d').putImageData(data,0,0));
  let chest=null,seam=null;
  if(garment.category==='tops'){
    seam=shoulderRise(p,(x,y)=>!!alpha[Math.floor(y)*w+Math.floor(x)],w,h);
    // Keep the complete upper garment for portraits. Independent sleeve and
    // torso transforms otherwise paint two different edges over each shoulder.
    for(let i=0;i<alpha.length;i++){
      const neighbors=alpha[i-w]+alpha[i+w]+alpha[i-1]+alpha[i+1];
      raw[i*4+3]=alpha[i]?Math.min(255,83+43*(neighbors||0)):0;
    }
    base.putImageData(pixels,0,0);
    chest=source;
  }
  const cuffs=(garment.id==='polo'||garment.linked?.short)?[0,3].map(i=>cuffDistance(p[i],p[i+1],span,(x,y)=>
    x<0||y<0||x>=w||y>=h?0:alpha[Math.floor(y)*w+Math.floor(x)]?4:2)):[];
  return {textures,p,span,bottom,longSleeves,garment,profile,limbWidths,runs,chest,seam,cuffs};
}

function drawSegment(texture,a,b,c,d,wide) {
  const dx=b[0]-a[0], dy=b[1]-a[1], tx=d[0]-c[0], ty=d[1]-c[1];
  const len=Math.hypot(dx,dy), target=Math.hypot(tx,ty);
  if(len<3 || target<3)return;
  // Independent length and width preserve sleeve volume as an arm foreshortens.
  const inv=1/(len*len), cross=wide/(len*target);
  const m=tx*dx*inv+ty*dy*cross, n=ty*dx*inv-tx*dy*cross;
  const q=tx*dy*inv-ty*dx*cross, r=ty*dy*inv+tx*dx*cross;
  ctx.setTransform(m,n,q,r,c[0]-a[0]*m-a[1]*q,c[1]-a[0]*n-a[1]*r);
  ctx.drawImage(texture,0,0);
}

// Preserve the seam at the shoulders. Compress only the part extending up
// toward the jaw so the collar cannot stretch with the length of the torso.
function collarHeight(rise,span,clearance) {
  const limit=clamp(clearance/span+.045,.20,.32)*span;
  return limit*Math.tanh(rise/limit);
}

function closeTopTransform(look,points,pose,outline,face,ease,height){
  const a=points[0], b=points[3], midline=mid(a,b), span=dist(a,b);
  if(!look.chest || span<30 || b[0]-a[0]<.8*span || height-midline[1]>.52*span)return null;
  // Use the articulated version as soon as a visible elbow needs to move.
  if([13,14].some(i=>inFrame(pose[i]) && pose[i].visibility>.65))return null;
  const ratio=span/look.span;
  const f=profileAt(widthProfile(look.profile,outline,true),0);
  const sx=ratio*ease*clamp(f,.97,1.16),sy=ratio*.91;
  const from=mid(look.p[0],look.p[3]);
  const slope=pair=>Math.atan2(pair[3][1]-pair[0][1],pair[3][0]-pair[0][0]);
  const angle=slope(points)-slope(look.p),c=Math.cos(angle),s=Math.sin(angle);
  const align=outline?.seam!=null && look.seam!=null?
    clamp(look.seam*.91-outline.seam-.012,-.14,.12):0;
  const y=Math.max(midline[1]+span*align,face?face.chin+.055*span:0);
  return [c*sx,s*sx,-s*sy,c*sy,midline[0]-from[0]*c*sx+from[1]*s*sy,
          y-from[0]*s*sx-from[1]*c*sy];
}

function croppedSleeve(a,b,span,elbow,width){
  if(elbow.visibility>=.65 || b[1]-a[1]<span*.45 ||
     Math.min(a[0],width-a[0])>span*.27)return b;
  // The detector extrapolates beyond the sides of a narrow portrait.
  // Keep the sleeve axis near the last visible vertical slice of the arm.
  const sign=a[0]<width/2?-1:1;
  const outward=clamp(sign*(b[0]-a[0])/span,.095,.135);
  return [a[0]+sign*outward*span,a[1]+1.02*span];
}

function wear(look,pose,ease,outline,turn=null,upper=false) {
  if(!look || !pose)return;
  const {textures,p,span,bottom,longSleeves}=look;
  const face=bottom?null:faceBounds(pose,canvas.width,canvas.height);
  const points=pointsOn(pose,canvas.width,canvas.height);
  const shirt=look.garment.category==='tops';
  if(upper && shirt){
    const matrix=closeTopTransform(look,points,pose,outline,face,ease,canvas.height);
    if(matrix){
      ctx.save();
      ctx.setTransform(...matrix);
      ctx.drawImage(look.chest,0,0);
      ctx.restore();
      restoreForeground(pose,face,dist(points[0],points[3]),longSleeves);
      return;
    }
  }
  const t=shirt?shirtPoints(points,look,face,pose,upper):points;
  const polo=['polo','roadster'].includes(look.garment.id)||!!look.garment.linked?.short;
  if(polo && upper && !longSleeves){
    // A cropped elbow is unreliable. Prefer the observed shirt-to-skin
    // boundary and keep the change bounded when sleeves are much longer.
    const across=dist(t[0],t[3]);
    for(const i of [0,3]){
      const elbow=pose[jointOrder[i+1]];
      const measured=t[i+1];
      t[i+1]=croppedSleeve(t[i],measured,across,elbow,canvas.width);
      const length=dist(t[i],t[i+1]);
      if(length<3)continue;
      const projected=!inFrame(elbow) || elbow.visibility<.65;
      const expected=t[i+1]!==measured?length:Math.min(length,across*(projected ? .97 : .84));
      const target=observedCuff(t[i],t[i+1],across);
      const source=look.cuffs[i/3];
      const wanted=target && source?(target+.025)*across*dist(p[i],p[i+1])/(source*span):expected;
      const cover=clamp(wanted,expected,Math.min(across*1.06,length*1.28));
      t[i+1]=lerpPoint(t[i],t[i+1],cover/length);
    }
  }
  const shoulders=mid(t[0],t[3]), hips=mid(t[6],t[9]);
  const torso=dist(hips,shoulders);
  if(hips[1]-shoulders[1]<canvas.height*.05)return;
  if(turn && renderTurn(look,pose,t,ease,outline,turn)) {
    restoreForeground(pose,face,turn.span,longSleeves);
    return;
  }
  if(t[3][0]-t[0][0]<torso*.18)return;
  const factors=widthProfile(look.profile,outline,shirt);
  const dress=look.garment.category==='one-pieces' && look.garment.id!=='kurta';
  // The base shirt collar and waistband can otherwise peek through a fitted
  // JPEG. Give the neck and waist independent allowances without scaling arms.
  if(dress) {
    shoulders[1]-=.052*torso;
    for(const i of [0,3]) t[i][1]-=.035*torso;
  }
  if(shirt)hips[1]+=(look.garment.id==='roadster' ? .123:.091)*torso;
  const across=dist(t[0],t[3]);
  const scale=clamp(across,torso*.60,torso*1.2)/span;
  const width=scale*ease, baseWidth=dist(p[6],p[9]);
  const lower=clamp(dist(t[6],t[9])/baseWidth,scale*.96,scale*1.2)*ease*(shirt?1.09:1.015);
  const refs=[mid(p[0],p[3]),mid(p[6],p[9]),mid(p[7],p[10]),mid(p[8],p[11])];
  const knees=mid(t[7],t[10]), ankles=mid(t[8],t[11]);
  const hem=blend(hips[0],ankles[0],.72);
  const midline=blend(hips[0],hem,.5);
  const kneeX=midline+clamp((knees[0]-midline)*.33,-torso*.09,torso*.09);
  const bend=clamp((t[3][1]-t[0][1])/Math.max(across,1),-.35,.35);
  const skew=clamp((t[9][1]-t[6][1])/Math.max(across,1),-.16,.16);
  const swing=1+clamp((dist(t[8],t[11])-across)/torso*.12,0,.12);
  const lines=[
    [...shoulders,width,bend],[...hips,lower,skew],
    [kneeX,blend(hips[1],ankles[1],.5),lower*swing,skew*.3],
    [hem,ankles[1]+(dress ? .049*torso : 0),lower*swing,0]
  ];
  // Follow the shoulder, waist and hem continuously in source-image coordinates.
  function row(y) {
    const j=y<refs[1][1]?0:y<refs[2][1]?1:2;
    const f=(y-refs[j][1])/Math.max(1,refs[j+1][1]-refs[j][1]);
    const a=lines[j], b=lines[j+1], z=clamp(f,0,1);
    const garmentScale=blend(a[2],b[2],z);
    const correction=profileAt(factors,j+f);
    const fittedScale=correction>1?Math.max(garmentScale,width*correction):garmentScale*correction;
    let height=blend(a[1],b[1],f);
    if(polo && j===0 && f<0){
      const clearance=face?shoulders[1]-face.chin:across*.23;
      height=a[1]-collarHeight(a[1]-height,across,clearance);
    }
    return [blend(a[0],b[0],f),height,fittedScale,blend(a[3],b[3],z),blend(refs[j][0],refs[j+1][0],f)];
  }
  ctx.save();
  const limbs=()=>{
    for(let side=0;side<2;side++) {
      const i=(bottom?6:0)+3*side;
      function limbScale(part){
        const n=side*2+part;
        const observed=outline?.limbs[(bottom?4:0)+n];
        const source=look.limbWidths[n];
        const ratio=observed&&source?clamp(observed*1.06/source,1,1.30):1;
        const sleeve=look.garment.id==='roadster' ? 1.12:1;
        return (bottom?lower:width)*Math.max(ratio,sleeve);
      }
      drawSegment(textures[1+side*2],p[i],p[i+1],t[i],t[i+1],limbScale(0));
      if(bottom||longSleeves) drawSegment(textures[2+side*2],p[i+1],p[i+2],t[i+1],t[i+2],limbScale(1));
    }
  };
  if(bottom)limbs();
  const texture=textures[0], first=Math.max(0,Math.floor(refs[bottom?1:0][1]-span*.67));
  const last=Math.min(texture.height,Math.ceil(refs[bottom?2:3][1]+span*.1));
  const stride=Math.max(3,Math.floor((last-first)/102));
  let a=row(first);
  for(let y=first;y<last;y+=stride) {
    const b=row(y+stride), dy=b[1]-a[1];
    if(dy>.01) {
      ctx.setTransform(a[2],a[3]*a[2],(b[0]-a[0])/dy,1,a[0],a[1]);
      const offset=span*.7*Math.abs(b[2]*b[3]-a[2]*a[3]);
      ctx.drawImage(texture,0,y,texture.width,stride,-a[4],0,texture.width,dy+.7+offset);
    }
    a=b;
  }
  if(!bottom)limbs();
  ctx.restore();
  restoreForeground(pose,face,scale*span,longSleeves);
}

function restoreJaw(face){
  if(!face)return;
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(face.cx,face.cy,face.rx,face.ry,0,0,2*Math.PI);
  ctx.clip();
  ctx.drawImage(sourceFrame(),0,0,canvas.width,canvas.height);
  ctx.restore();
}
