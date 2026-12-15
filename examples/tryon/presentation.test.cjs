// Run these without camera access, authentication or timers in real time.
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const read=name=>readFileSync(__dirname+'/'+name,'utf8');
const api={};
for(const source of ['outline.js','wear.js'])vm.runInNewContext(read(source),api);

test('auto-framing preserves aspect ratio, head, feet and hands across devices',()=>{
  for(const [w,h] of [[540,960],[1280,720],[640,480]]){
    for(const [vw,vh] of [[390,650],[408,596],[1280,530],[360,800],[320,260]]){
      let previous;
      for(const x of [.3,.35,.5,.76,.91]){
        const box={left:Math.max(x-.24,0)*w,right:Math.min(x+.25,1)*w,top:h*.07,bottom:h*.94,lower:true};
        const rect=api.mirrorPlacement(w,h,vw,vh,box,previous);
        assert.ok(rect.scale>=Math.min(vw/w,vh/h)-1e-6);
        assert.ok(rect.left+box.left*rect.scale>=-1e-6);
        assert.ok(rect.left+box.right*rect.scale<=vw+1e-6);
        assert.ok(rect.top+box.top*rect.scale>=-1e-6);
        assert.ok(rect.top+box.bottom*rect.scale<=vh+1e-6);
        previous=rect;
      }
      const reset=api.mirrorPlacement(w,h,vw,vh,null,previous);
      assert.ok(Math.abs(reset.scale-Math.min(vw/w,vh/h))<1e-6);
    }
  }
});

test('a wide input video can use the height of a phone while preserving the wearer',()=>{
  const p=Array.from({length:33},()=>({x:.5,y:.5,visibility:1}));
  p[0].y=.18;p[11].y=p[12].y=.29;p[11].x=.55;p[12].x=.45;
  p[15].x=.66;p[15].y=.07;p[27].y=p[28].y=.85;p[32].y=.89;
  const bounds=api.subjectBounds(p,1280,720);
  assert.ok(bounds.top<.07*720 && bounds.bottom>.89*720 && bounds.right>1280*.66);
  const r=api.mirrorPlacement(1280,720,390,650,bounds);
  assert.ok(r.scale*720>590);
  p[11].visibility=.1;
  assert.equal(api.subjectBounds(p,1280,720),null);
});

test('a shirt transitions from shoulders to reliable hips without a sudden change',()=>{
  const p=Array.from({length:33},()=>({x:.5,y:.99,visibility:.51}));
  const points=[[50,50],[40,100],[30,150],[150,50],[160,100],[170,150],
    [75,190],[75,280],[75,390],[125,190],[125,280],[125,390]];
  const look={span:100,p:points};
  const target=points.map(([x,y],i)=>[x,i>=6?y+45:y]);
  const ys=[];
  for(let k=0;k<=100;k++){
    p[23].y=p[24].y=.995-.002*k;p[23].visibility=p[24].visibility=.5+.005*k;
    ys.push(api.shirtPoints(target,look,null,p,k===0)[6][1]);
  }
  assert.equal(ys[0],190);assert.equal(ys.at(-1),235);
  assert.ok(ys.slice(1).every((y,i)=>y>=ys[i] && y-ys[i]<1.2));
});

const mirror=read('mirror.js');
function timer(scenario){
  const elements={timerBar:{hidden:true},timerText:{},capture:{},cancelTimer:{}};
  let now=0;
  const c={fitTimer:null,latestPose:[],turn:null,tracking:true,cameraSession:1,COUNTDOWN_SECONDS:3,
    canvas:{width:540,height:960},document:{hidden:false},playing:()=>true,lastSeen:0,
    status:()=>{},performance:{now:()=>now},$:key=>elements[key],jointAdvice:()=>c.advice||'',
    sleep:async ms=>{now+=ms;c.lastSeen=now;scenario(c,now,elements);}};
  vm.runInNewContext(mirror.slice(mirror.indexOf('function cancelPendingFit'),mirror.indexOf('async function capture()')),c);
  return {c,elements,now:()=>now};
}
test('the fit timer waits for full body visibility and restarts after a dropout',async()=>{
  const {c,now,elements}=timer((ctx,ms)=>{ctx.advice=ms>1850 && ms<3900?'Move back':'';});
  assert.equal(await c.waitForFit(1),true);
  assert.ok(now()>=6900);
  assert.equal(elements.timerBar.hidden,true);
});
test('the live top timer accepts shoulders alone and restarts if hands enter the frame',async()=>{
  const {c,now}=timer((ctx,ms)=>{ctx.raised=ms>1500 && ms<3200;});
  c.jointAdvice=()=>{throw Error('A top must not require full-body joints');};
  c.topAdvice=()=>c.raised?'Lower your hands':'';
  assert.equal(await c.waitForFit(1,true),true);
  assert.ok(now()>=6200);
});
test('cancel, hidden tab, new video, timeout or stale frames cannot authorize capture',async()=>{
  for(const mode of ['cancel','hidden','replace','timeout','stale']){
    const {c,elements}=timer((ctx,ms,els)=>{
      if(mode==='cancel')els.cancelTimer.onclick();
      if(mode==='hidden')ctx.document.hidden=true;
      if(mode==='replace')ctx.cameraSession++;
      if(mode==='timeout')ctx.tracking=false;
      if(mode==='stale')ctx.lastSeen=0;
    });
    assert.equal(await c.waitForFit(1),false,mode);
    assert.equal(elements.timerBar.hidden,true);
  }
});
