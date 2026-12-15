// Work in unmirrored camera coordinates. The worker never receives the full
// resolution frame. Reuse the source video for detail, labels only for alpha.
let foregroundWorker=null, foregroundReady=false, flight=null, fresh=null;
let foregroundInput=null, matte=null, composite=null, phone=null;
let serial=0, submittedAt=-Infinity, sampleCanvas=null, currentPixels=null, directPhone=null;

function clearForeground(){
  serial++; fresh=phone=matte=composite=foregroundInput=null;
  sampleCanvas=currentPixels=directPhone=null;
  submittedAt=-Infinity;
  $('layersMode').textContent='';
}
function startForeground(){
  function fallback(){
    foregroundWorker?.terminate();foregroundWorker=flight=null;
    foregroundReady=false;fresh=phone=null;
    $('layersMode').textContent='Basic layering';
  }
  if(typeof Worker==='undefined' || typeof OffscreenCanvas==='undefined')return fallback();
  try{
    foregroundWorker=new Worker('/mirror/foreground-worker.js');
    foregroundWorker.onerror=e=>{console.warn('Layers worker',e.message);fallback();};
    foregroundWorker.onmessage=({data})=>{
      if(data.warning){console.warn('Layers',data.warning);return;}
      if(data.error){console.warn('Layers',data.error);return fallback();}
      if(data.ready){foregroundReady=true;return;}
      if(data.phones){
        if(!flight || data.id!==serial)return;
        const {time,pose,crop}=flight;
        const found=findPhone(data.phones,crop,pose,canvas.width,canvas.height);
        if(found)phone={...found,time,pose};
        return;
      }
      const job=flight;flight=null;
      if(job && data.id===serial){
        fresh={...job,...data};
        if(photoStill)draw();
      }else if(photoStill && !fresh)draw();
    };
  }catch{fallback();}
}

function foregroundCrop(p,w,h){
  const [a,,,b]=pointsOn(p,w,h),center=mid(a,b);
  const span=Math.max(dist(a,b),Math.abs(center[1]-p[0].y*h)*1.4,w*.065);
  const x=Math.max(0,center[0]-span*1.13),y=Math.max(0,center[1]-span*.98);
  const width=Math.min(w,center[0]+span*1.13)-x;
  const height=Math.min(h,center[1]+span*1.95)-y;
  return {x,y,width,height,span};
}
function requestForeground(pose){
  const time=performance.now();
  const crop=foregroundCrop(pose,canvas.width,canvas.height);
  const {x,y,width,height,span}=crop,scale=208/Math.max(width,height);
  const w=Math.round(width*scale),h=Math.round(height*scale);
  if(!sampleCanvas)sampleCanvas=layer(208,208);
  const probe=sampleCanvas.getContext('2d',{willReadFrequently:true});
  probe.drawImage(sourceFrame(),x,y,width,height,0,0,w,h);
  const pixels=probe.getImageData(0,0,w,h).data;
  currentPixels={pixels,w,h,crop};
  const fast=phoneEdges(pixels,w,h,span*scale);
  directPhone=fast?{x:x+fast.x*width/w,y:y+fast.y*height/h,width:fast.width*width/w,height:fast.height*height/h}:null;
  if(!foregroundReady || flight || time-submittedAt<90)return;
  try{
    if(!foregroundInput)foregroundInput=new OffscreenCanvas(w,h);
    if(foregroundInput.width!==w)foregroundInput.width=w;
    if(foregroundInput.height!==h)foregroundInput.height=h;
    foregroundInput.getContext('2d').drawImage(sampleCanvas,0,0,w,h,0,0,w,h);
    const frame=foregroundInput.transferToImageBitmap();
    submittedAt=time;
    const scan=[15,16].some(i=>pose[i].visibility>.32 && pose[i].y<pose[i-4].y+span/canvas.height*1.35);
    flight={crop:{...crop,w,h},pose,time,pixels};
    foregroundWorker.postMessage({frame,time,id:++serial,scan},[frame]);
  }catch(error){
    console.warn('Layers frame',error.name);
    foregroundWorker?.terminate();foregroundWorker=flight=null;foregroundReady=false;
  }
}

// Fast path for a dark, upright phone held in front of a lighter shirt.
// Require four long, aligned contrast edges. Empty space, a single cuff,
// and a dark shirt by itself must not punch a hole through the garment.
function phoneEdges(rgba,w,h,span){
  const luma=new Uint8Array(w*h);
  for(let i=0,j=0;i<luma.length;i++,j+=4)luma[i]=(rgba[j]+2*rgba[j+1]+rgba[j+2])>>2;
  const min=Math.max(10,Math.round(span*.135)), max=Math.min(w*.65,Math.ceil(span*.46));
  let best=null,score=0;
  function line(i,step,across,n){
    let count=0;
    for(let j=0;j<n;j++,i+=step){
      const inside=luma[i+across];
      if(inside<116 && luma[i-2*across]-inside>35)count++;
    }
    return count/n;
  }
  for(let y=3;y<h-min*1.45-3;y++){
    for(let x=3;x<w-min-3;x++){
      const i=y*w+x;
      if(luma[i]>=112 || luma[i-w*2]-luma[i]<40 || luma[i-2]-luma[i]<40)continue;
      for(let width=min;width<=max && x+width<w-3;width++){
        const right=i+width-1;
        if(luma[right+2]-luma[right]<30 || luma[right-w*2]-luma[right]<30)continue;
        const top=line(i,1,w,width);
        if(top<.76)continue;
        const lo=Math.floor(width*1.47),hi=Math.min(h-y-3,Math.ceil(width*2.45));
        if(line(i,w,1,lo)<.47 || line(right,w,-1,lo)<.47)continue;
        for(let height=lo;height<=hi;height++){
          const bottom=line(i+(height-1)*w,1,-w,width);
          if(bottom<.56)continue;
          const sideA=line(i,w,1,height),sideB=line(right,w,-1,height);
          if(Math.min(sideA,sideB)<.55)continue;
          const confidence=top+bottom+sideA+sideB;
          if(confidence>=3.23 && confidence>score){
            score=confidence;best={x:x-.5,y:y-.5,width:width+1,height:height+1};
          }
        }
      }
    }
  }
  return best;
}

function findPhone(boxes,crop,pose,w,h){
  const {span}=crop;
  for(const b of boxes){
    const x=crop.x+b.originX*crop.width/crop.w,y=crop.y+b.originY*crop.height/crop.h;
    const width=b.width*crop.width/crop.w,height=b.height*crop.height/crop.h;
    if(Math.min(width,height)<span*.055 || Math.max(width,height)>span*.96 ||
       Math.max(width,height)>3.5*Math.min(width,height))continue;
    // A phone can obscure all fingertip landmarks. Accept a confident box in
    // that case, but require a nearby wrist for weaker detections.
    const distances=[15,16].map(i=>pose[i].visibility<.35?Infinity:
      Math.hypot(Math.max(0,Math.abs(pose[i].x*w-x-width/2)-width/2),
                 Math.max(0,Math.abs(pose[i].y*h-y-height/2)-height/2)));
    const nearest=Math.min(...distances);
    if(nearest>span*.35 && b.score<.53)continue;
    return {x,y,width,height,span,anchor:nearest<=span*.35?15+distances.indexOf(nearest):null};
  }
  return null;
}
function trackedPhone(last,pose,w,h,now){
  if(!last || now-last.time>360)return null;
  const i=last.anchor;
  let dx=0,dy=0;
  if(i && pose[i].visibility>.4){
    dx=(pose[i].x-last.pose[i].x)*w;dy=(pose[i].y-last.pose[i].y)*h;
    if(Math.hypot(dx,dy)>last.span*.42)return null;
  }
  return {...last,x:last.x+dx,y:last.y+dy};
}

// Category order from the pinned selfie multiclass model. Keep actual hair
// and face detail. Only bring body skin and accessories forward near hands.
function handZones(pose,w,h,span,longSleeves){
  const at=i=>[pose[i].x*w,pose[i].y*h];
  const zones=[];
  for(const side of [0,1]){
    const i=15+side, wrist=pose[i];
    if(wrist.visibility<.36 || wrist.z>pose[11+side].z+.16)continue;
    const a=at(i),elbow=at(i-2);
    const fingers=[i+2,i+4,i+6].filter(n=>pose[n].visibility>.32).map(at)
      .filter(p=>dist(p,a)<span*.51);
    const palm=fingers.length?mid(a,fingers[0]):a;
    const end=longSleeves?a:lerpPoint(a,elbow,.80);
    zones.push({a,end,palm,elbow,fingers,side,span});
  }
  return zones;
}
function foregroundPixels(out,job,zones,face,longSleeves,current){
  const {labels,width:w,height:h,crop}=job;
  const {span}=crop, sx=crop.width/w,sy=crop.height/h;
  for(let i=0;i<labels.length;i++){
    const label=labels[i];
    if(!label || label===4)continue;
    const x=crop.x+(i%w+.5)*sx,y=crop.y+(Math.floor(i/w)+.5)*sy;
    let visible=face && (label===1 || label===3) &&
      Math.abs(x-face.cx)<span*.65 && y<face.chin+(label===1 ? .95:.055)*span;
    if(!visible)for(const {a,end,palm} of zones){
      const dx=end[0]-a[0],dy=end[1]-a[1];
      const f=clamp(((x-a[0])*dx+(y-a[1])*dy)/Math.max(1,dx*dx+dy*dy),0,1);
      const nearArm=(x-a[0]-dx*f)**2+(y-a[1]-dy*f)**2 < (.175*span)**2;
      const nearHand=(x-palm[0])**2+(y-palm[1])**2 < (.32*span)**2;
      const held=label===5 && Math.abs(x-palm[0])<.41*span && Math.abs(y-palm[1])<.56*span;
      if(held || ((label===2 || label===3) && (nearHand || (!longSleeves && nearArm)))){
        visible=true;break;
      }
    }
    if(!visible)continue;
    // Reject old classifications when a hand has moved away. Compare
    // at the same camera location, even when the crop has recentered.
    if(current){
      const u=Math.floor((x-current.crop.x)*current.w/current.crop.width);
      const v=Math.floor((y-current.crop.y)*current.h/current.crop.height);
      if(u<0||v<0||u>=current.w||v>=current.h)continue;
      const a=4*i,b=4*(u+v*current.w);
      const delta=Math.max(Math.abs(current.pixels[b]-job.pixels[a]),
        Math.abs(current.pixels[b+1]-job.pixels[a+1]),Math.abs(current.pixels[b+2]-job.pixels[a+2]));
      out[b+3]=255*clamp((72-delta)/43,0,1);
    }else out[4*i+3]=255;
  }
}
// A hand can travel between mask updates. Sample the two cheeks under
// current lighting, then recover matching pixels near the CURRENT fingers.
// No fixed skin tone or user profile. Ignore flat, uninformative samples.
function recoverHands(out,current,zones,face){
  const {pixels,w,h,crop}=current;
  const sx=w/crop.width,sy=h/crop.height;
  const u=x=>Math.floor((x-crop.x)*sx),v=y=>Math.floor((y-crop.y)*sy);
  const samples=[];
  for(const side of [-1,1]){
    const x=u(face.cx+side*.48*face.rx),y=v(face.cy+.36*face.ry);
    if(x<1||x>=w-1||y<1||y>=h-1)continue;
    const k=4*(y*w+x);
    const r=pixels[k],g=pixels[k+1],b=pixels[k+2];
    if(Math.max(r,g,b)-Math.min(r,g,b)>14)samples.push([r,g,b]);
  }
  if(!samples.length)return;
  for(const {a,palm,fingers,span} of zones){
    if(!fingers.length)continue;
    const radius=.30*span;
    const x0=Math.max(0,u(palm[0]-radius)),x1=Math.min(w-1,u(palm[0]+radius));
    const y0=Math.max(0,v(palm[1]-radius)),y1=Math.min(h-1,v(palm[1]+radius));
    const points=[a,palm,...fingers];
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
      const k=(y*w+x)*4;
      if(out[k+3]===255)continue;
      const r=pixels[k],g=pixels[k+1],b=pixels[k+2];
      if(Math.max(r,g,b)-Math.min(r,g,b)<12)continue;
      for(const [red,green,blue] of samples){
        const dr=r-red,dg=g-green,db=b-blue;
        const error=Math.max(Math.abs(dr-dg),Math.abs(dg-db),Math.abs(dr-db));
        if(error>28 || Math.abs(dr+dg+db)>246)continue;
        const px=crop.x+x/sx,py=crop.y+y/sy;
        if(!points.some(([cx,cy])=>(cx-px)**2+(cy-py)**2<(.16*span)**2))continue;
        out[k+3]=Math.max(out[k+3],255*clamp((28-error)/11,0,1));
      }
    }
  }
}
function cutout(path){
  ctx.save();ctx.clip(path);
  ctx.drawImage(sourceFrame(),0,0,canvas.width,canvas.height);ctx.restore();
}
function restoreArms(zones,longSleeves){
  if(longSleeves)return;
  for(const {a,elbow,span} of zones){
    const path=new Path2D();
    const length=dist(a,elbow);
    // Recover the narrow center of a sleeved forearm as it crosses the
    // chest. The pixel mask supplies the actual exposed skin boundary.
    if(length>.16*span && a[1]<elbow[1]){
      const ix=(a[1]-elbow[1])/length,iy=(elbow[0]-a[0])/length;
      const base=lerpPoint(elbow,a,.13);
      const pt=(p,k)=>[p[0]+ix*span*k,p[1]+iy*span*k];
      path.moveTo(...pt(base,.094));path.lineTo(...pt(a,.066));
      path.lineTo(...pt(a,-.066));path.lineTo(...pt(base,-.094));path.closePath();
      cutout(path);
    }
  }
}
function observedCuff(a,b,span){
  if(!fresh || performance.now()-fresh.time>450)return null;
  const {crop,width,height,labels}=fresh;
  return cuffDistance(a,b,span,(x,y)=>{
    const u=Math.floor((x-crop.x)*width/crop.width),v=Math.floor((y-crop.y)*height/crop.height);
    return u<0||u>=width||v<0||v>=height?0:labels[v*width+u];
  });
}
function restoreForeground(pose,face,span,longSleeves,personal=false){
  const w=canvas.width,h=canvas.height,time=performance.now();
  const job=fresh && (photoStill || time-fresh.time<1400)?fresh:null;
  const device=directPhone || trackedPhone(phone,pose,w,h,photoStill && phone?phone.time:time);
  const mode=device?'Phone in front':job?(job.devices?'Face, hands & phone':'Face & hands'):
    !foregroundWorker?'Basic layering':!foregroundReady?'Loading layers…':fresh?'Layers delayed':'Starting layers…';
  if($('layersMode').textContent!==mode)$('layersMode').textContent=mode;
  // A coarse face ellipse includes pieces of a raised collar. Use the
  // actual face mask when available on a personalized frame.
  if(!personal || !job)restoreJaw(face);
  const zones=handZones(pose,w,h,span,longSleeves);
  if(!personal || !job)restoreArms(zones,longSleeves);
  if(currentPixels && (job || zones.length)){
    const {w:width,h:height,crop}=currentPixels;
    if(!matte || matte.width!==width || matte.height!==height)matte=layer(width,height);
    const mask=matte.getContext('2d');
    const image=mask.createImageData(width,height);
    if(job)foregroundPixels(image.data,job,zones,face,longSleeves,currentPixels);
    if(zones.length && face)recoverHands(image.data,currentPixels,zones,face);
    mask.putImageData(image,0,0);
    // Use fresh video pixels even when the segmentation runs at a lower rate.
    if(!composite)composite=layer(w,h);
    const c=composite.getContext('2d');
    c.globalCompositeOperation='copy';c.drawImage(sourceFrame(),0,0,w,h);
    c.globalCompositeOperation='destination-in';
    c.drawImage(matte,crop.x,crop.y,crop.width,crop.height);
    ctx.drawImage(composite,0,0);
  }
  if(device){
    const path=new Path2D();
    const {x,y,width,height}=device;
    if(path.roundRect)path.roundRect(x,y,width,height,.115*Math.min(width,height));
    else path.rect(x,y,width,height);
    cutout(path);
  }
}
