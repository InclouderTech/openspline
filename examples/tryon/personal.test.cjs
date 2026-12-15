const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const api={};
for(const file of ['outline.js','wear.js','personal.js'])
  vm.runInNewContext(readFileSync(__dirname+'/'+file,'utf8'),api);

function portrait(){
  const p=Array.from({length:33},()=>({x:.5,y:1.2,z:0,visibility:.1}));
  p[0]={x:.5,y:.18,z:0,visibility:1};
  for(const [i,x,y] of [[12,.35,.31],[14,.29,.58],[16,.26,.80],[24,.38,.78]]){
    p[i]={x,y,z:0,visibility:1};p[i-1]={x:1-x,y,z:0,visibility:1};
  }
  return p;
}

test('a top needs visible shoulders and a front pose, independent of the legs',()=>{
  const p=portrait();
  p[23].visibility=p[24].visibility=0;
  assert.equal(api.topAdvice(p,540,960),'');
  p[12].z=-.52;assert.match(api.topAdvice(p,540,960),/Face the camera/);
  p[12].z=0;p[15].y=.21;assert.match(api.topAdvice(p,540,960),/Lower/);
  p[11].visibility=0;assert.match(api.topAdvice(p,540,960),/shoulders/);
});

test('a wide camera crop retains the sleeves and correctly maps back to the source frame',()=>{
  const p=portrait().map(q=>({...q,x:q.x*.4+.48}));
  const crop=api.topCrop(p,1920,1080);
  assert.ok(crop.x>0 && crop.w<1920);
  const ref=api.topReference(p,1920,1080,crop);
  for(const i of [12,11,14,13,16,15]){
    assert.ok(ref[i].x>0 && ref[i].x<1);
    assert.ok(Math.abs(ref[i].x*crop.w+crop.x-p[i].x*1920)<.01);
  }
  const grid=api.motionGrid(crop.w,crop.h,api.anchors(ref,crop.w,crop.h));
  api.followMotion(grid,api.anchors(p,1920,1080),1920,1080,1);
  for(const [i,v] of grid.points.entries()){
    assert.ok(Math.abs(grid.vertices[4*i]*1920-(crop.x+v.u*crop.w))<.01);
    assert.ok(Math.abs(grid.vertices[4*i+1]-v.v)<.001);
  }
});

test('a step sideways and away from the camera moves the whole shirt with stable UVs',()=>{
  const p=portrait(),src=api.anchors(p,600,900),grid=api.motionGrid(600,900,src);
  const next=src.map(q=>({...q,x:q.x*.87+55,y:q.y*.87+28}));
  assert.ok(api.followMotion(grid,next,600,900,1));
  assert.ok(Math.max(...grid.indices)<grid.points.length);
  for(const [i,v] of grid.points.entries()){
    const [x,y,u,t]=grid.vertices.slice(i*4,i*4+4);
    assert.ok(Math.abs(600*x-(v.u*600*.87+55))<.01);
    assert.ok(Math.abs(900*y-(v.v*900*.87+28))<.01);
    assert.ok(Math.abs(u-v.u)<1e-6 && Math.abs(t-v.v)<1e-6);
  }
  assert.equal(api.followMotion(grid,[src[1],src[0],...src.slice(2)],600,900,1),null);
});

test('elbow motion shifts one sleeve independently and leaves the collar in place',()=>{
  const src=api.anchors(portrait(),600,900),grid=api.motionGrid(600,900,src);
  const next=src.map(p=>({...p}));next[2].x-=45;
  api.followMotion(grid,next,600,900,1);
  let moved=0;
  for(const [i,p] of grid.points.entries()){
    const dx=(grid.vertices[4*i]-p.u)*600;
    if(p.y<=0 || p.side===1)assert.ok(Math.abs(dx)<.01);
    else if(dx< -14)moved++;
  }
  assert.ok(moved>8);
});

test('removed shirt, opaque target, gated edge and distant background remain distinct',()=>{
  const n=20*14,rgba=new Uint8ClampedArray(4*n);
  const k=6*20+10;
  rgba.set([11,80,35,255],4*k);
  rgba.set([205,159,88,255],4*(k-1));
  const out=api.replacementTexture(rgba,{width:20,height:14,fabric:[k,k+1],replaced:[k-1,k]},4);
  const pixel=i=>Array.from(out.slice(4*i,4*i+4));
  assert.deepEqual(pixel(k),[11,80,35,255]);
  assert.deepEqual(pixel(k-1),[205,159,88,255]);
  assert.deepEqual(pixel(k+3),[11,80,35,5]);
  assert.equal(pixel(k+5)[3],0);
  assert.equal(pixel(0)[3],0);
});

test('clothing below the hem cannot extend a complete shirt over trousers',()=>{
  const mask={width:100,height:100,fabric:[4460,4480,6580,6600,9000,9001]};
  const ref={span:80,y:30};
  assert.deepEqual(Array.from(api.extensionLimits(mask,ref)),[.30,.66]);
  mask.fabric.push(9930,9980);
  assert.ok(api.extensionLimits(mask,ref)[1]>1);
});

test('stale segmentations and abrupt scale changes cannot extend the shirt',()=>{
  const p=portrait(),job={time:15,pose:p,crop:{x:0,y:180,width:600,height:540}};
  assert.equal(api.matteBox(job,1200,p,600,900),null);
  assert.ok(api.matteBox(job,600,p,600,900));
  const raised=portrait();
  raised[16].y=.26;
  assert.equal(api.matteBox(job,600,raised,600,900),null);
  const shifted=p.map(q=>({...q,x:q.x+.04}));
  const box=api.matteBox(job,45,shifted,600,900);
  assert.ok(Math.abs(box[0]-.04)<.0001 && Math.abs(box[1]-.2)<.0001);
  shifted[11].x+=.24;
  assert.equal(api.matteBox(job,45,shifted,600,900),null);
  assert.deepEqual(Array.from(api.motionMatte([0,1,2,3,4,5])),
    [0,0,0,255,0,255,0,255,255,255,0,255]);
});
