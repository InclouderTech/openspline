// Added to the pinned kiosk frontend by kiosk.py. Camera frames remain local
// until the user signs in and requests a single full-resolution snapshot.
const status = text => $('status').textContent = text;
const post = (path, data) => fetch(path, {
  method:'POST', headers:{'Content-Type':'application/json','X-Fitting':'1'},
  body: JSON.stringify(data)
});
let detector, stream, lastPose, request, starting = false, tracking = false;
let fileURL, skeleton, lastSeen=0, direction=0, heldSince=0, latched=false;
let profile=null, profileAtMs=-Infinity, lastRead=-Infinity, latestPose=null, liveAdvice='';
let turn=null, maskSupported=true;
let placement=null, surroundAt=0, fitTimer=null;
const picture=$('picture'),stage=$('stage'),surround=$('surround').getContext('2d');
const launch=new URLSearchParams(location.search);
const demoPiece=launch.get('demo');
$('timerBar').before(canvas);
$('controls').prepend($('sceneLabel'));
function placeMirror(now=performance.now()){
  const vw=picture.clientWidth;
  const tools=photoStill?$('stillTools'):framingPhoto?$('snapTools'):null;
  const vh=picture.clientHeight-(tools?tools.offsetHeight+23:0);
  const w=canvas.width,h=canvas.height;
  if(!vw || !vh || !w || !h)return;
  const live=canvas.classList.contains('mirror');
  const flip=live && !canvas.classList.contains('unflipped');
  const bounds=live && !photoStill?subjectBounds(lastPose,w,h):null;
  const rect=mirrorPlacement(w,h,vw,vh,bounds,placement);
  placement=rect;
  const x=flip?vw-rect.left:rect.left;
  const s=rect.scale;
  canvas.style.transform='translate3d('+x.toFixed(2)+'px,'+rect.top.toFixed(2)+'px,0) scale('+(flip?-s:s)+','+s+')';
  if(!live || now-surroundAt>180){
    // Continue the scene's colors into unused space without displaying
    // duplicate faces. Sample narrow strips at the edges at low resolution.
    const src=canvas;
    const sw=src.width, sh=src.height;
    if(sw>1 && sh>1){
      for(let i=0;i<2;i++){
        const right=flip?!i:i;
        surround.drawImage(src,right?sw*.967:0,0,sw*.033,sh,i*16,0,16,32);
      }
      surroundAt=now;
    }
  }
}
new ResizeObserver(()=>{placement=null;placeMirror();}).observe(picture);
function present(active){
  stage.classList.toggle('presenting',active);
  $('present').textContent=active?'Controls':'Hide controls';
  $('present').setAttribute('aria-pressed',String(active));
  if(active)expandControls(false);
  else stage.classList.remove('focusView');
  placement=null;
}
function focusView(active){
  stage.classList.toggle('focusView',active);
  $('present').textContent=active?'Show controls':'Controls';
}
$('present').onclick=()=>{
  if(stage.classList.contains('focusView'))focusView(false);
  else present(!stage.classList.contains('presenting'));
};
function fullscreenState(active){
  if(stage.classList.contains('presenting'))focusView(active);
  const name=active?'Exit full screen':'Full screen';
  $('expandView').title=name;
  $('expandView').setAttribute('aria-label',name);
  $('expandView').setAttribute('aria-pressed',String(active));
  $('expandIcon').setAttribute('d',active?'M9 3v6H3m12-6v6h6M3 15h6v6m6 0v-6h6':'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6');
}
document.addEventListener('fullscreenchange',()=>fullscreenState(!!document.fullscreenElement));
$('expandView').onclick=async()=>{
  if(document.fullscreenElement){await document.exitFullscreen();return;}
  if(stage.classList.contains('inPage')){
    stage.classList.remove('inPage');fullscreenState(false);return;
  }
  present(true);
  try{await document.documentElement.requestFullscreen();}
  catch{
    stage.classList.add('inPage');fullscreenState(true);
    status('Using the available browser window.');
    setTimeout(()=>{if($('status').textContent==='Using the available browser window.')status('');},2400);
  }
};
let touchStart;
picture.addEventListener('pointerdown',e=>{
  if(playing() && e.isPrimary && !e.target.closest('button,label'))touchStart=[e.clientX,e.clientY,e.pointerId];
});
picture.addEventListener('pointerup',e=>{
  if(!touchStart || e.pointerId!==touchStart[2])return;
  const dx=e.clientX-touchStart[0],dy=e.clientY-touchStart[1];
  touchStart=null;
  if(state.current && !state.busy && Math.abs(dx)>Math.max(45,Math.abs(dy)*1.4))next(dx<0?1:-1);
});
picture.addEventListener('pointercancel',()=>{touchStart=null;});
const inputFrame=layer(1,1), inputContext=inputFrame.getContext('2d',{alpha:false});
const detectorInputLimit=704;
const playing = () => Boolean(stream || fileURL || photoStill);
$('controls').appendChild($('switchTip'));

let allPieces=[], collection=new URLSearchParams(location.search).get('collection')==='men'?'men':'women';
const studioFits=new Map(), myFits=new Map(), easeByPiece=new Map();
const activeFit=()=>{
  const id=state.current?.garment.id;
  return !photoStill && myFits.get(id)?.look?myFits.get(id):studioFits.get(id);
};
let cameraSession=0;
$('controls').prepend($('collections'));
$('capture').before($('tracker'));
$('capture').before($('adjust'));
$('capture').before($('hint'));
$('capture').before($('fitOptions'));
$('capture').before($('depthTools'));
$('capture').after($('personal'));
function expandControls(open){
  $('adjust').setAttribute('aria-expanded',String(open));
  $('adjust').textContent=open?'Done':'Adjust fit';
  $('controls').classList.toggle('expanded',open);
}
$('adjust').onclick=()=>expandControls(!$('controls').classList.contains('expanded'));
$('ease').oninput=()=>{
  $('widthText').textContent=$('ease').value+'%';
  easeByPiece.set(state.current.garment.id,Number($('ease').value));
  if(photoStill)draw();
};
$('showJoints').onchange=$('followTurns').onchange=()=>{if(photoStill)draw();};
function updateInfo(){
  if(!state.current)return;
  const mine=myFits.has(state.current.garment.id);
  const product=state.current.garment.product;
  document.querySelector('.home').href='/?mode=photo&collection='+collection+'&demo='+encodeURIComponent(state.current.garment.id);
  $('studioLink').href=document.querySelector('.home').href;
  $('productLink').hidden=!product;
  if(product){
    $('productLink').href=product.url;
    $('productLink').title=product.brand+' · Myntra '+product.code;
  }else $('productLink').removeAttribute('href');
  $('lookLabel').textContent=state.current.garment.name;
  if(stage.classList.contains('focusView')){
    for(const animation of $('lookLabel').getAnimations?.()||[])animation.currentTime=0;
  }
  $('sceneLabel').textContent=photoStill?'Your photo':playing()?(mine?'Your fit':'Live preview'):modelVisible()?'On display':'On the model';
  $('personal').hidden=!!photoStill || !mine || !playing();
  $('tracker').hidden=$('fitOptions').hidden=!!photoStill || !playing();
  $('depthTools').hidden=!volume || !activeFit()?.look;
  $('turnOption').hidden=!!photoStill || !playing();
  if(photoStill)return;
  $('note').textContent=framingPhoto?'Photo only keeps the picture on this device':playing()?'Only one photo is sent for fitting. Video stays on your device.':
    modelVisible()?'3D preview · Estimated sides and back':'Sample model · AI photo';
  if(!state.busy)$('capture').textContent=!playing()?'See on model':mine?'Refit':'Fit to me';
  $('ease').value=easeByPiece.get(state.current.garment.id) ?? (mine?100:104);
  $('widthText').textContent=$('ease').value+'%';
}
async function addLinked(product,catalogId=null){
  if(state.busy || starting)throw Error('Finish the current fitting first.');
  const existing=catalogId && allPieces.find(g=>g.id===catalogId && g.product);
  if(existing){
    selectCollection(existing.collection,existing.id);
    return;
  }
  const id='linked';
  const r=await post('/api/linked',{product,sample:collection==='men'?'man':'person'});
  if(r.status===401){signOut();return;}
  if(r.status===409)throw Error('Another look is rendering. Try again shortly.');
  if(!r.ok)throw Error('Could not fit this garment. Choose a clear front view and check the photo style.');
  const data=await r.json();
  const image=new Image();
  image.src=data.image;
  await image.decode();
  const base=allPieces.find(g=>g.category===product.category && !g.linked);
  const garment={...base,id,collection,name:product.name,category:product.category,
    image:product.image,fit:data.fit,linked:product,product:null};
  const look=buildLook(image,data.fit,garment);
  if(!look)throw Error('The garment outline was unclear. Choose a front view with the whole item visible.');
  const btn=document.createElement('button'),thumb=new Image();
  btn.className='item';btn.type='button';btn.dataset.id=id;
  btn.title=product.name;btn.setAttribute('aria-label',product.name);
  thumb.src=product.image;thumb.alt='';btn.append(thumb);
  btn.onclick=()=>choose(id);
  $('carousel').querySelector('[data-id="linked"]')?.remove();
  $('carousel').append(btn);
  allPieces=[...allPieces.filter(g=>g.id!==id),garment];
  state.images.set(id,thumb);
  studioFits.set(id,{image,look});
  myFits.delete(id);photoFits.delete(id);easeByPiece.delete(id);
  fittedRenderer?.clear();
  selectCollection(collection,id);
}
$('addProduct').onclick=()=>{
  if(!state.busy && !starting && !photoTimer)productUI.choose(addLinked,true);
};
for(const link of [document.querySelector('.home'),$('studioLink')]){
  link.onclick=()=>productUI.pass(state.current?.garment.linked);
}

function selectCollection(value,initial=null){
  if(state.busy || !allPieces.length)return;
  collection=value;
  $('women').setAttribute('aria-pressed',String(value==='women'));
  $('men').setAttribute('aria-pressed',String(value==='men'));
  state.garments=allPieces.filter(g=>g.collection===value);
  const ids=new Set(state.garments.map(g=>g.id));
  for(const btn of document.querySelectorAll('.item'))btn.hidden=!ids.has(btn.dataset.id);
  $('carousel').classList.toggle('short',value==='men');
  $('carousel').style.gridTemplateColumns='repeat('+ids.size+',minmax(0,1fr))';
  choose(ids.has(initial)?initial:state.garments[0].id);
}
$('women').onclick=()=>selectCollection('women');
$('men').onclick=()=>selectCollection('men');

function choose(id) {
  if(state.busy) return;
  volume?.clear();
  selectGarment(id);
  originalPhoto=false;
  state.smoothed = null;
  document.querySelectorAll('.item').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.id===id)));
  updateInfo();
  if(!playing())sample();
  else if(photoStill){status('');draw();}
  else if(lastPose) draw();
}
function next(step) {
  const n=state.garments.length;
  const i=state.garments.indexOf(state.current.garment);
  choose(state.garments[(i+step+n)%n].id);
}

function gesture(now) {
  const guidance=volume && $('followTurns').checked?
    'Face forward first, then turn slowly or step sideways.':'Move side to side while facing forward.';
  if(!lastPose || state.busy || !$('gesture').checked) {
    direction=0; $('progress').firstElementChild.style.width='0%';
    $('how').textContent=lastPose?guidance:'Step back into view.';
    return;
  }
  const raised = (hand,shoulder) => {
    const wrist=lastPose[hand], joint=lastPose[shoulder];
    return wrist.visibility>.65 && joint.visibility>.6 && wrist.y<joint.y-.045;
  };
  const right=raised(16,12), left=raised(15,11);
  const step=Number(right)-Number(left);
  if(!right && !left && lastPose[15].y>lastPose[11].y && lastPose[16].y>lastPose[12].y) latched=false;
  if(step!==direction) { heldSince=now; direction=step; }
  const fraction=step && !latched ? Math.min(1,(now-heldSince)/800) : 0;
  $('progress').firstElementChild.style.width=(fraction*100)+'%';
  if(fraction>=1) { latched=true; next(step); }
  $('how').textContent=latched?'Lower your hand to switch again.':step?(step===1?'Next look…':'Previous look…'):guidance;
}

// Filter individual joints adaptively. Keep slow movements steady, but follow
// a quick step without dragging the dress across old frames.
function track(pose,now) {
  if(!pose) {
    if(now-lastSeen>125) skeleton=null;
    return skeleton;
  }
  const prev=skeleton;
  skeleton=pose.map((p,i)=>{
    if(!prev || now-lastSeen>180) return p;
    const old=prev[i], distance=Math.hypot(old.x-p.x,old.y-p.y);
    const alpha=Math.min(.95,.38+distance*14);
    return {...p,x:old.x+(p.x-old.x)*alpha,y:old.y+(p.y-old.y)*alpha,
            z:Number.isFinite(p.z)?blend(old.z??p.z,p.z,alpha):p.z};
  });
  lastSeen=now;
  return skeleton;
}

// Draw a fitted garment using the same pose data that drives gesture controls.
function draw() {
  if(photoStill){drawPhoto();return;}
  ctx.drawImage(sourceFrame(),0,0,canvas.width,canvas.height);
  updateAnchors(lastPose);
  const aspect=canvas.width/canvas.height;
  const framing=previewFraming(latestPose,state.current?.garment.category,aspect);
  const upper=framing.mode==='upper';
  const body=framing.mode==='body';
  const top=state.current?.garment.category==='tops';
  const personal=myFits.get(state.current?.garment.id)?.live;
  liveAdvice=top && frameChoice!=='full'?topAdvice(latestPose,canvas.width,canvas.height):framing.hint || jointAdvice(latestPose,aspect);
  const currentProfile=performance.now()-profileAtMs<600?profile:null;
  const rotated=body && volume && turn?.active && $('followTurns').checked;
  let following=false;
  if(!framingPhoto && state.current && lastPose && (upper || (body && (top || state.smoothed || rotated)))) {
    requestForeground(latestPose);
    const ease=Number($('ease').value)/100;
    if(personal && !rotated)following=drawPersonal(personal,lastPose,ease);
    if(!following)wear(activeFit()?.look,lastPose,ease,currentProfile,body?turn:null,upper);
  }
  if(lastPose && $('showJoints').checked)skeletonGuide(lastPose);
  placeMirror();
  if(playing()) {
    tracking = (top?(upper||body):body && !!state.smoothed) && !liveAdvice && (!turn || turn.straight);
    if(rotated || (!liveAdvice && turn && !turn.straight))liveAdvice='Face forward for a new fit';
    if(!tracking && !liveAdvice)liveAdvice='Keep the whole garment in frame';
    const trackingText=following?'Your fit · '+personal.tracking:!latestPose?'Finding body…':upper?(currentProfile?'Upper body · Outline':'Upper body'):!body?'Step back':rotated?'3D turn':currentProfile?'Outline tracked':'Pose only';
    if($('trackingMode').textContent!==trackingText){
      $('trackingMode').textContent=trackingText;
      $('trackingMode').dataset.ready=String(!!(following||currentProfile||rotated));
    }
    const fitting=state.busy && !fitTimer && $('result').classList.contains('hidden');
    const cue=fitting?'Creating your look…':framing.mode==='waiting'?framing.hint:rotated?'3D turn · estimated':
      following?['Live try-on',$('fps').textContent].filter(Boolean).join(' · '):
      top?(liveAdvice||'Ready for a live fit'):tracking?'Ready to fit':'Step back for full-body fitting';
    $('hint').textContent=following && !fitTimer?'':liveAdvice;
    if($('liveHint').textContent!==cue)$('liveHint').textContent=cue;
    $('hint').classList.toggle('hidden',!$('hint').textContent);
    if(!state.busy){
      const title=top?(personal?'Refit':'Fit to me'):tracking?(myFits.has(state.current.garment.id)?'Refit':'Fit to me'):'Fit with timer';
      if($('capture').textContent!==title)$('capture').textContent=title;
    }
    $('capture').disabled = state.busy;
  }
}

function sample() {
  skeleton=null; latched=false; direction=0;
  expandControls(false);
  $('how').textContent='Keep both shoulders visible for tops or show your full body for an outfit.';
  $('progress').firstElementChild.style.width='0%';
  canvas.classList.remove('mirror','unflipped');
  if(stage.classList.contains('focusView'))focusView(false);
  present(true);
  showModel();
  canvas.width = 600; canvas.height = 900;
  const still=studioFits.get(state.current?.garment.id)?.image;
  if(still)ctx.drawImage(still,0,0,600,900);
  placement=null;placeMirror();
  lastPose=null; state.smoothed=null;
  $('hint').classList.add('hidden');
  $('capture').disabled = !state.current;
  updateInfo();
  $('fps').textContent = '';
  $('liveHint').textContent='';
}

function resetTracking(){
  clearForeground();
  turn=null; profile=null; skeleton=null; latestPose=null; lastPose=null;
  lastRead=profileAtMs=-Infinity; lastSeen=0; state.smoothed=null;
}

function readPose(now) {
  const result=detector.detectForVideo(inputFrame,performance.now());
  try {
    latestPose=result.landmarks?.[0] || null;
    lastPose=track(latestPose,now);
    const oldTurn=turn;
    const mode=previewFraming(latestPose,state.current?.garment.category,canvas.width/canvas.height).mode;
    const fullTorso=mode==='body', upperLook=mode==='upper'?activeFit()?.look:null;
    turn=fullTorso?turnEstimate(lastPose,result.worldLandmarks?.[0],canvas.width,canvas.height,oldTurn):null;
    if(turn?.active)turn.projection=oldTurn?.projection;
    if((!fullTorso && !upperLook) || (profile && profile.upper!==!!upperLook)){
      profile=null;profileAtMs=-Infinity;
    }
    if(profile && turn && !turn.straight && now-profileAtMs<600)profileAtMs=now;
    // Avoid a full-resolution GPU readback on every display frame. Pose
    // coordinates update at video rate, outline proportions at up to 10 Hz.
    if(maskSupported && (fullTorso||upperLook) && result.segmentationMasks?.length && now-lastRead>=100) {
      lastRead=now;
      try {
        const mask=result.segmentationMasks[0];
        if(!turn || turn.straight){
          const outline=measuredProfile(latestPose,mask,now-profileAtMs<600?profile:null,upperLook);
          if(outline){profile=outline; profileAtMs=now;}
        } else if(turn.active){
          turn.projection=projectedTorso(latestPose,mask,turn.span*mask.width/canvas.width,turn.projection);
        }
      } catch(error) {
        maskSupported=false;
        console.warn('Using pose without outline',error.name);
      }
    }
  } finally { result.close?.(); }
}

function resizeVideo(){
  canvas.width=photoStill?.width||video.videoWidth;canvas.height=photoStill?.height||video.videoHeight;
  placement=null;surroundAt=-Infinity;
  stage.classList.toggle('tallSource',!framingPhoto && canvas.height>canvas.width);
  resetTracking();
  const scale=Math.min(1,detectorInputLimit/Math.max(1,canvas.width,canvas.height));
  inputFrame.width=Math.max(1,Math.round(canvas.width*scale));
  inputFrame.height=Math.max(1,Math.round(canvas.height*scale));
}

function frame(now) {
  if(!playing() || photoStill) return;
  try {
    if(!$('orbit').open && video.currentTime!==state.lastVideoTime && video.readyState>=2) {
      state.lastVideoTime = video.currentTime;
      if(canvas.width!==video.videoWidth || canvas.height!==video.videoHeight) {
        resizeVideo();
      }
      if(framingPhoto){
        ctx.drawImage(video,0,0,canvas.width,canvas.height);
        updateShotGuide(now);
        placeMirror();
      }else{
        inputContext.drawImage(video,0,0,inputFrame.width,inputFrame.height);
        readPose(now);
        draw();
        if(!productUI.open())gesture(now);
        else {direction=0;heldSince=now;}
        tickFps(now);
      }
    }
    request = requestAnimationFrame(frame);
  } catch(err) {
    console.warn('Pose tracker stopped',err.name);
    stop();
    status('Tracking stopped. Try the photo studio or restart the camera.');
  }
}

function stop(restore=true) {
  cameraSession++;
  cancelShutter();
  photoFits.clear();
  $('photoProgress').hidden=true;
  if(photoStill){photoStill.width=photoStill.height=1;photoStill=null;}
  inputFrame.width=inputFrame.height=1;
  cancelPendingFit();
  stage.classList.add('tallSource');
  resetTracking();
  myFits.clear();
  fittedRenderer?.clear();
  volume?.clear();
  if($('orbit').open)$('orbit').close();
  $('personal').hidden=true;
  $('result-img').removeAttribute('src'); $('download').removeAttribute('href');
  closeSource();tracking=false;
  $('openFile').disabled=false;
  $('camera').textContent = 'Start camera';
  if(restore && state.current)sample();
  else if(!restore){
    canvas.width=canvas.height=1;
    surround.clearRect(0,0,32,32);
  }
}
$('camera').onclick = () => playing()?begin():guidedCamera(false);
$('openFile').onclick = () => $('movie').click();
$('movie').onchange = e => {
  const file=e.target.files[0]; e.target.value='';
  if(file){frameChoice='auto';begin(file);}
};
async function begin(file,photoMode=false) {
  if(starting) return;
  if(playing()) { stop(); status(''); return; }
  if(state.busy) return;
  if(!photoMode && !detector) { status('Body tracking is loading. Try a photo instead.'); return; }
  starting = true;
  const sessionAtStart=cameraSession;
  status(file?'Opening video…':'Waiting for camera access…');
  $('openFile').disabled = $('camera').disabled = $('capture').disabled = true;
  try {
    if(file) {
      fileURL=URL.createObjectURL(file); video.src=fileURL; video.loop=true;
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        video:{facingMode:'user',width:{ideal:1920},height:{ideal:1080}},audio:false
      });
      video.srcObject = stream;
    }
    if(sessionAtStart!==cameraSession || document.hidden){stop();return;}
    await video.play();
    if(sessionAtStart!==cameraSession || !playing() || document.hidden) { stop(); return; }
    if(stream) stream.getVideoTracks()[0].onended = () => stop();
    canvas.classList.add('mirror');
    setView(photoMode?'shoot':'live');
    updateInfo();
    status(''); fpsFrames=0; fpsStart=performance.now();
    resizeVideo();
    request = requestAnimationFrame(frame);
  } catch {
    stop();
    status(file?'Cannot play this video. Try MP4 or WebM.':'Allow camera access in your browser or use Photo studio.');
  } finally { starting=false; $('camera').disabled=false; }
};
window.addEventListener('pagehide',()=>stop(false));
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
document.addEventListener('visibilitychange',()=>{if(document.hidden && (playing()||starting)) stop();});

function signOut(){
  stop(false);
  location.replace('/login');
}
$('logout').onclick = async () => {
  if(state.busy) return;
  try {
    if(!(await post('/logout',{})).ok) throw Error();
    signOut();
  } catch { status('Could not sign out. Please retry.'); }
};

function cancelPendingFit(){
  if(!fitTimer)return;
  fitTimer=null;
  $('timerBar').hidden=true;
  status('');
}
$('cancelTimer').onclick=cancelPendingFit;
function readiness(top=false){
  if(!latestPose || performance.now()-lastSeen>400)return 'Step into view';
  const advice=top?topAdvice(latestPose,canvas.width,canvas.height):jointAdvice(latestPose,canvas.width/canvas.height,true);
  if(advice)return advice;
  if(!tracking || (turn && !turn.straight))return 'Face forward';
  return '';
}
async function waitForFit(sessionAtStart,top=false){
  const token={};
  fitTimer=token;
  const start=performance.now();
  let steadyAt=null;
  $('timerBar').hidden=false;
  $('capture').textContent='Waiting for pose…';
  try{
    while(fitTimer===token && sessionAtStart===cameraSession && playing() && !document.hidden){
      const now=performance.now();
      if(now-start>45000){
        status('Timer ended. No photo sent.');return false;
      }
      const advice=readiness(top);
      if(advice)steadyAt=null;
      else steadyAt??=now;
      const remaining=steadyAt===null?null:Math.ceil(COUNTDOWN_SECONDS-(now-steadyAt)/1000);
      if(remaining!==null && remaining<=0)return true;
      const message=advice?advice+' · Timer paused':'Hold still · Sending one photo in '+remaining;
      if($('timerText').textContent!==message)$('timerText').textContent=message;
      await sleep(90);
    }
    return false;
  }finally{
    if(fitTimer===token)fitTimer=null;
    $('timerBar').hidden=true;
  }
}

async function capture() {
  return renderSelection(false);
}
async function renderSelection(retry) {
  if(state.busy || !state.current || starting || $('capture').disabled) return;
  const id=state.current.garment.id;
  if(!playing()) {
    state.busy=true;
    showResult({image:state.current.garment.linked?studioFits.get(id).image.src:'/looks/'+id+'-result.jpg'});
    return;
  }
  if(photoStill && fittedPhoto() && !retry){savePhoto();return;}
  const sessionAtStart=cameraSession;
  const still=photoStill;
  const garment=state.current.garment;
  const top=!still && garment.category==='tops';
  state.busy=true;
  $('capture').disabled=true;
  $('personal').hidden=true;
  $('women').disabled=$('men').disabled=true;
  $('carousel').inert=true;
  try {
    status('');
    if(!still && !await waitForFit(sessionAtStart,top))return;
    if(sessionAtStart!==cameraSession || !playing() || document.hidden || (!still && readiness(top)))return;
    if(still)drawPhoto();else flash();
    const crop=still?{x:0,y:0,w:still.width,h:still.height}:(top?topCrop:poseCrop)(latestPose,canvas.width,canvas.height);
    const referencePose=top?topReference(latestPose,canvas.width,canvas.height,crop):null;
    const reference=!still && latestPose?pointsOn(latestPose,canvas.width,canvas.height).map(
      ([x,y])=>[(x-crop.x)/crop.w,(y-crop.y)/crop.h]):null;
    const person=still?photoUpload(still,crop):frameToDataURL(sourceFrame(),crop);
    if(!still){
      $('capture').textContent='Fitting…';
      status('Creating your look. You can keep moving.');
    }
    const route=still?(retry?'?photo=retry':'?photo=1'):top?'?live=1':'';
    const r=garment.linked?
      await post('/api/linked'+route,{product:garment.linked,person_image:person}):
      await post('/api/tryon'+route,{garment_id:id,person_image:person});
    if(sessionAtStart!==cameraSession)return;
    if(r.status===401) { signOut(); return; }
    if(r.status===409)throw Error('Another photo is being fitted. Try again shortly.');
    if(!r.ok) throw Error('Could not generate this look. Try again in a few seconds.');
    const data=await r.json();
    const image=new Image();
    image.src=data.image;
    await image.decode();
    if(sessionAtStart!==cameraSession)return;
    if(still){
      // The completed photograph already includes the person's clothing
      // and original surroundings. It requires no pose reconstruction.
      if(still!==photoStill)return;
      photoFits.set(id,image);
      originalPhoto=false;
      status('');return;
    }
    const live=top?preparePersonal(image,data.live,referencePose,garment):null;
    const look=buildLook(image,data.fit,garment,reference);
    if(!look && !live) {
      status('Could not track this pose. Face forward with arms apart and retry.');
      showResult({image:data.image});
    } else {
      myFits.set(id,{look,image,live});
      easeByPiece.delete(id);
      const done=live?'Your look is ready':'Your fit is ready.';
      status(done);
      setTimeout(()=>{if($('status').textContent===done)status('');},2400);
    }
  } catch(err) {
    if(sessionAtStart===cameraSession) status(err.message || 'Could not render this look.');
  } finally {
    state.busy=!$('result').classList.contains('hidden');
    $('women').disabled=$('men').disabled=false;
    $('carousel').inert=false;
    $('capture').disabled=state.busy;
    updateInfo();
    if(still && photoStill===still)drawPhoto();
    $('timerBar').hidden=true;
  }
}
$('review').onclick=()=>{
  const fit=myFits.get(state.current.garment.id);
  if(fit && !state.busy) { state.busy=true; showResult({image:fit.image.src}); }
};
$('clearFit').onclick=()=>{
  fittedRenderer?.clear();
  volume?.clear();
  myFits.delete(state.current.garment.id);easeByPiece.delete(state.current.garment.id);updateInfo();
  if(photoStill)draw();
};
$('capture').onclick=capture;
$('close').onclick=()=>{ closeResult(); $('download').removeAttribute('href'); };
window.addEventListener('keydown',e=>{
  if($('orbit').open || $('roomMenu').open || productUI.open()) return;
  if(e.key==='Escape' && fitTimer){cancelPendingFit();return;}
  if(e.key==='Escape' && stage.classList.contains('inPage')){
    stage.classList.remove('inPage');fullscreenState(false);return;
  }
  if(framingPhoto && e.key===' ' && e.target===document.body){e.preventDefault();$('localShot').click();return;}
  if(state.busy) {
    if(e.key==='Escape' && !$('result').classList.contains('hidden')) $('close').click();
    return;
  }
  if(!state.current || e.target===$('ease')) return;
  if(e.key==='ArrowRight'||e.key==='ArrowLeft') {
    const i=state.garments.indexOf(state.current.garment);
    choose(state.garments[(i+(e.key==='ArrowRight'?1:-1)+state.garments.length)%state.garments.length].id);
  }
  if(!framingPhoto && !photoStill && (e.key===' '||e.key==='Enter') && e.target===document.body) { e.preventDefault(); capture(); }
});

async function start() {
  setupShowroom();
  $('camera').disabled=true;
  $('controls').inert=true;
  stage.classList.add('tallSource');
  present(true);
  await loadCatalog();
  allPieces=state.garments;
  await Promise.all(allPieces.map(async garment=>{
    const image=new Image();
    image.src='/looks/'+garment.id+'-result.jpg';
    await image.decode();
    const look=buildLook(image,garment.fit,garment);
    studioFits.set(garment.id,{image,look});
    if(look && garment.product){
      const {width,height}=look.textures[0];
      const piece=layer(width,height),c=piece.getContext('2d');
      for(const texture of look.textures)c.drawImage(texture,0,0);
      const thumb=layer(240,300);
      const center=mid(look.p[0],look.p[3]),s=look.span;
      thumb.getContext('2d').drawImage(piece,center[0]-s,center[1]-.57*s,2*s,2.5*s,0,0,240,300);
      const button=[...document.querySelectorAll('.item')].find(b=>b.dataset.id===garment.id);
      if(button)button.querySelector('img').src=thumb.toDataURL();
    }
  }));
  setupVolume();
  const initial=allPieces.find(g=>g.id===demoPiece) ||
    (launch.get('collection')!=='women' && allPieces.find(g=>g.id==='roadster'));
  selectCollection(initial?.collection||collection,initial?.id);
  const imported=productUI.receive();
  if(imported){
    status('Fitting your item on the sample model…');
    try{await addLinked(imported);status('');}
    catch{status('Please add the product link again.');}
  }
  $('controls').inert=false;
  $('moreOptions').disabled=$('openPhoto').disabled=$('photoStart').disabled=false;
  try{detector=await loadPose();}
  catch{
    if(!playing())status('Live tracking unavailable. You can still take or open a photo.');
    return;
  }
  startForeground();
  if(!playing() && !starting)status('');
  if(photoStill || framingPhoto)$('resumeLive').hidden=false;
  for(const id of ['openFile','videoStart','camera'])$(id).disabled=false;
}
start().catch(err=>{
  console.error(err);
  status('Body tracking unavailable. Try Chrome or use Photo studio.');
});
