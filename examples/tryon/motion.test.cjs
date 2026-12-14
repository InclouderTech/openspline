// Run in Node without access to a webcam, browser session or AWS credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const js=readFileSync(__dirname+'/mirror.js','utf8');
const start=js.indexOf('function gesture(');
const end=js.indexOf('function drape(');
const tools=js.slice(start,end);

function setup() {
  const steps=[];
  const controls={sign:{open:false}, gesture:{checked:true}, progress:{firstElementChild:{style:{}}}, how:{}};
  const pose=Array.from({length:33},()=>({x:.5,y:.6,visibility:1}));
  pose[11].y=pose[12].y=.35;
  const context={state:{busy:false}, $:id=>controls[id], next:step=>steps.push(step),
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
