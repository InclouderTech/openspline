// Run in Node without access to a webcam, browser session or AWS credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const js=readFileSync(__dirname+'/mirror.js','utf8');
const start=js.indexOf('function gesture(');
const end=js.indexOf('function draw(');
const tools=js.slice(start,end);

function setup() {
  const steps=[];
  const controls={sign:{open:false}, gesture:{checked:true}, progress:{firstElementChild:{style:{}}}, how:{}};
  const pose=Array.from({length:33},()=>({x:.5,y:.6,visibility:1}));
  pose[11].y=pose[12].y=.35;
  const context={state:{busy:false}, volume:null, $:id=>controls[id], next:step=>steps.push(step),
                 direction:0, heldSince:0, latched:false, lastPose:pose, skeleton:null, lastSeen:0};
  vm.runInNewContext(tools,context);
  return {steps,pose,context,controls};
}

test('one switch per sustained hand raise, including after a pose dropout',()=>{
  const {steps,pose,context:c}=setup();
  pose[16].y=.1;
  c.gesture(0); c.gesture(799);
  assert.deepEqual(steps,[]);
  c.gesture(801); c.gesture(2100);
  c.lastPose=null; c.gesture(2150); c.lastPose=pose; c.gesture(2300); c.gesture(3300);
  assert.deepEqual(steps,[1]);
  pose[16].y=.6; c.gesture(3600);
  pose[15].y=.2; c.gesture(3700); c.gesture(4600);
  assert.deepEqual(steps,[1,-1]);
});
test('ignore brief or ambiguous gestures, opt out and capture countdown',()=>{
  const {steps,pose,context:c,controls}=setup();
  pose[16].y=.1; c.gesture(0); pose[16].y=.6; c.gesture(400);
  pose[16].y=pose[15].y=.15; c.gesture(500); c.gesture(1800);
  pose[15].y=.6; controls.gesture.checked=false; c.gesture(1900); c.gesture(2900);
  controls.gesture.checked=true; c.state.busy=true; c.gesture(3200); c.gesture(4200);
  assert.deepEqual(steps,[]);
});
test('hide garment on lost subject and reacquire independently',()=>{
  const {pose,context:c}=setup();
  c.track(pose,100);
  assert.ok(c.track(null,180));
  assert.equal(c.track(null,240),null);
  pose[11].x=.88;
  assert.equal(c.track(pose,300)[11].x,.88);
});
test('follow a lateral step while damping small landmark movements',()=>{
  const {pose,context:c}=setup();
  c.track(pose,50);
  const move=x=>pose.map(p=>({...p,x}));
  const slow=c.track(move(.51),80)[11].x;
  assert.ok(slow>.5 && slow<.509);
  assert.ok(c.track(move(.7),115)[11].x>.68);
});

const renderer=readFileSync(__dirname+'/outline.js','utf8')+'\n'+readFileSync(__dirname+'/wear.js','utf8');
test('rotating an arm preserves both joints and the requested sleeve width',()=>{
  let transform;
  const c={ctx:{setTransform:(...m)=>{transform=m;}, drawImage:()=>{}}};
  vm.runInNewContext(renderer,c);
  c.drawSegment({},[15,5],[15,25],[200,90],[235,90],1.3);
  const [a,b,q,r,x,y]=transform;
  const map=(u,v)=>[a*u+q*v+x,b*u+r*v+y];
  assert.deepEqual(map(15,5),[200,90]);
  assert.deepEqual(map(15,25),[235,90]);
  assert.ok(Math.abs(Math.hypot(a,b)-1.3)<1e-6);
});

test('personal fit masks exclude pixels outside the predicted garment',()=>{
  const planes=[];
  const g={drawImage(){}, getImageData:()=>({data:new Uint8ClampedArray(400).fill(255)}),
           createImageData:()=>({data:new Uint8ClampedArray(400)}),
           putImageData:({data})=>planes.push(data)};
  const c={document:{createElement:()=>({getContext:()=>g})}};
  vm.runInNewContext(renderer,c);
  const joints=[[2,2],[1,4],[1,6],[7,2],[8,4],[8,6],[3,5],[3,7],[3,9],[6,5],[6,7],[6,9]];
  const runs=[33,37,43,47,53,57];
  c.buildLook({}, {width:10,height:10,runs,joints}, {id:'dress',category:'one-pieces'});
  for(let i=0;i<100;i++){
    const wanted=i%10>=3 && i%10<=6 && i>=30 && i<60;
    assert.equal(planes.some(data=>data[4*i+3]>0),wanted);
  }
  assert.equal(c.buildLook({},null,{}),null);
});
