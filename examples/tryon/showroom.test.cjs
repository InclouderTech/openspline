// No hardware or network needed. The test camera stops as soon as a
// single frame is pinned. Changing the garment keeps that same frame.
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const read=file=>fs.readFileSync(__dirname+'/'+file,'utf8');
const run=(s,c)=>vm.runInNewContext(s,c);
test('the display mannequin is closed over finite rings and fits the depth buffer',()=>{
  const c={};
  for(const f of ['outline.js','wear.js','volume.js','mannequin.js'])run(read(f),c);
  const joints=[[-.5,0],[-.65,.76],[-.75,1.51],[.5,0],[.66,.78],[.76,1.49],
    [-.32,1.35],[-.34,2.5],[-.37,3.74],[.32,1.35],[.34,2.5],[.37,3.74]];
  for(const flags of [{bottom:true},{dress:true},{shirt:true},{}]){
    const shape={...flags,joints,ref:[[0,0],[0,1.35],[0,2.5],[0,3.74]]};
    const {data,indices,top,floor}=c.displayFigure(shape);
    assert.ok(data.every(Number.isFinite) && data.length/8<65536);
    assert.ok(indices.every(i=>8*i<data.length));
    assert.ok(top<-.9 && floor>3.74);
    for(let i=0;i<data.length;i+=8){
      assert.ok(data[i+1]>=top-.005 && data[i+1]<=floor+.005);
      assert.ok(data[i+3]<0);
      assert.ok(Math.abs(Math.hypot(...data.slice(i+5,i+8))-1)<.001);
    }
  }
});
function mock(){
  const elements={},classes=new Set(),events=[];
  const $=id=>elements[id]??={style:{},classList:{add(){},toggle(){}},setAttribute(){},lastChild:{},querySelector:()=>({})};
  const video={videoWidth:1280,videoHeight:720,readyState:4,srcObject:{}};
  const shot={getContext:()=>({drawImage(source){assert.equal(source,video);events.push('copy');}})};
  const c={$,stage:{classList:{toggle:(name,val)=>val?classes.add(name):classes.delete(name)}},
    canvas:$('canvas'),volume:{},detector:{},stream:{getTracks:()=>[{stop(){events.push('off');}}]},video,
    fileURL:null,request:1,state:{busy:false,lastVideoTime:3},starting:false,cancelAnimationFrame(){},
    layer:()=>shot,playing:()=>true,clearInterval(){},resizeVideo(){},inputFrame:{width:704,height:396},
    inputContext:{drawImage(source){assert.equal(source,shot);}},performance:{now:()=>23},
    readPose(){events.push('pose');},updateInfo(){},status(){},draw(){events.push('draw');},flash(){},
    navigator:{mediaDevices:{getUserMedia:()=>{throw Error('Unexpected camera access');}}},
    fetch:()=>{throw Error('Unexpected network request');}};
  run(read('showroom.js'),c);
  return {c,$,classes,events,shot};
}
test('model opens without camera access and offers both camera actions',()=>{
  const {c,$,classes}=mock();
  c.setView('model');
  assert.ok(classes.has('opening') && !$('startModes').hidden && !$('displayCase').hidden);
  assert.ok($('freeze').hidden && $('shutter') && $('stillTools').hidden);
  c.setView('shoot');assert.equal($('snapTools').hidden,false);
  c.setView('live');assert.ok(!$('freeze').hidden && $('snapTools').hidden);
});
test('the shutter saves one raw frame, releases camera and holds the photo locally',()=>{
  const {c,$,classes,events,shot}=mock();
  c.setView('shoot');c.pinFrame();c.pinFrame();
  assert.deepEqual(events,['copy','off','pose','draw']);
  assert.equal(c.stream,null);assert.equal(c.video.srcObject,null);
  assert.ok(classes.has('frozen') && !$('stillTools').hidden && $('snapTools').hidden);
  assert.equal(run('sourceFrame()',c),shot);
  c.state.current={garment:{id:'polo'}};
  assert.equal(run('sourceFrame()',c),shot);
});
test('a busy or unready source cannot overwrite a still',()=>{
  const {c,events}=mock();
  c.state.busy=true;c.pinFrame();
  c.state.busy=false;c.video.readyState=1;c.pinFrame();
  assert.deepEqual(events,[]);
});
test('both primary actions request only video and start the requested mode',async()=>{
  const mirror=read('mirror.js');
  for(const photo of [true,false]){
    const {c,$,classes}=mock();
    const calls=[];
    const track={stop(){calls.push('stop');}};
    c.navigator.mediaDevices.getUserMedia=async opts=>{
      assert.equal(opts.audio,false);assert.equal(opts.video.facingMode,'user');
      calls.push('camera');return {getVideoTracks:()=>[track],getTracks:()=>[track]};
    };
    Object.assign(c,{stream:null,playing:()=>!!c.stream,cameraSession:1,document:{hidden:false},
      requestAnimationFrame:()=>19,frame(){},stop(){throw Error('Unexpected failure');}});
    c.video.play=async()=>calls.push('play');
    run(mirror.slice(mirror.indexOf('async function begin('),mirror.indexOf("window.addEventListener('pagehide'")),c);
    await c.begin(null,photo);
    assert.deepEqual(calls,['camera','play']);
    assert.equal(classes.has('shooting'),photo);
    assert.equal($('snapTools').hidden,!photo);
    assert.equal($('freeze').hidden,photo);
    assert.equal(c.request,19);
    c.pinFrame();
    assert.deepEqual(calls,['camera','play','stop']);
    assert.ok(classes.has('frozen'));
  }
});
