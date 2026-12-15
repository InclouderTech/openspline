// AWS fits one selected frame. Motion and any later camera pixels stay local.
function topAdvice(pose,w,h){
  if(!pose || ![0,11,12].every(i=>inFrame(pose[i])))return 'Show your face and both shoulders';
  const span=(pose[11].x-pose[12].x)*w;
  if(span<Math.max(42,h*.095))return 'Move closer and face forward';
  if(Math.abs(pose[11].z-pose[12].z)*w>span*.68)return 'Face the camera for the fit';
  const shoulders=(pose[11].y+pose[12].y)*.5;
  if((1-shoulders)*h<span*.24)return 'Step back to show more of your shirt';
  if([15,16].some(i=>inFrame(pose[i]) && pose[i].y<shoulders+span*.42/h))
    return 'Lower your hands for the fit';
  return '';
}

// Retain all visible sleeves. Limit excess background on wide cameras so
// more of the render resolution goes to the garment and its wearer.
function topCrop(pose,w,h){
  const bounds=subjectBounds(pose,w,h);
  if(!bounds || w<=.80*h)return {x:0,y:0,w,h};
  const width=Math.min(w,Math.ceil(Math.max(bounds.right-bounds.left,.8*h)));
  const x=clamp(Math.round((bounds.left+bounds.right-width)/2),0,w-width);
  return {x,y:0,w:width,h};
}

function topReference(pose,w,h,crop){
  return pose.map(({x,y,visibility})=>({
    x:(x*w-crop.x)/crop.w,y:(y*h-crop.y)/crop.h,visibility
  }));
}

// Pixel positions are references to the unmirrored source crop. Keep the
// shoulder baseline, two arms and waist independent of the preview viewport.
function anchors(pose,w,h){
  return [12,11,14,13,16,15,24,23].map(i=>{
    const p=pose[i];
    return {x:p.x*w,y:p.y*h,ok:p.visibility>.55 && p.x>-.025 && p.x<1.025 && p.y>0 && p.y<1.03};
  });
}
function basis(points){
  const [a,b]=points,x=(a.x+b.x)/2,y=(a.y+b.y)/2;
  const span=Math.hypot(b.x-a.x,b.y-a.y);
  return {x,y,span,c:(b.x-a.x)/span,s:(b.y-a.y)/span};
}
function localPosition(b,x,y){
  const dx=(x-b.x)/b.span,dy=(y-b.y)/b.span;
  return [b.c*dx+b.s*dy,b.c*dy-b.s*dx];
}
function motionGrid(w,h,joints){
  const origin=basis(joints);
  if(!Number.isFinite(origin.span) || origin.span<15)return null;
  const nx=36,ny=48,points=[],indices=[];
  // One outer row/column can cover a little more shirt when the wearer
  // backs away from a cropped camera view. The shader gates it on clothing.
  for(let j=0;j<=ny+1;j++)for(let i=-1;i<=nx+1;i++){
    const margin=.32*origin.span/w;
    const u=i<0?-margin:i>nx?1+margin:i/nx;
    const v=j>ny?1+.45*origin.span/h:j/ny;
    const [x,y]=localPosition(origin,u*w,v*h);
    const side=x<0?0:1;
    const elbow=joints[2+side],wrist=joints[4+side];
    const [ex,ey]=localPosition(origin,elbow.x,elbow.y);
    const [wx,wy]=localPosition(origin,wrist.x,wrist.y);
    // Tie the collar to the shoulder line. Smoothly transfer influence from
    // the inner panel to the arm so the two regions cannot tear apart.
    const outer=clamp((Math.abs(x)-.31)/.21,0,1);
    const arm=outer*outer*(3-2*outer)*clamp(y/Math.max(.46,ey),0,1);
    const wristWeight=wrist.ok && wy>ey+.15?clamp((y-ey)/(wy-ey),0,1):0;
    const distance=Math.abs(x-blend(ex,wx,wristWeight));
    const sleeve=elbow.ok?arm*clamp((.57-distance)/.3,0,1):0;
    const waist=(1-sleeve)*clamp(y/1.36,0,1);
    points.push({x,y,u,v,side,elbow:sleeve*(1-wristWeight),wrist:sleeve*wristWeight,
                 left:waist*clamp(.5-x,0,1),right:waist*clamp(.5+x,0,1)});
    if(i<=nx && j<=ny){
      const k=points.length-1,row=nx+3;
      indices.push(k,k+1,k+row,k+row,k+1,k+row+1);
    }
  }
  return {origin,joints,points,indices:new Uint16Array(indices),vertices:new Float32Array(points.length*4)};
}
function followMotion(grid,current,w,h,ease){
  const b=basis(current);
  if(!Number.isFinite(b.span) || b.span<14 || b.c<.55)return null;
  const errors=current.map((q,i)=>{
    const p=grid.joints[i];
    if(!p.ok || !q.ok)return [0,0];
    const [u,v]=localPosition(grid.origin,p.x,p.y);
    const [x,y]=localPosition(b,q.x,q.y);
    // Limit lateral folds when an arm passes the center of the chest.
    const bound=i>=6 ? .20 : .35;
    return [clamp(x-u,-bound,bound),clamp(y-v,-bound,bound)];
  });
  let k=0;
  for(const v of grid.points){
    const arm=errors[2+v.side],hand=errors[4+v.side];
    const x=v.x*ease+v.left*errors[6][0]+v.right*errors[7][0]+v.elbow*arm[0]+v.wrist*hand[0];
    const y=v.y+v.left*errors[6][1]+v.right*errors[7][1]+v.elbow*arm[1]+v.wrist*hand[1];
    grid.vertices[k++]=(b.x+b.span*(b.c*x-b.s*y))/w;
    grid.vertices[k++]=(b.y+b.span*(b.s*x+b.c*y))/h;
    grid.vertices[k++]=v.u;
    grid.vertices[k++]=v.v;
  }
  return b;
}

// The fitted mask alone misses the old collar, long sleeves and hem. Keep
// generated pixels over those areas, including the revealed neck and arms.
// Build a narrow extension from the nearest fabric once, on receipt. Only
// pixels classified as clothing in the live video can use this extension.
function replacementTexture(rgba,mask,radius){
  const {width:w,height:h,fabric,replaced}=mask, n=w*h;
  const labels=new Uint8Array(n),distances=new Uint8Array(n);
  const queue=new Int32Array(n);
  for(let k=0;k<replaced.length;k+=2)labels.fill(1,replaced[k],replaced[k+1]);
  for(let k=0;k<fabric.length;k+=2)labels.fill(2,fabric[k],fabric[k+1]);
  // An isolated sliver of reconstructed skin, far from any other part
  // of the fit, can leave a dark line along a moving forearm.
  const thin=Math.max(2,Math.round(radius*.17));
  for(let i=0;i<n;){
    if(labels[i]!==1){i++;continue;}
    const start=i,end=i-i%w+w;
    while(i<end && labels[i]===1)i++;
    if(i-start<=thin && labels[start-1]!==2 && labels[i]!==2 &&
       labels[start-w]!==2 && labels[start+w]!==2)labels.fill(0,start,i);
  }
  let first=0,last=0;
  for(let i=0;i<n;i++){
    rgba[i*4+3]=labels[i]?255:0;
    if(labels[i] && (!labels[i-1] || !labels[i+1] || !labels[i-w] || !labels[i+w]))
      queue[last++]=i;
  }
  const feather=Math.max(2,Math.round(radius*.22));
  function spread(a,b){
    if(b<0 || b>=n || labels[b] || distances[b])return;
    const d=distances[b]=distances[a]+1,src=a*4,dst=b*4;
    if(labels[a]===1){
      // Feather generated skin into the original neck and arm, retaining
      // each pixel's own color. Do not grow skin across moving clothing.
      labels[b]=1;
      rgba[dst+3]=Math.round(255*(1-d/(feather+1)));
      if(d<feather)queue[last++]=b;
      return;
    }
    rgba[dst]=rgba[src];rgba[dst+1]=rgba[src+1];rgba[dst+2]=rgba[src+2];
    rgba[dst+3]=d===1?140:5;
    if(d<radius)queue[last++]=b;
  }
  while(first<last){
    const i=queue[first++];
    if(i%w)spread(i,i-1);
    if(i%w!==w-1)spread(i,i+1);
    spread(i,i-w);spread(i,i+w);
  }
  return rgba;
}
// The local model calls trousers and shirts "clothing". Limit any extra
// coverage to the fitted shirt so the hem cannot smear down over a belt.
function extensionLimits(mask,origin){
  const {width:w,height:h,fabric}=mask;
  let last=0;
  for(let k=0;k<fabric.length;k+=2){
    const end=fabric[k+1]-1;
    if(fabric[k]<=end && end-fabric[k]>.05*origin.span)last=Math.max(last,Math.floor(end/w));
  }
  const bottom=last>=h-2?2:(last+1)/h;
  return [origin.y/h,bottom];
}
function preparePersonal(image,mask,pose,garment){
  if(!mask?.fabric?.length || !pose || !Array.isArray(mask.replaced))return null;
  const {width:w,height:h}=mask;
  if(w!==image.naturalWidth || h!==image.naturalHeight || w*h>4000000)return null;
  const grid=motionGrid(w,h,anchors(pose,w,h));
  if(!grid)return null;
  const surface=layer(w,h),g=surface.getContext('2d');
  g.drawImage(image,0,0);
  const data=g.getImageData(0,0,w,h);
  const pixels=replacementTexture(data.data,mask,clamp(Math.round(grid.origin.span*.13),6,72));
  return {pixels,grid,w,h,limits:extensionLimits(mask,grid.origin),
          longSleeves:garment.linked?!garment.linked.short:garment.id==='roadster'||garment.id==='top'};
}
function matteBox(job,now,pose,w,h){
  if(!job || now-job.time>1100)return null;
  const before=anchors(job.pose,w,h),current=anchors(pose,w,h);
  const src=basis(before),dst=basis(current);
  const ratio=dst.span/src.span;
  if(!(ratio>.80 && ratio<1.24) || Math.abs(dst.s-src.s)>.27)return null;
  // On slower devices the segmentation can arrive several pose frames
  // late. Only reuse it while the relative limb positions still agree.
  if(now-job.time>380){
    if(Math.abs(dst.s-src.s)>.09 || Math.abs(ratio-1)>.10)return null;
    for(let i=2;i<current.length;i++){
      const p=before[i],q=current[i];
      if(p.ok!==q.ok)return null;
      if(!p.ok)continue;
      const dx=q.x-dst.x-(p.x-src.x)*ratio,dy=q.y-dst.y-(p.y-src.y)*ratio;
      if(Math.hypot(dx,dy)>dst.span*.085)return null;
    }
  }
  const crop=job.crop;
  return [(dst.x+(crop.x-src.x)*ratio)/w,(dst.y+(crop.y-src.y)*ratio)/h,
          crop.width*ratio/w,crop.height*ratio/h];
}


// The red channel marks clothing. Green preserves the silhouette, including
// gaps between an arm and the waist where generation may invent more fabric.
function motionMatte(labels){
  const mask=new Uint8Array(2*labels.length);
  for(let i=0;i<labels.length;i++){
    if(labels[i]===4)mask[2*i]=255;
    if(labels[i]!==0)mask[2*i+1]=255;
  }
  return mask;
}

// Draw the entire fit as one connected mesh.
function liveRenderer(){
  const surface=layer(1,1);
  const gl=surface.getContext('webgl2',{alpha:true,antialias:false,premultipliedAlpha:true,depth:false});
  if(!gl)return null;
  const program=gl.createProgram();
  function shader(type,source){
    const s=gl.createShader(type);
    gl.shaderSource(s,'#version 300 es\nprecision highp float;\n'+source);
    gl.compileShader(s);
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(s));
    gl.attachShader(program,s);gl.deleteShader(s);
  }
  shader(gl.VERTEX_SHADER,`
    layout(location=0) in vec4 point;
    out vec2 uv;
    out vec2 screenPos;
    void main(){
      screenPos=point.xy;
      uv=point.zw;
      gl_Position=vec4(2.0*point.x-1.0,1.0-2.0*point.y,0.0,1.0);
    }`);
  shader(gl.FRAGMENT_SHADER,`
    in vec2 uv;
    in vec2 screenPos;
    uniform sampler2D fitted;
    uniform sampler2D clothing;
    uniform vec4 box;
    uniform vec2 limits;
    out vec4 color;
    void main(){
      vec4 p=texture(fitted,uv);
      bool border=uv.x<0. || uv.x>1. || uv.y>1.;
      // A tiny change in shoulder span must not open a straight strip of
      // the old shirt along an edge that was clipped at capture time.
      float over=max(max(-uv.x,uv.x-1.),uv.y-1.);
      float alpha=smoothstep(.025,.98,p.a)*(1.-smoothstep(.025,.044,over));
      // Keep the AWS pixels over the full original shirt, including new
      // arm pixels below shorter cuffs. Gate only the added margin.
      if(box.z>0. && p.a>.009 && (border || p.a<.99)){
        vec2 q=(screenPos-box.xy)/box.zw;
        if(all(greaterThanEqual(q,vec2(0.))) && all(lessThanEqual(q,vec2(1.)))){
          vec2 mask=texture(clothing,q).rg;
          float shirt=smoothstep(.45,.92,mask.r);
          float sleeve=smoothstep(limits.x,limits.x+.1,uv.y);
          float aboveHem=1.-smoothstep(limits.y-.04,limits.y,uv.y);
          // Preserve the detailed collar and shoulder seams. The local
          // segmentation is coarser and may cut into the new neckline.
          float extend=shirt*aboveHem*(border?1.:mix(.40,1.,sleeve));
          float gap=smoothstep(.02,.56,mask.g);
          alpha=max(alpha,extend*mix(1.,gap,sleeve));
        }
      }
      color=vec4(p.rgb,1.)*alpha;
    }`);
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0,4,gl.FLOAT,false,16,0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
  const box=gl.getUniformLocation(program,'box'),limits=gl.getUniformLocation(program,'limits');
  function texture(unit,name){
    gl.activeTexture(gl.TEXTURE0+unit);
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.uniform1i(gl.getUniformLocation(program,name),unit);
    for(const p of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,p,gl.CLAMP_TO_EDGE);
    for(const p of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER])gl.texParameteri(gl.TEXTURE_2D,p,gl.LINEAR);
  }
  texture(0,'fitted');texture(1,'clothing');
  let lastFit,lastLabels;
  function clear(){
    lastFit=lastLabels=null;
    for(const i of [0,1]){
      gl.activeTexture(gl.TEXTURE0+i);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  clear();
  function paint(fit,w,h,job,region){
    if(gl.isContextLost())return false;
    const scale=Math.min(1,1440/Math.max(w,h));
    const width=Math.round(w*scale),height=Math.round(h*scale);
    if(surface.width!==width || surface.height!==height){
      surface.width=width;surface.height=height;
      gl.viewport(0,0,width,height);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    if(lastFit!==fit){
      gl.uniform2fv(limits,fit.limits);
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,fit.w,fit.h,0,gl.RGBA,gl.UNSIGNED_BYTE,fit.pixels);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,fit.grid.indices,gl.STATIC_DRAW);
      lastFit=fit;
    }
    if(region && job.labels!==lastLabels){
      const mask=motionMatte(job.labels);
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RG8,job.width,job.height,0,gl.RG,gl.UNSIGNED_BYTE,mask);
      lastLabels=job.labels;
    }
    gl.uniform4fv(box,region||[0,0,0,0]);
    gl.bufferData(gl.ARRAY_BUFFER,fit.grid.vertices,gl.DYNAMIC_DRAW);
    gl.drawElements(gl.TRIANGLES,fit.grid.indices.length,gl.UNSIGNED_SHORT,0);
    ctx.drawImage(surface,0,0,w,h);
    return true;
  }
  return {paint,clear};
}

let fittedRenderer;
function drawPersonal(fit,pose,ease){
  if(!fit)return false;
  const w=canvas.width,h=canvas.height,now=performance.now();
  const b=followMotion(fit.grid,anchors(pose,w,h),w,h,ease);
  if(!b)return false;
  const region=matteBox(fresh,now,pose,w,h);
  try{
    if(fittedRenderer===undefined)fittedRenderer=liveRenderer();
    if(fittedRenderer?.paint(fit,w,h,fresh,region)){
      fit.tracking=region?'Outline':'Pose only';
      restoreForeground(pose,faceBounds(pose,w,h),b.span,fit.longSleeves,true);
      return true;
    }
  }catch(err){
    console.warn('Live mesh unavailable',err.name);
    fittedRenderer=null;
  }
  // A complete front image remains usable on devices without WebGL 2.
  fit.tracking='Basic';
  if(!fit.flat){
    fit.flat=layer(fit.w,fit.h);
    const flat=fit.flat.getContext('2d'),pixels=flat.createImageData(fit.w,fit.h);
    pixels.data.set(fit.pixels);flat.putImageData(pixels,0,0);
  }
  const a=fit.grid.origin;
  ctx.save();
  ctx.translate(b.x,b.y);ctx.rotate(Math.atan2(b.s,b.c));
  ctx.scale(b.span/a.span*ease,b.span/a.span);
  ctx.rotate(-Math.atan2(a.s,a.c));ctx.drawImage(fit.flat,-a.x,-a.y);ctx.restore();
  restoreForeground(pose,faceBounds(pose,w,h),b.span,fit.longSleeves,true);
  return true;
}
