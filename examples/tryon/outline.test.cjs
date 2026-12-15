// Synthetic segmentation and pose tests. No access to devices or saved photos.
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const api={};
for(const file of ['outline.js','wear.js'])vm.runInNewContext(readFileSync(__dirname+'/'+file,'utf8'),api);

function upright() {
  const pose=Array.from({length:33},()=>({x:.5,y:.11,z:0,visibility:1}));
  for(const [i,x,y] of [[12,.35,.22],[14,.28,.38],[16,.24,.55],
      [24,.40,.53],[26,.39,.73],[28,.39,.90],[30,.4,.92],[32,.38,.94]]){
    Object.assign(pose[i],{x,y});Object.assign(pose[i-1],{x:1-x,y});
  }
  return pose;
}

function outline(shoulder,chest,waist,hip) {
  const w=200,h=300;
  const data=new Float32Array(w*h);
  for(let y=0;y<h;y++){
    const f=(y/h-.22)/.31;
    const radius=f<.14?shoulder:f<.45?chest:f<.7?waist:hip;
    data.fill(1,y*w+100-radius,y*w+100+radius);
    // Disconnected foreground on one side should never become part of the torso.
    data.fill(1,y*w+152,y*w+180);
  }
  return {width:w,height:h,getAsFloat32Array:()=>data};
}

test('same joints, different outlines give different waist measurements',()=>{
  const thin=api.measuredProfile(upright(),outline(39,29,23,32));
  const broad=api.measuredProfile(upright(),outline(39,29,33,32));
  assert.ok(broad.widths[2]>thin.widths[2]+.25);
  assert.equal(thin.widths[0],broad.widths[0]);
  const measured=api.widthProfile(thin.widths,broad,true);
  assert.ok(api.profileAt(measured,.58)>1.18);
  assert.ok(api.profileAt(measured,0)<1.1);
  assert.equal(api.profileAt(measured,2),1);
});
test('width correction is damped and never collapses a flared skirt',()=>{
  const narrow=api.measuredProfile(upright(),outline(37,27,23,33));
  const delta=api.measuredProfile(upright(),outline(39,38,36,37),narrow);
  assert.ok(delta.widths[2]-narrow.widths[2]<.04);
  const shape=api.widthProfile([1.3,1,.91,1.42,1.81],narrow,false);
  assert.ok(shape.at(-1)>=1);
});
test('trousers match the lower waist and hips without a shoulder mask',()=>{
  const p=vm.runInNewContext('pointsOn',api)(upright(),200,300);
  const alpha=new Uint8Array(200*300);
  for(let y=131;y<=182;y++)alpha.fill(1,y*200+72,y*200+128);
  const source=api.sourceProfile(p,alpha,null,200,300,true);
  assert.equal(source[0],null);
  assert.ok(source[4]>.90 && source[4]<1);
  const live=api.measuredProfile(upright(),outline(38,32,29,37));
  assert.ok(api.profileAt(api.widthProfile(source,live,false),1)>1.18);
});
test('empty confidence masks fall back to joint-only tracking',()=>{
  assert.equal(api.measuredProfile(upright(),outline(0,0,0,0)),null);
  assert.equal(api.profileAt(null,.7),1);
});
test('pose guidance rejects turned, cropped and crossed-arm reference poses',()=>{
  const p=upright();
  assert.equal(api.jointAdvice(p,.667,true),'');
  p[16].x=.59;
  assert.match(api.jointAdvice(p,.667,true),/arms/);
  p[27].visibility=.01;
  assert.match(api.jointAdvice(p,.667,true),/ankles/);
  p[12].x=.7;
  assert.match(api.jointAdvice(p,.667,true),/camera/);
});
test('portrait crop tracks a person at the side without cutting off hands or feet',()=>{
  for(const x of [-.35,0,.35]){
    const p=upright();
    for(const j of p)j.x=(j.x-.5)/2+.5+x;
    const crop=api.poseCrop(p,1920,1080);
    assert.ok(crop.x>=0 && crop.x+crop.w<=1920);
    assert.ok(crop.y>=0 && crop.y+crop.h<=1080);
    for(const i of [0,15,16,27,28,31,32]){
      assert.ok(p[i].x*1920>=crop.x && p[i].x*1920<=crop.x+crop.w);
      assert.ok(p[i].y*1080>=crop.y && p[i].y*1080<=crop.y+crop.h);
    }
  }
});
test('missing hips allow a shoulder preview for a top and block full-length garments and capture',()=>{
  const p=upright();
  p[23].y=p[24].y=1.3;
  assert.equal(api.previewFraming(p,'tops',.5625).mode,'upper');
  for(const category of ['one-pieces','bottoms']){
    assert.equal(api.previewFraming(p,category,.5625).mode,'waiting');
  }
  assert.ok(api.jointAdvice(p,.5625,true));
  p[11].visibility=.17;
  assert.equal(api.previewFraming(p,'tops',.5625).mode,'waiting');
  assert.equal(api.previewFraming(null,'tops',.5625).mode,'waiting');
  assert.equal(api.previewFraming(upright(),'tops',.5625).mode,'body');
});
test('a cropped polo follows shoulders and chin independently of unreliable hips',()=>{
  const p=upright();
  Object.assign(p[2],{x:.58,y:.26}); Object.assign(p[5],{x:.42,y:.26});
  Object.assign(p[9],{x:.54,y:.31}); Object.assign(p[10],{x:.46,y:.31});
  p[11].y=p[12].y=.37;
  p[11].x=.86;p[12].x=.14;
  const face=api.faceBounds(p,540,960);
  assert.ok(face.chin>p[9].y*960);
  const on=vm.runInNewContext('pointsOn',api);
  const ref={p:on(upright(),200,300),span:60};
  p[23].y=p[24].y=1.1;
  const a=api.upperBodyPoints(on(p,540,960),ref,face);
  p[23].y=4.7;p[24].x=-2;
  const b=api.upperBodyPoints(on(p,540,960),ref,face);
  assert.deepEqual(a,b);
  assert.ok(a[0][1]>=face.chin+.17*540*.72);
  assert.equal(a[0][0],p[12].x*540);
  p[2].visibility=.05;
  assert.equal(api.faceBounds(p,540,960),null);
});
test('source calibration uses small corrections and rejects implausible ones',()=>{
  const p=vm.runInNewContext('pointsOn',api)(upright(),200,300);
  const normalized=p.map(([x,y])=>[(x+2)/200,y/300]);
  normalized[2]=[.92,.01];
  const corrected=api.alignJoints(p,normalized,200,300);
  assert.ok(corrected[0][0]>p[0][0] && corrected[0][0]<p[0][0]+2);
  assert.equal(corrected[2],p[2]);
});
test('close-up shoulder measurements survive cropped sides but reject an occluded shoulder',()=>{
  const points=[[100,165],null,null,[300,165]];
  const inside=(x,y)=>y>=120+Math.abs(x-200)*.12;
  const rise=api.shoulderRise(points,inside,400,220);
  assert.ok(rise>.16 && rise<.20);
  assert.equal(api.shoulderRise(points,(x,y)=>x<200 || inside(x,y),400,220),null);
  assert.equal(api.shoulderRise(points,()=>true,400,220),null);
});
test('in a chest crop one transform aligns both sleeve caps with the detected shoulder line',()=>{
  const points=[[100,165],null,null,[300,165]];
  const look={p:[[50,70],null,null,[150,70]],span:100,seam:.2,chest:{}};
  const pose=upright();pose[13].visibility=pose[14].visibility=0;
  const m=api.closeTopTransform(look,points,pose,{seam:.23},null,1,218);
  const [a,b,c,d,x,y]=m;
  assert.ok(Math.abs(100*a+50*c+x-200)<.01);
  assert.ok(Math.abs(100*b+50*d+y-(165-200*.23))<3);
  assert.equal(api.closeTopTransform(look,points,pose,null,null,1,500),null);
  pose[13].visibility=1;
  assert.equal(api.closeTopTransform(look,points,pose,null,null,1,218),null);
});
