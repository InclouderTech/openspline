const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {readFileSync}=require('node:fs');
const api={};
for(const path of ['outline.js','wear.js','foreground.js']){
  vm.runInNewContext(readFileSync(__dirname+'/'+path,'utf8'),api);
}
function scene(w,h){
  const pixels=new Uint8ClampedArray(w*h*4).fill(182);
  function fill(x,y,width,height,value){
    for(let row=y;row<y+height;row++)pixels.fill(value,(row*w+x)*4,(row*w+x+width)*4);
  }
  return {pixels,fill};
}
test('the immediate phone path follows a moving dark phone without a wrist landmark',()=>{
  for(let frame=0;frame<60;frame++){
    const {pixels,fill}=scene(132,180);
    const x=52+Math.round(30*Math.sin(frame*Math.PI/30));
    fill(x,46,22,44,29);
    fill(x+2,49,4,6,77);
    const box=api.phoneEdges(pixels,132,180,83);
    assert.ok(box && Math.abs(box.x-x)<1.5 && Math.abs(box.y-46)<1.5);
    assert.ok(box.width>=22 && box.height>=44);
  }
});
test('a shirt, cuff and square patches are not interpreted as a phone',()=>{
  for(const [width,height] of [[0,0],[82,107],[35,12],[23,21],[14,91]]){
    const {pixels,fill}=scene(132,180);
    fill(19,23,width,height,32);
    assert.equal(api.phoneEdges(pixels,132,180,83),null);
  }
});
test('weak phone detections need a nearby wrist and expire on stale or abrupt motion',()=>{
  const crop={x:10,y:20,w:200,h:300,width:400,height:600,span:200};
  const b={originX:80,originY:75,width:32,height:60,score:.31};
  const pose=Array.from({length:33},()=>({x:0,y:0,visibility:1}));
  assert.equal(api.findPhone([b],crop,pose,420,640),null);
  pose[15].x=.55;pose[15].y=.48;
  const box={...api.findPhone([b],crop,pose,420,640),pose,time:200};
  assert.equal(box.x,170);assert.equal(box.y,170);
  const step=pose.map(p=>({...p}));
  step[15].x+=.05;
  assert.ok(Math.abs(api.trackedPhone(box,step,420,640,260).x-191)<.01);
  assert.equal(api.trackedPhone(box,step,420,640,800),null);
  step[15].x=.08;
  assert.equal(api.trackedPhone(box,step,420,640,280),null);
});
test('only foreground labels near the current face and hand recover video detail',()=>{
  const w=40,h=40,crop={x:0,y:0,width:w,height:h,span:25};
  const labels=new Uint8Array(w*h).fill(4);
  const out=new Uint8ClampedArray(w*h*4);
  const pixels=scene(w,h).pixels;
  const job={labels,crop,width:w,height:h,pixels};
  const face={cx:20,chin:12};
  const zones=[{a:[25,22],end:[25,26],palm:[25,20]}];
  const patch=(x,y,label)=>labels[x+y*w]=label;
  const alpha=(x,y)=>out[(x+y*w)*4+3];
  patch(20,8,3);patch(23,9,1);patch(25,20,2);patch(25,17,5);patch(2,34,2);
  api.foregroundPixels(out,job,zones,face,false);
  assert.equal(alpha(20,8),255);assert.equal(alpha(23,9),255);
  assert.equal(alpha(25,20),255);assert.equal(alpha(25,17),255);
  assert.equal(alpha(2,34),0);assert.equal(alpha(24,20),0);
  const current={crop,w,h,pixels:pixels.slice()};
  current.pixels[(25+20*w)*4]=12;
  out.fill(0);api.foregroundPixels(out,job,zones,face,false,current);
  assert.equal(alpha(25,20),0);
  assert.equal(alpha(20,8),255);
});
test('collar rise is capped by chin clearance while keeping shoulder seams continuous',()=>{
  assert.ok(Math.abs(api.collarHeight(.1,200,42)-.1)<.001);
  assert.ok(api.collarHeight(88,200,38)<47);
  assert.ok(api.collarHeight(88,200,58)>api.collarHeight(88,200,38));
});
test('upper-body outline samples visible chest and ignores hip estimates and frame edges',()=>{
  const pose=Array.from({length:33},()=>({x:.5,y:1.8,visibility:.1}));
  for(const [i,x,y] of [[12,.25,.34],[11,.75,.34],[14,.13,.94],[13,.87,.94]]){
    pose[i]={x,y,visibility:1};
  }
  const look={span:100,p:[[50,50],[30,120],[20,180],[150,50],[170,120],[180,180],
    [70,195],[70,270],[70,370],[130,195],[130,270],[130,370]]};
  function measure(radius){
    const data=new Float32Array(200*120);
    for(let y=0;y<120;y++)data.fill(1,y*200+100-radius,y*200+100+radius);
    return api.measuredProfile(pose,{width:200,height:120,getAsFloat32Array:()=>data},null,look);
  }
  const a=measure(48);
  assert.ok(a?.upper);assert.equal(a.widths[4],null);
  pose[24].x=-5;pose[23].y=16;
  assert.deepEqual(measure(48),a);
  assert.ok(measure(54).widths[1]>a.widths[1]);
  assert.equal(measure(100),null);
});
test('sleeve coverage follows cloth to skin, ignoring background and short mask noise',()=>{
  const a=[70,30],b=[64,120];
  const long=api.cuffDistance(a,b,100,(x,y)=>y<98?4:2);
  const short=api.cuffDistance(a,b,100,(x,y)=>y<77?4:2);
  assert.ok(long>.65 && long<.72 && short<.5);
  assert.equal(api.cuffDistance(a,b,100,(x,y)=>y<98?4:0),null);
  assert.equal(api.cuffDistance(a,b,100,(x,y)=>y>78 && y<81?2:4),null);
  assert.equal(api.cuffDistance(a,[160,35],100,(x,y)=>x<125?4:2),null);
});
test('out-of-frame elbows stay near the visible arm without changing a reliable or lifted arm',()=>{
  const a=[43,573],b=[-86,896],uncertain={visibility:.46};
  const corrected=api.croppedSleeve(a,b,460,uncertain,540);
  assert.ok(corrected[0]>-25 && corrected[0]<43 && corrected[1]>1010);
  const other=api.croppedSleeve([502,573],[650,904],460,uncertain,540);
  assert.ok(other[0]<570 && other[0]>502 && other[1]===corrected[1]);
  assert.equal(api.croppedSleeve(a,b,460,{visibility:.9},540),b);
  const raised=[-69,392];
  assert.equal(api.croppedSleeve(a,raised,460,uncertain,540),raised);
});
