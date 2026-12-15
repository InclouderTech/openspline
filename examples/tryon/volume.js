// The same textured surfaces support interactive inspection and live turns.
// Coordinates use shoulder spans with +X to the right, +Y down and +Z toward
// the viewer. The depth buffer places a far sleeve behind the torso.
const tau=2*Math.PI;
const angleDelta=(a,b)=>Math.atan2(Math.sin(b-a),Math.cos(b-a));
const angleMix=(a,b,t)=>a+angleDelta(a,b)*t;
function turnEstimate(pose,world,w,h,previous){
  if(!pose || ![11,12,23,24].every(i=>Number.isFinite(pose[i]?.z)))return null;
  const p=pointsOn(pose,w,h);
  const length=dist(mid(p[0],p[3]),mid(p[6],p[9]));
  if(length<h*.06 || Math.max(pose[11].visibility,pose[12].visibility)<.55 ||
     Math.max(pose[23].visibility,pose[24].visibility)<.5)return null;
  function angle(left,right){
    const a=world?.[left]||pose[left], b=world?.[right]||pose[right];
    return Math.atan2(a.z-b.z,a.x-b.x);
  }
  const yaw=angle(11,12), hips=angle(23,24);
  if(!Number.isFinite(yaw+hips))return null;
  // The horizontal projection collapses in profile. Learn the frontal span
  // relative to trunk length and carry that measurement through the turn.
  const width=dist(p[0],p[3]);
  const straight=Math.abs(yaw)<.35 && width>.4*length;
  const ratio=straight?blend(previous?.ratio??width/length,width/length,.24):previous?.ratio;
  const span=length*clamp(ratio??.70,.53,1.07);
  const smooth=(old,a)=>old===undefined?a:angleMix(old,a,clamp(.28+Math.abs(angleDelta(old,a)),.3,.85));
  const shoulder=smooth(previous?.shoulder,yaw);
  const hip=smooth(previous?.hip,angleMix(yaw,hips,.52));
  const amount=Math.abs(angleDelta(0,shoulder));
  return {shoulder,hip,span,straight,ratio,active:amount>(previous?.active ? .40:.53)};
}

// A turned pose needs a second measurement in image space. Retain frontal
// proportions but let a reliable silhouette shift the projected center and
// cover a wider chest or belly. Reject arms, empty masks and edge cutoffs.
function projectedTorso(pose,mask,span,last){
  const {width:w,height:h}=mask, data=mask.getAsFloat32Array();
  const p=pointsOn(pose,w,h), shoulders=mid(p[0],p[3]), hips=mid(p[6],p[9]);
  const inside=(x,y)=>x>=0&&y>=0&&x<w&&y<h&&data[Math.floor(y)*w+Math.floor(x)]>.56;
  return sections.map((t,i)=>{
    const c=lerpPoint(shoulders,hips,t);
    const run=crossSection(inside,c,[1,0],span);
    const before=last?.[i];
    if(!run || run[0]>=c[0]-1 || run[1]>=w-c[0]-1)return null;
    const width=(run[0]+run[1])/span;
    if(width<.38 || width>1.43)return null;
    const offset=clamp((run[1]-run[0])/(2*span),-.11,.11);
    const radius=width*.517;
    return before?[blend(before[0],offset,.30),blend(before[1],radius,.30)]:[offset,radius];
  });
}
function correctTurn(row,angle,projection){
  const t=row.j+row.u;
  if(!projection || t<-.15 || t>1.6)return [0,1];
  const weight=clamp((t+.15)*4,0,1)*clamp((1.6-t)/.6,0,1);
  const projected=Math.hypot(row.radius*Math.cos(angle),row.depth*Math.sin(angle));
  const adjust=projection.map(measure=>measure?clamp(measure[1]/projected,1,1.23):1);
  const offsets=projection.map(measure=>1+(measure?.[0]||0));
  return [(profileAt(offsets,t)-1)*weight,blend(1,profileAt(adjust,t),weight)];
}

// Fill holes left by hands in the segmented garment with nearby fabric.
// Only pixels inside the garment mask can enter the color texture.
function clothAtlas(look){
  const {width:w,height:h}=look.textures[0], pixels=new Uint8Array(w*h*4);
  const rows=Array.from({length:h},()=>[]);
  const mask=new Uint8Array(w*h), inset=Math.max(2,Math.round(look.span*.027));
  for(let k=0;k<look.runs.length;k+=2)mask.fill(1,look.runs[k],look.runs[k+1]);
  // The predicted seam mixes fabric, skin and background. Erode in both
  // dimensions before extending interior texels across the boundary.
  for(let k=0;k<look.runs.length;k+=2){
    for(let i=look.runs[k]+inset;i<look.runs[k+1]-inset;i++){
      if(mask[i-w*inset] && mask[i+w*inset])rows[Math.floor(i/w)].push(i%w);
    }
  }
  const source=layer(w,h),context=source.getContext('2d');
  for(const t of look.textures)context.drawImage(t,0,0);
  const rgba=context.getImageData(0,0,w,h).data;
  let previous=-1;
  for(let y=0;y<h;y++){
    const xs=rows[y];
    if(xs.length<6)continue;
    let j=0;
    for(let x=0;x<w;x++){
      while(j+1<xs.length && x>(xs[j]+xs[j+1])*.5)j++;
      const edge=xs[j], reach=Math.min(Math.abs(x-edge),Math.round(look.span*.10));
      const reflected=xs[clamp(j+Math.sign(edge-x)*reach,0,xs.length-1)];
      const sample=Math.abs(reflected-edge)===reach?reflected:edge;
      const a=4*(y*w+x), b=4*(y*w+sample);
      pixels[a]=rgba[b];pixels[a+1]=rgba[b+1];pixels[a+2]=rgba[b+2];pixels[a+3]=255;
    }
    for(let r=previous+1;r<y;r++)pixels.copyWithin(4*r*w,4*y*w,4*(y+1)*w);
    previous=y;
  }
  if(previous<0)throw Error('Missing fabric texture');
  for(let y=previous+1;y<h;y++)pixels.copyWithin(4*y*w,4*previous*w,4*(previous+1)*w);
  return {w,h,rows,pixels};
}

function garmentShape(look,atlas){
  const {span:s,p,bottom,garment,longSleeves}=look;
  const [x0,y0]=mid(p[0],p[3]);
  const joints=p.map(([x,y])=>[(x-x0)/s,(y-y0)/s,0]);
  const ref=[0,6,7,8].map(i=>mid(joints[i],joints[i+3]));
  const dress=!bottom && garment.category==='one-pieces' && garment.id!=='kurta';
  const shirt=garment.category==='tops';
  // A cross-section is anchored between the two adjacent joint midpoints.
  function level(y){
    const j=y<ref[1][1]?0:y<ref[2][1]?1:2;
    const u=(y-ref[j][1])/Math.max(.15,ref[j+1][1]-ref[j][1]);
    return {j,u,x:blend(ref[j][0],ref[j+1][0],u)};
  }
  const rows=atlas.rows.map((xs,i)=>{
    const y=(i-y0)/s, {x}=level(y);
    const inner=xs.filter(v=>Math.abs((v-x0)/s-x)<.32).length;
    return {xs,y,inner};
  });
  const body=rows.filter(row=>row.inner>s*.18);
  if(body.length<10)throw Error('Incomplete garment mask');
  const top=bottom?body[0].y:Math.min(body[0].y,-.225);
  const end=bottom?ref[1][1]+.17:body.at(-1).y;
  const radiusAt=y=>{
    const {x}=level(y);
    const near=rows[clamp(Math.round(y*s+y0),0,rows.length-1)];
    const sides=[-1,1].map(sign=>{
      const d=near.xs.map(v=>((v-x0)/s-x)*sign).filter(n=>n>0);
      if(sign<0)d.reverse();
      let last=0;
      for(const r of d){
        if(r-last>.06 && last>.28)break;
        last=r;
      }
      return last;
    });
    const measured=(sides[0]+sides[1])*.5;
    if(bottom)return clamp(measured,.46,.66);
    const limit=y<.32 ? .54:y<.8 ? .50:shirt ? .55:dress ? .55+Math.max(0,y-.8)*.165:.47+.105*(y-.72);
    return clamp(measured+.018,.38,limit);
  };
  // A hand in front of the skirt is a hole in the source mask, never a
  // change in the cut. Bridge that region between waist and lower skirt.
  const waist=radiusAt(.77), hem=radiusAt(end-.21);
  const shirtHem=shirt?clamp(median([.11,.15,.20].map(d=>radiusAt(end-d))),.433,.49):null;
  const drapeAt=y=>{
    // The last few mask rows contain the ends of sleeves flanking the
    // curved shirt hem. Infer the hem from complete rows above that gap.
    if(shirt && y>end-.115)return shirtHem;
    if(!dress || y<.77)return radiusAt(y);
    const f=clamp((y-.77)/(end-.98),0,1);
    const free=blend(waist,Math.max(waist+.12,hem),Math.pow(f,.83));
    return free+clamp(radiusAt(y)-free,-.024,.024);
  };
  const panel=[];
  const n=bottom?26:Math.ceil((end-top)*32);
  for(let k=0;k<=n;k++){
    const y=blend(top,end,k/n), a=level(y);
    const neck=bottom?1:clamp((y-top)/Math.max(.18,-top+.06),0,1);
    const measured=median([-.08,-.04,0,.04,.08].map(d=>drapeAt(y+d)));
    const radius=blend(.205,measured,Math.sin(neck*Math.PI/2));
    const depth=blend(.16,radius*(bottom ? .62:blend(.60,.79,clamp((y-1.5)/2.4,0,1))),neck);
    panel.push({...a,y,radius,depth,neck});
  }
  for(let pass=0;pass<5;pass++){
    const smoothed=panel.map(({radius,depth},i)=>{
      const l=panel[i-1],r=panel[i+1];
      if(!l || !r || panel[i].neck<.78)return {radius,depth};
      return {radius:(l.radius+2*radius+r.radius)*.25,depth:(l.depth+2*depth+r.depth)*.25};
    });
    panel.forEach((row,i)=>Object.assign(row,smoothed[i]));
  }
  const parts=[0,1].map(side=>{
    const i=(bottom?6:0)+3*side, sign=side?1:-1;
    const a=joints[i],b=joints[i+1],c=joints[i+2];
    const start=bottom ? .57:-.101;
    const last=bottom?c[1]-.07:longSleeves?c[1]+.016:b[1]*.87;
    // Measure the end of the sleeve beyond the torso, avoiding the skirt.
    const hits=rows.filter(({xs,y})=>y>0 && y<last+.17 && xs.filter(v=>{
      const u=sign*(v-x0)/s;
      return u>(bottom ? .15:.635) && u<(bottom ? .53:1.04);
    }).length>s*.064);
    let cuff=last;
    if(!bottom && hits.length){
      for(let k=1;k<hits.length;k++)if(hits[k].y-hits[k-1].y>.075){hits.length=k;break;}
      cuff=clamp(hits.at(-1).y,longSleeves?last-.26:.26,last+.14);
    }
    const count=bottom?58:32, rings=[];
    for(let k=0;k<=count;k++){
      const y=blend(a[1]+start,cuff,k/count), j=y<b[1]?i:i+1;
      const u=(y-joints[j][1])/Math.max(.08,joints[j+1][1]-joints[j][1]);
      const x=blend(joints[j][0],joints[j+1][0],u);
      const cap=bottom?1:Math.sqrt(clamp((y-a[1]-start)/.21,.012,1));
      const observed=look.limbWidths[side*2+j-i];
      const radius=bottom?clamp((observed||.61)/2,.285,.35):
        cap*clamp((observed||.334)/2,.138,.205);
      const radiusBlend=clamp((y-b[1]+.15)/.3,0,1);
      const near=look.limbWidths[side*2],far=look.limbWidths[side*2+1];
      const smoothRadius=near && far?cap*clamp(blend(near,far,radiusBlend)/2,
        bottom ? .285:.138,bottom ? .35:.205):radius;
      const roll=angleMix(-Math.atan2(b[0]-a[0],b[1]-a[1]),-Math.atan2(c[0]-b[0],c[1]-b[1]),radiusBlend);
      rings.push({x,y,j,u,roll,radius:smoothRadius,depth:smoothRadius*(bottom ? .88:1),part:side*2+j-i});
    }
    return rings;
  });
  return {panel,parts,joints,ref,shirt,dress,bottom,id:garment.id,x0,y0,s,w:atlas.w,h:atlas.h};
}

// Build indexed rings once. During playback update just their center, basis
// and radii. The front uses the photographed cloth. The back reuses fabric
// from the side panels instead of repeating a front placket or neckline.
function garmentMesh(shape){
  const {panel,parts,shirt,dress,bottom,s,x0,y0,w,h}=shape;
  const faces=[], rings=[], vertices=[];
  function tube(rows,steps,torso){
    for(const [i,row] of rows.entries()){
      const start=vertices.length/8, samples=[];
      for(let k=0;k<steps;k++){
        const t=tau*k/steps, x=Math.sin(t), z=Math.cos(t);
        const flare=torso && dress?clamp((row.y-.7)/2.2,0,1):0;
        const fold=Math.sin(15*t+.23*row.y)+.45*Math.sin(23*t-.36*row.y);
        const r=1+fold*(.003+.024*flare);
        const edge=torso && !bottom?(1-row.neck)*(.076*z-.044*x*x):0;
        const sy=row.y+edge;
        let sx=x, v=sy;
        if(z<0 && torso && !bottom && !dress){
          sx=2*Math.abs(x)-1;
          sx=Math.abs(sx)*.52+.27;
          v=Math.max(.08,sy);
          // The right half of the Roadster front contains the chest logo.
          // Reuse its unprinted lower panel for the estimated reverse.
          if(shape.id==='roadster'){
            sx=x*.78;
            v=.49+.46*clamp(sy+.19,0,1.32);
          }
        }
        const u=(x0+s*(row.x+sx*row.radius*(torso || bottom ? .955:.82)))/w;
        const uvY=(y0+s*v)/h;
        samples.push([x*r,z*r,edge,x,z]);
        vertices.push(0,0,0,u,uvY,0,0,0);
        if(i){
          const a=start+k, b=start+(k+1)%steps;
          faces.push(a-steps,b-steps,a,b-steps,b,a);
        }
      }
      rings.push({row,torso,start,samples});
    }
  }
  tube(panel,64,true);
  const waist=rings.at(-1).start, inseam=[];
  for(const [side,part] of parts.entries()){
    const start=vertices.length/8;
    tube(part,32,false);
    if(!bottom)continue;
    // Stitch each half of the waistband to the corresponding thigh, starting
    // at the inner seam. No overlapping tubes or horizontal cut at the hips.
    const belt=k=>waist+((side?0:32)+k)%64;
    const leg=k=>start+((side?24:8)+k)%32;
    for(let k=0;k<32;k++){
      faces.push(belt(k),belt(k+1),leg(k),belt(k+1),leg(k+1),leg(k));
    }
    inseam.push(leg(0));
  }
  if(bottom)faces.push(waist,inseam[0],inseam[1],waist+32,inseam[1],inseam[0]);
  const data=new Float32Array(vertices);
  function position(joints,yaw,hip,ease,factors,widths,live){
    const centers=[0,6,7,8].map(i=>mid(joints[i],joints[i+3]));
    if(live && shirt)centers[1][1]+=.13;
    if(live && dress)centers[0][1]-=.058;
    if(live && dress){
      // A loose skirt bridges a bent knee and falls toward the ankles.
      const line=lerpPoint(centers[1],centers[3],.5);
      centers[2][0]=line[0]+clamp((centers[2][0]-line[0])*.61,-.47,.47);
      centers[2][1]=blend(line[1],centers[2][1],.52);
      centers[3][0]=blend(centers[3][0],centers[2][0],.24);
    }
    const tilt=clamp(joints[3][1]-joints[0][1],-.28,.28);
    for(const {row,torso,start,samples} of rings){
      const {j,u}=row;
      let x,y,z,angle,slope,scale;
      if(torso){
        const a=centers[j],b=centers[j+1];
        x=blend(a[0],b[0],u); y=blend(a[1],b[1],u); z=0;
        if(dress && live && u>0 && u<1){
          const before=centers[j-1]||a, after=centers[j+2]||b;
          const m0=(b[0]-before[0])*.5,m1=(after[0]-a[0])*.5;
          x=blend(a[0],b[0],u*u*(3-2*u))+u*(1-u)*((1-u)*m0-u*m1);
        }
        angle=angleMix(yaw,hip,clamp(j+u,0,1));
        slope=tilt*clamp(1-j-u,0,1);
        const [offset,cover]=correctTurn(row,angle,live?.projection);
        x+=offset;
        scale=ease*Math.max(cover,profileAt(factors,j+u));
      }else{
        const a=joints[j],b=joints[j+1];
        x=blend(a[0],b[0],u);y=blend(a[1],b[1],u);z=blend(a[2],b[2],u);
        // Rotate the sleeve's cross-section with its bone in the image plane.
        angle=bottom?hip:yaw;
        slope=live?-Math.atan2(b[0]-a[0],b[1]-a[1]):row.roll;
        scale=ease*(widths[row.part]||1);
      }
      const sn=Math.sin(angle),cs=Math.cos(angle), roll=Math.sin(slope),flat=Math.cos(slope);
      const r=row.radius*scale,d=row.depth*scale;
      let index=start*8;
      for(const [a,b,edge,nx,nz] of samples){
        const dx=a*r*cs+b*d*sn;
        data[index]=x+dx*flat; data[index+1]=y+edge+dx*roll;
        data[index+2]=z+b*d*cs-a*r*sn;
        const normal=nx*cs+nz*sn;
        data[index+5]=normal*flat;data[index+6]=normal*roll;data[index+7]=nz*cs-nx*sn;
        index+=8;
      }
    }
    return data;
  }
  return {data,indices:new Uint16Array(faces),position};
}

// Small, self-contained WebGL renderer. Never upload a source photo or a
// camera frame as a 3D texture. Share one context between the two views.
function createClothRenderer(){
  const surface=layer(1,1), gl=surface.getContext('webgl2',{antialias:true,alpha:true});
  if(!gl)return null;
  const program=gl.createProgram();
  function shader(type,body){
    const part=gl.createShader(type);
    gl.shaderSource(part,'#version 300 es\nprecision highp float;\n'+body);
    gl.compileShader(part);
    if(!gl.getShaderParameter(part,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(part));
    gl.attachShader(program,part);gl.deleteShader(part);
  }
  shader(gl.VERTEX_SHADER,`
    layout(location=0) in vec3 point;
    layout(location=1) in vec2 tex;
    layout(location=2) in vec3 normal;
    out vec2 uv;
    out vec3 n;
    uniform vec4 view;
    uniform vec4 rotation;
    uniform vec2 lens;
    vec3 rotatePoint(vec3 p){
      vec3 q=vec3(p.x*rotation.x+p.z*rotation.y,p.y,p.z*rotation.x-p.x*rotation.y);
      return vec3(q.x, q.y*rotation.z-q.z*rotation.w, q.z*rotation.z+q.y*rotation.w);
    }
    void main(){
      vec3 p=rotatePoint(point-vec3(0.,lens.x,0.));
      float scale=1.-p.z*lens.y;
      gl_Position=vec4(view.xy*scale+p.xy*view.zw,-p.z*.13,scale);
      n=rotatePoint(normal);uv=tex;
    }`);
  shader(gl.FRAGMENT_SHADER,`
    in vec2 uv;
    in vec3 n;
    uniform sampler2D cloth;
    out vec4 color;
    void main(){
      vec3 N=normalize(n);
      float lambert=max(dot(N,normalize(vec3(-.47,-.42,1.))),0.);
      float rim=pow(max(0.,1.-abs(N.z)),3.);
      if(uv.x<0.){
        vec3 base=uv.x> -1.5 ? vec3(.88,.818,.728):
                  uv.x> -2.5 ? vec3(.19,.218,.262):
                  uv.x> -3.5 ? vec3(.18,.128,.10):vec3(.94,.917,.857);
        float day=dot(N,normalize(vec3(-.67,-.69,.48)));
        float matte=.70+.30*day+.11*max(day,0.)+.105*rim;
        float sheen=.046*pow(max(0.,dot(N,normalize(vec3(-.5,-.4,.84)))),12.);
        color=vec4(base*matte+sheen,1.);
        return;
      }
      float shade=.69+.39*lambert+.10*rim;
      if(N.z<-.03)shade*=.46;
      color=vec4(texture(cloth,uv).rgb*shade,1.);
    }`);
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error('3D program unavailable');
  gl.useProgram(program);gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());
  for(const [i,n,offset] of [[0,3,0],[1,2,12],[2,3,20]]){
    gl.vertexAttribPointer(i,n,gl.FLOAT,false,32,offset);gl.enableVertexAttribArray(i);
  }
  const uniforms=['view','rotation','lens'].map(n=>gl.getUniformLocation(program,n));
  const texture=gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D,texture);
  for(const name of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,name,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  let current=null,mesh,shape,figure;
  function bind(look){
    if(look===current)return;
    const atlas=clothAtlas(look);
    shape=garmentShape(look,atlas); mesh=garmentMesh(shape);figure=null;
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,mesh.indices,gl.STATIC_DRAW);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,atlas.w,atlas.h,0,gl.RGBA,gl.UNSIGNED_BYTE,atlas.pixels);
    gl.generateMipmap(gl.TEXTURE_2D);
    current=look;
  }
  function clear(){
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
    gl.bufferData(gl.ARRAY_BUFFER,0,gl.DYNAMIC_DRAW);
    current=shape=mesh=figure=null;
  }
  function paint(target,look,ease,profile,live,view){
    if(gl.isContextLost())throw Error('3D context lost');
    bind(look);
    const {joints,shirt,panel,bottom}=shape;
    const w=target.canvas.width, h=target.canvas.height;
    if(surface.width!==w || surface.height!==h){surface.width=w;surface.height=h;}
    gl.viewport(0,0,w,h);
    const factors=widthProfile(look.profile,profile,shirt);
    const widths=look.limbWidths.map((base,index)=>{
      const observed=profile?.limbs[(bottom?4:0)+index];
      return base && observed?clamp(observed*1.065/base,1,1.32):1;
    });
    const data=mesh.position(live?.joints||joints,live?.shoulder||0,live?.hip||0,ease,factors,widths,live);
    gl.bufferData(gl.ARRAY_BUFFER,data,gl.DYNAMIC_DRAW);
    // A cropped blouse can end well above its cuffs. Frame the complete
    // garment, including both long sleeves and the longer trouser leg.
    const end=Math.max(panel.at(-1).y,...shape.parts.map(rows=>rows.at(-1).y));
    const top=panel[0].y;
    const full=view?.figure;
    if(full && !figure)figure=displayFigure(shape);
    const scale=live?live.span:full?Math.min(w/2.27,h/(figure.floor-figure.top+.51))*view.zoom:
      Math.min(w/2.42,h/(end-top+.52))*view.zoom;
    gl.uniform4f(uniforms[0],live?2*live.x/w-1:0,live?1-2*live.y/h:0,scale*2/w,-scale*2/h);
    const yaw=view?.yaw||0,pitch=view?.pitch||0;
    gl.uniform4f(uniforms[1],Math.cos(yaw),Math.sin(yaw),Math.cos(pitch),Math.sin(pitch));
    gl.uniform2f(uniforms[2],live?0:full?(figure.top+figure.floor)*.5:(end+top)*.5,live?0:full ? .032:.105);
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES,mesh.indices.length,gl.UNSIGNED_SHORT,0);
    if(full){
      gl.bufferData(gl.ARRAY_BUFFER,figure.data,gl.DYNAMIC_DRAW);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,figure.indices,gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES,figure.indices.length,gl.UNSIGNED_SHORT,0);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,mesh.indices,gl.STATIC_DRAW);
    }
    if(!live)target.clearRect(0,0,w,h);
    if(full){
      target.save();
      target.translate(w*.5,h*.5+(figure.floor-figure.top)*.5*scale);
      target.scale(scale,scale*.13);
      const shadow=target.createRadialGradient(0,0,0,0,0,1.21);
      shadow.addColorStop(0,'#3625154f');shadow.addColorStop(1,'#36251500');
      target.fillStyle=shadow;target.fillRect(-1.3,-1.3,2.6,2.6);
      target.restore();
    }
    target.drawImage(surface,0,0);
  }
  return {paint,clear};
}

function liveGeometry(pose,t,turn) {
  const {span,shoulder,hip}=turn, [x,y]=mid(t[0],t[3]);
  const joints=t.map(([u,v])=>[(u-x)/span,(v-y)/span,0]);
  // Anchor the near and far limbs to the projected ellipse, using depth
  // differences along each arm to handle a reach across the body.
  for(const i of [0,3,6,9]){
    const arm=i<6, angle=arm?shoulder:hip, side=i%6===0?-1:1;
    const a=pose[jointOrder[i]];
    const axis=arm ? .505:.335;
    const center=arm?0:(t[6][0]+t[9][0]-2*x)/span/2;
    const adjust=(center+axis*side*Math.cos(angle)-joints[i][0])*.45;
    for(let n=0;n<=2;n++){
      const b=pose[jointOrder[i+n]];
      const dz=clamp((a.z-b.z)*canvas.width/span,-.95,.95);
      joints[i+n][2]=-side*axis*Math.sin(angle)+dz;
      joints[i+n][0]+=adjust*(1-n*.5);
    }
  }
  return {...turn,joints,x,y};
}
let volume=null;
function renderTurn(look,pose,t,ease,profile,turn){
  if(!volume || !turn.active || !$('followTurns').checked)return false;
  try{
    volume.paint(ctx,look,ease,profile,liveGeometry(pose,t,turn));
    return true;
  }catch(error){
    console.warn('Using front view',error.message);
    $('followTurns').checked=false;
    return false;
  }
}

function setupVolume(){
  try{volume=createClothRenderer();}
  catch(error){ console.warn('Unable to start 3D preview',error.message); }
  if(!volume)return;
  const panel=$('orbit'), surface=$('orbitCanvas'), target=surface.getContext('2d');
  let fit=null, view, start, frameId;
  function paintView(){
    if(!panel.open || !fit)return;
    const ratio=Math.min(devicePixelRatio||1,2);
    const width=Math.max(1,Math.round(surface.clientWidth*ratio));
    const height=Math.max(1,Math.round(surface.clientHeight*ratio));
    if(surface.width!==width || surface.height!==height){surface.width=width;surface.height=height;}
    try{
      volume.paint(target,fit.look,fit.ease,fit.profile,null,view);
    }catch(error){
      panel.close();
      status('3D preview unavailable for this fit. Try a front-facing capture.');
    }
  }
  function refresh(){cancelAnimationFrame(frameId);frameId=requestAnimationFrame(paintView);}
  function reset(angle){
    view={yaw:angle,pitch:0,zoom:1};
    $('orbitZoom').value='100';refresh();
  }
  $('inspect').onclick=()=>{
    if(state.busy || !activeFit()?.look)return;
    const look=activeFit().look;
    const proportions=playing() && performance.now()-profileAtMs<600?profile:null;
    fit={look,ease:playing()?Number($('ease').value)/100:1,profile:proportions};
    $('orbitTitle').textContent=look.garment.name;
    $('orbitSource').textContent=myFits.get(look.garment.id)?.look===look?'Your fitted garment':proportions?'Your tracked proportions':'Sample garment';
    panel.showModal();reset(.32);surface.focus();
    $('fps').textContent='';
  };
  $('orbitClose').onclick=()=>panel.close();
  panel.onclose=()=>{
    cancelAnimationFrame(frameId);fit=start=null;
    target.clearRect(0,0,surface.width,surface.height);
    fpsFrames=0;fpsStart=performance.now();
  };
  for(const [id,angle] of [['viewFront',0],['viewSide',Math.PI*.5],['viewBack',Math.PI]]){
    $(id).onclick=()=>reset(angle);
  }
  $('orbitZoom').oninput=()=>{view.zoom=Number($('orbitZoom').value)/100;refresh();};
  surface.onpointerdown=e=>{
    surface.setPointerCapture(e.pointerId);start={id:e.pointerId,x:e.clientX,y:e.clientY,...view};
  };
  surface.onpointermove=e=>{
    if(start?.id!==e.pointerId)return;
    view.yaw=start.yaw+(e.clientX-start.x)*tau/surface.clientWidth;
    view.pitch=clamp(start.pitch-(e.clientY-start.y)*3/surface.clientHeight,-.95,.95);
    refresh();
  };
  surface.onlostpointercapture=()=>{start=null;};
  surface.onkeydown=e=>{
    if(!e.key.startsWith('Arrow'))return;
    e.preventDefault();
    view.yaw+=.18*((e.key==='ArrowRight')-(e.key==='ArrowLeft'));
    view.pitch=clamp(view.pitch+.12*((e.key==='ArrowUp')-(e.key==='ArrowDown')),-.95,.95);
    refresh();
  };
  window.addEventListener('resize',()=>{if(panel.open)refresh();});
}
