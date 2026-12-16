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
test('a matching saved catalog item is selected once without a second sample render',async()=>{
  const script=read('mirror.js'),calls=[];
  const c={
    state:{busy:false},starting:false,
    allPieces:[{id:'roadster',collection:'men',product:{code:'9972767'}}],
    selectCollection:(...args)=>calls.push(args),
    post:()=>{throw Error('Unexpected duplicate sample render');}
  };
  run(script.slice(script.indexOf('async function addLinked('),script.indexOf("$('addProduct').onclick")),c);
  await c.addLinked({name:'Roadster black polo'},'roadster');
  assert.deepEqual(calls,[['men','roadster']]);
});
test('each mode starts with product selection before a camera or file request',()=>{
  for(const photo of [true,false]){
    const {c,events}=mock();
    c.state.current={garment:{id:'polo',name:'Forest polo',image:'polo.jpg',category:'tops'}};
    c.addLinked=()=>events.push('prepare');
    let continueToGuide;
    c.productUI={
      choose(add,mirror,config){
        assert.equal(add,c.addLinked);
        assert.equal(mirror,true);
        assert.equal(config.mode,photo?'photo':'video');
        assert.equal(config.current.name,'Forest polo');
        continueToGuide=config.next;
        events.push('choose');
      },
      frameCamera(garment,confirm,config){
        assert.equal(garment.id,'polo');
        assert.equal(config.mode,photo?'photo':'video');
        assert.equal(typeof config.upload,'function');
        events.push('guide');
      }
    };
    c.startFitting(photo);
    assert.deepEqual(events,['choose']);
    continueToGuide();
    assert.deepEqual(events,['choose','guide']);
  }
});
test('compares product views for sharpness, color consistency and clipped highlights',()=>{
  const source=read('product-ui.js'),c={};
  run(source.slice(0,source.indexOf('async function measureGarment')),c);
  const metric=(value,detail=0,other=false)=>{
    const data=new Uint8ClampedArray(64*64*4);
    for(let i=0;i<4096;i++){
      const shade=value+(i%2?detail:0);
      data.set([shade,shade,other?205:shade,255],i*4);
    }
    return c.garmentQuality(data,64);
  };
  const blank=metric(255),soft=metric(90),sharp=metric(90,20),blue=metric(90,20,true);
  assert.equal(c.suggestReference([soft,sharp]),1);
  assert.equal(c.suggestReference([blank,sharp]),1);
  assert.equal(c.suggestReference([blue,sharp,soft]),1);
  assert.equal(c.suggestReference([blue]),0);
});
test('fitting actions use customer-facing labels',()=>{
  const ui=['toolbar.html','mirror.js','showroom.js','product-ui.js','index.html','app.js'].map(read).join('\n');
  assert.doesNotMatch(ui.replace(/^\s*\/\/.*$/gm,''),/\b(?:AWS|GPU)\b/);
  assert.match(ui,/id="itemFile" multiple/);
  assert.match(ui,/Upload product images/);
  assert.match(ui,/Try it on/);
  assert.match(ui,/Fit to me/);
});
test('a linked item uses its own product image on a frozen still and on retry',async()=>{
  const {c,requests,original}=stillFixture(null);
  const linked={image:'garment JPEG',kind:'model',category:'tops',short:false};
  c.state.current.garment={id:'linked',category:'tops',linked};
  await c.capture();await c.renderSelection(true);
  assert.deepEqual(requests.map(r=>r.url),['/api/linked?photo=1','/api/linked?photo=retry']);
  for(const r of requests){
    assert.equal(r.data.person_image,original.original);
    assert.equal(r.data.product,linked);
  }
});
test('choosing camera framing precedes camera access in both modes',()=>{
  for(const photo of [false,true]){
    const {c,events}=mock();
    c.state.current={garment:{category:'tops',name:'Navy shirt'}};
    let confirm;
    c.playing=()=>false;
    c.productUI={frameCamera(g,fn){assert.equal(g.category,'tops');confirm=fn;}};
    c.begin=(file,mode)=>{assert.equal(mode,photo);events.push('start');};
    c.guidedCamera(photo);
    assert.deepEqual(events,[]);
    confirm('full');
    assert.deepEqual(events,['start']);
    assert.equal(run('frameChoice',c),'full');
  }
});
test('framing distinguishes portrait and full-body guidance and releases pose results',()=>{
  const {c,$,events}=mock();
  const pose=Array.from({length:33},()=>({x:.5,y:.3}));
  pose[11]={x:.65,y:.4};pose[12]={x:.35,y:.4};
  c.topAdvice=()=>'';c.jointAdvice=()=>'Show your shoes';
  assert.equal(c.shotAdvice(pose,600,800,true),'Show your shoes');
  assert.equal(c.shotAdvice(pose,600,800,false),'');
  pose[0].y=.01;
  assert.match(c.shotAdvice(pose,600,800,false),/above your head/);
  pose[0].y=.2;pose[11].y=pose[12].y=.88;
  assert.match(c.shotAdvice(pose,600,800,false),/waist/);
  c.canvas.width=600;c.canvas.height=800;$('shotGuide').dataset={};
  c.inputContext.drawImage=()=>{};
  c.detector.detectForVideo=()=>({landmarks:[pose],close(){events.push('released');}});
  c.setView('shoot');c.updateShotGuide(20);c.updateShotGuide(50);
  assert.deepEqual(events,['released']);
  assert.match($('shotGuide').textContent,/waist/);
  c.setView('photo');assert.equal($('shotGuide').hidden,true);
});

function stillFixture(fit){
  const {c,$,events}=mock();
  const rendered=[],requests=[],downloads=[],messages=[];
  const mirror=read('mirror.js');
  c.state.current={garment:{id:'polo'}};
  c.canvas.classList.contains=cls=>cls==='unflipped';
  $('result').classList.contains=()=>true;
  Object.assign(c,{
    cameraSession:1,atob,Blob,URL:{createObjectURL:blob=>blob,revokeObjectURL(){}},
    setTimeout:fn=>fn(),document:{hidden:false,body:{append(el){el.attached=true;}},createElement:()=>({
      click(){assert.ok(this.attached);downloads.push({file:this.download,blob:this.href});},remove(){}
    })},ctx:{drawImage(source){rendered.push(source);}},placeMirror(){},latestPose:null,
    photoUpload:s=>s.original,
    post:async(url,data)=>{
      requests.push({url,data});
      return {ok:true,status:200,json:async()=>({image:'data:image/jpeg;base64,'+btoa('real-fit'),fit})};
    },
    Image:class {width=576;height=864;async decode(){}},
    status:text=>{if(text)messages.push(text);},
    showResult(){throw Error('No extra modal expected');},
    buildLook(){throw Error('Still images must not be reprojected');},
    wear(){throw Error('Photo must not use the live overlay');}
  });
  run(mirror.slice(mirror.indexOf('function draw()'),mirror.indexOf('function sample()')),c);
  run(mirror.slice(mirror.indexOf('async function capture()'),mirror.indexOf("$('review').onclick")),c);
  const original={width:1920,height:1080,original:'raw shot',toDataURL:()=>'data:image/jpeg;base64,'+btoa('original')};
  c.showStill(original,false);
  return {c,$,events,original,rendered,requests,downloads,messages};
}
test('a GPU still stays visible and saves at native resolution with or without pose metadata',async()=>{
  for(const fit of [null,{joints:[],runs:[]}]){
    const {c,$,rendered,requests,original,downloads,messages}=stillFixture(fit);
    assert.equal(requests.length,0);
    assert.equal(rendered.at(-1),original);
    assert.equal($('capture').textContent,'Try it on');
    await c.capture();
    assert.deepEqual(messages,[]);
    assert.equal(requests[0].url,'/api/tryon?photo=1');
    assert.equal(requests[0].data.person_image,'raw shot');
    assert.equal(requests[0].data.garment_id,'polo');
    const result=rendered.at(-1);
    assert.equal(result.src,'data:image/jpeg;base64,'+btoa('real-fit'));
    assert.equal(c.canvas.width,576);
    assert.equal(c.canvas.height,864);
    assert.equal($('capture').textContent,'Save fit');
    assert.equal($('photoProgress').hidden,true);
    c.draw();assert.equal(rendered.at(-1),result);
    await c.capture();
    assert.equal(downloads[0].file,'drape-polo.jpg');
    assert.equal(downloads[0].blob.type,'image/jpeg');
    assert.equal(await downloads[0].blob.text(),'real-fit');
    run('originalPhoto=true;draw()',c);
    assert.equal(rendered.at(-1),original);
    assert.equal($('capture').textContent,'Save original');
    await c.capture();assert.equal(await downloads.at(-1).blob.text(),'original');
    assert.equal(requests.length,1);
  }
});
test('regeneration uses the original photo and a failed retry keeps the previous fit',async()=>{
  const {c,$,requests,rendered,downloads}=stillFixture(null);
  assert.equal($('retake').textContent,'Change photo');
  assert.equal($('refitPhoto').hidden,true);
  await c.capture();
  assert.equal($('refitPhoto').hidden,false);
  await c.renderSelection(true);
  assert.equal(requests[1].url,'/api/tryon?photo=retry');
  assert.equal(requests[1].data.person_image,'raw shot');
  assert.equal(downloads.length,0);
  const fit=rendered.at(-1);
  c.post=async()=>({status:409,ok:false});
  await c.renderSelection(true);
  assert.equal(rendered.at(-1),fit);
  assert.equal($('capture').textContent,'Save fit');
  assert.equal($('refitPhoto').disabled,false);
});

test('photo uploads keep larger source detail within the API request size limit',()=>{
  const {c}=mock();
  const still={width:1080,height:1620,toDataURL:()=> 'original-size'};
  assert.equal(c.photoUpload(still,{}),'original-size');
  let dims;
  c.layer=(w,h)=>{
    dims=[w,h];
    return {getContext:()=>({drawImage(){}}),toDataURL:()=> 'resized'};
  };
  still.width=2160;still.height=1440;
  assert.equal(c.photoUpload(still,{}),'resized');
  assert.deepEqual(dims,[1728,1152]);
  still.width=1300;still.toDataURL=()=> 'x'.repeat(3900001);
  c.frameToDataURL=()=> 'compact';
  assert.equal(c.photoUpload(still,{}),'compact');
});

test('a changed garment cannot reuse a different fit and a retake clears every cached photo',async()=>{
  const {c,rendered,requests,original}=stillFixture(null);
  await c.capture();const polo=rendered.at(-1);
  c.state.current.garment.id='kurta';c.draw();
  assert.equal(rendered.at(-1),original);
  c.state.current.garment.id='polo';c.draw();
  assert.equal(rendered.at(-1),polo);
  assert.equal(requests.length,1);
  const next={width:720,height:960};
  c.showStill(next,false);
  assert.equal(rendered.at(-1),next);
  assert.equal(run('photoFits.size',c),0);
});
test('a failed request leaves the raw photo available to retry',async()=>{
  const {c,$,rendered,original}=stillFixture(null);
  c.post=async()=>({status:503,ok:false});
  await c.capture();
  assert.equal(rendered.at(-1),original);
  assert.equal($('capture').disabled,false);
  assert.equal($('photoProgress').hidden,true);
  assert.equal($('capture').textContent,'Try it on');
});
test('one-step fitting uploads only after the camera is released and only by explicit choice',()=>{
  const {c,events}=mock();
  c.capture=()=>events.push('fit');
  c.detector=null;c.setView('shoot');c.pinFrame(true);
  assert.deepEqual(events,['copy','off','draw','fit']);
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
  assert.deepEqual(events,['copy','off','draw']);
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
