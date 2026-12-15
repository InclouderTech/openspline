// No camera, model download or GPU needed for geometry regression tests.
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const api={canvas:{width:600,height:900}};
for(const file of ['outline.js','wear.js','volume.js']){
  vm.runInNewContext(readFileSync(__dirname+'/'+file,'utf8'),api);
}
const points=vm.runInNewContext('pointsOn',api);
function poseAt(radians){
  const pose=Array.from({length:33},()=>({x:.5,y:.1,z:0,visibility:1}));
  for(const [i,x,y] of [[12,.15,.25],[14,.2,.36],[16,.21,.48],[24,.10,.53],[26,.1,.7],[28,.1,.92]]){
    for(const sign of [-1,1]){
      Object.assign(pose[sign<0?i:i-1],{x:.5+sign*x*Math.cos(radians),y,z:sign*x*Math.sin(radians)});
    }
  }
  return pose;
}
test('turns maintain a frontal measurement, with the near sleeve in front',()=>{
  const baseline=api.turnEstimate(poseAt(0),null,600,900,null);
  assert.ok(baseline.straight && !baseline.active);
  for(const angle of [Math.PI/2,-Math.PI/2]){
    const p=poseAt(angle);
    const turn=api.turnEstimate(p,null,600,900,baseline);
    assert.ok(turn.active);
    assert.ok(Math.abs(turn.span-baseline.span)<1);
    const {joints}=api.liveGeometry(p,points(p,600,900),turn);
    assert.ok((joints[0][2]-joints[3][2])*angle>0);
  }
  assert.equal(api.turnEstimate(null,null,600,900,baseline),null);
});
test('a turn past the back stays continuous and dropouts are ignored',()=>{
  const a=api.turnEstimate(poseAt(3.09),null,600,900);
  const b=api.turnEstimate(poseAt(-3.11),null,600,900,a);
  assert.ok(Math.abs(a.shoulder-b.shoulder)<.08 && b.active);
  const p=poseAt(1);
  p[11].visibility=p[12].visibility=.1;
  assert.equal(api.turnEstimate(p,null,600,900),null);
});
test('projected outline covers off-center fabric, within bounded limits',()=>{
  const data=new Float32Array(200*300);
  for(let i=0;i<300;i++)data.fill(1,i*200+76,i*200+136);
  const mask={width:200,height:300,getAsFloat32Array:()=>data};
  const run=api.projectedTorso(poseAt(1.4),mask,60);
  const row={j:0,u:.5,radius:.54,depth:.29};
  const [shift,scale]=api.correctTurn(row,Math.PI/2,run);
  assert.ok(shift>.08 && shift<=.111 && scale>1 && scale<=1.23);
  data.fill(0);
  assert.ok(api.projectedTorso(poseAt(1.4),mask,60).every(x=>x===null));
});
function fixture(category){
  const p=points(poseAt(0),200,300);
  const rows=Array.from({length:300},(_,y)=>{
    const edge=y>160&&y<195?25:Math.round(.11*y+20);
    return y>=60&&y<280?Array.from({length:edge*2},(_,i)=>100-edge+i):[];
  });
  const look={p,span:60,bottom:category==='bottoms',longSleeves:false,
    garment:{id:'example',category},limbWidths:[.28,.25,.28,.25]};
  return api.garmentShape(look,{rows,w:200,h:300});
}
test('the dress bridges a missing patch under the hands',()=>{
  const {panel}=fixture('one-pieces');
  const middle=panel.filter(row=>row.y>1.47&&row.y<2.12);
  assert.ok(middle.length>10);
  for(let i=1;i<middle.length;i++)assert.ok(Math.abs(middle[i].radius-middle[i-1].radius)<.025);
});
test('all garment categories have indexed front and back surfaces, with stable UVs',()=>{
  for(const category of ['bottoms','tops','one-pieces']){
    const shape=fixture(category), mesh=api.garmentMesh(shape);
    const first=mesh.position(shape.joints,0,0,1,null,[],null).slice();
    const turned=mesh.position(shape.joints,1.48,1.4,1.1,null,[],{});
    assert.ok(mesh.indices.every(v=>v*8<first.length));
    assert.ok(first.every(Number.isFinite) && turned.every(Number.isFinite));
    assert.ok(first[2]>.1 && first[32*8+2]<-.1);
    assert.ok(Math.abs(first[0]-turned[0])>.1);
    for(let j=0;j<first.length;j+=8){
      assert.equal(first[j+3],turned[j+3]);
      assert.equal(first[j+4],turned[j+4]);
    }
  }
});
