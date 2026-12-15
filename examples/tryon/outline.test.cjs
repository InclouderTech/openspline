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
test('source calibration uses small corrections and rejects implausible ones',()=>{
  const p=vm.runInNewContext('pointsOn',api)(upright(),200,300);
  const normalized=p.map(([x,y])=>[(x+2)/200,y/300]);
  normalized[2]=[.92,.01];
  const corrected=api.alignJoints(p,normalized,200,300);
  assert.ok(corrected[0][0]>p[0][0] && corrected[0][0]<p[0][0]+2);
  assert.equal(corrected[2],p[2]);
});
