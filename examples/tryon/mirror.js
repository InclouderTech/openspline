// Added to the pinned kiosk frontend by kiosk.py. Camera frames remain local
// until the user signs in and requests a single full-resolution snapshot.
const status = text => $('status').textContent = text;
const post = (path, data) => fetch(path, {
  method:'POST', headers:{'Content-Type':'application/json','X-Fitting':'1'},
  body: JSON.stringify(data)
});
let detector, stream, lastPose, request, starting = false, signed = false, tracking = false;
let fileURL, skeleton, lastSeen=0, direction=0, heldSince=0, latched=false;
let profile=null, profileAtMs=-Infinity, lastRead=-Infinity, latestPose=null, liveAdvice='';
let turn=null, maskSupported=true;
const inputFrame=layer(1,1), inputContext=inputFrame.getContext('2d',{alpha:false});
const detectorInputLimit=704;
const playing = () => Boolean(stream || fileURL);
$('controls').appendChild($('switchTip'));

let allPieces=[], collection=new URLSearchParams(location.search).get('collection')==='men'?'men':'women';
const studioFits=new Map(), myFits=new Map(), easeByPiece=new Map();
const activeFit=()=>myFits.get(state.current?.garment.id) || studioFits.get(state.current?.garment.id);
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
};
function updateInfo(){
  if(!state.current)return;
  const mine=myFits.has(state.current.garment.id);
  $('personal').hidden=!mine || !playing();
  $('tracker').hidden=!playing();
  $('fitOptions').hidden=!playing();
  $('depthTools').hidden=!volume || !activeFit()?.look;
  $('turnOption').hidden=!playing();
  $('note').textContent=playing()?(mine?'Your fit · Tracked video':'Live preview · Fit to me sends one frame to AWS'):'Sample model · AI photo';
  if(!state.busy)$('capture').textContent=playing()?(mine?'Refit to me':'Fit to me'):'View AI photo';
  $('ease').value=easeByPiece.get(state.current.garment.id) ?? (mine?100:104);
  $('widthText').textContent=$('ease').value+'%';
}
function selectCollection(value){
  if(state.busy || !allPieces.length)return;
  collection=value;
  $('women').setAttribute('aria-pressed',String(value==='women'));
  $('men').setAttribute('aria-pressed',String(value==='men'));
  document.querySelector('.home').href=value==='men'?'/?collection=men':'/';
  state.garments=allPieces.filter(g=>g.collection===value);
  const ids=new Set(state.garments.map(g=>g.id));
  for(const btn of document.querySelectorAll('.item'))btn.hidden=!ids.has(btn.dataset.id);
  $('carousel').classList.toggle('short',value==='men');
  choose(state.garments[0].id);
}
$('women').onclick=()=>selectCollection('women');
$('men').onclick=()=>selectCollection('men');

function choose(id) {
  if(state.busy) return;
  volume?.clear();
  selectGarment(id);
  state.smoothed = null;
  document.querySelectorAll('.item').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.id===id)));
  updateInfo();
  if(!playing())sample();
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
  if(!lastPose || state.busy || $('sign').open || !$('gesture').checked) {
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
  ctx.drawImage(video,0,0,canvas.width,canvas.height);
  updateAnchors(lastPose);
  const aspect=canvas.width/canvas.height;
  const framing=previewFraming(latestPose,state.current?.garment.category,aspect);
  const upper=framing.mode==='upper';
  const body=framing.mode==='body';
  liveAdvice=framing.hint || jointAdvice(latestPose,aspect);
  const currentProfile=performance.now()-profileAtMs<600?profile:null;
  const rotated=body && volume && turn?.active && $('followTurns').checked;
  if(state.current && lastPose && (upper || (body && (state.smoothed || rotated)))) {
    wear(activeFit()?.look,lastPose,Number($('ease').value)/100,upper?null:currentProfile,body?turn:null,upper);
  }
  if(lastPose && $('showJoints').checked)skeletonGuide(lastPose);
  if(playing()) {
    tracking = body && !!state.smoothed && !liveAdvice && (!turn || turn.straight);
    if(rotated || (!liveAdvice && turn && !turn.straight))liveAdvice='Face forward for a new fit';
    if(!tracking && !liveAdvice)liveAdvice='Keep the whole garment in frame';
    const trackingText=!latestPose?'Finding body…':upper?'Upper body':!body?'Step back':rotated?'3D turn':currentProfile?'Outline tracked':'Pose only';
    if($('trackingMode').textContent!==trackingText){
      $('trackingMode').textContent=trackingText;
      $('trackingMode').dataset.ready=String(!!(body && (currentProfile||rotated)));
    }
    $('hint').textContent=liveAdvice;
    $('hint').classList.toggle('hidden',!liveAdvice);
    $('capture').disabled = state.busy || !tracking;
  }
}

function sample() {
  skeleton=null; latched=false; direction=0;
  expandControls(false);
  $('how').textContent='Start the camera and stand where your head and shoes are visible.';
  $('progress').firstElementChild.style.width='0%';
  canvas.classList.remove('mirror');
  canvas.width = 600; canvas.height = 900;
  const still=studioFits.get(state.current?.garment.id)?.image;
  if(still)ctx.drawImage(still,0,0,600,900);
  lastPose=null; state.smoothed=null;
  $('hint').classList.add('hidden');
  $('capture').disabled = !state.current;
  updateInfo();
  $('fps').textContent = '';
}

function resetTracking(){
  turn=null; profile=null; skeleton=null; latestPose=null; lastPose=null;
  lastRead=profileAtMs=-Infinity; lastSeen=0; state.smoothed=null;
}

function readPose(now) {
  const result=detector.detectForVideo(inputFrame,performance.now());
  try {
    latestPose=result.landmarks?.[0] || null;
    lastPose=track(latestPose,now);
    const oldTurn=turn;
    const fullTorso=previewFraming(latestPose,state.current?.garment.category,canvas.width/canvas.height).mode==='body';
    turn=fullTorso?turnEstimate(lastPose,result.worldLandmarks?.[0],canvas.width,canvas.height,oldTurn):null;
    if(turn?.active)turn.projection=oldTurn?.projection;
    if(!fullTorso){profile=null;profileAtMs=-Infinity;}
    if(profile && turn && !turn.straight && now-profileAtMs<600)profileAtMs=now;
    // Avoid a full-resolution GPU readback on every display frame. Pose
    // coordinates update at video rate, outline proportions at up to 10 Hz.
    if(maskSupported && fullTorso && result.segmentationMasks?.length && now-lastRead>=100) {
      lastRead=now;
      try {
        const mask=result.segmentationMasks[0];
        if(!turn || turn.straight){
          const outline=measuredProfile(latestPose,mask,now-profileAtMs<600?profile:null);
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
  canvas.width=video.videoWidth;canvas.height=video.videoHeight;
  resetTracking();
  const scale=Math.min(1,detectorInputLimit/Math.max(1,canvas.width,canvas.height));
  inputFrame.width=Math.max(1,Math.round(canvas.width*scale));
  inputFrame.height=Math.max(1,Math.round(canvas.height*scale));
}

function frame(now) {
  if(!playing()) return;
  try {
    if(!$('orbit').open && video.currentTime!==state.lastVideoTime && video.readyState>=2) {
      state.lastVideoTime = video.currentTime;
      if(canvas.width!==video.videoWidth || canvas.height!==video.videoHeight) {
        resizeVideo();
      }
      inputContext.drawImage(video,0,0,inputFrame.width,inputFrame.height);
      readPose(now);
      draw(); gesture(now); tickFps(now);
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
  resetTracking();
  myFits.clear();
  volume?.clear();
  if($('orbit').open)$('orbit').close();
  $('personal').hidden=true;
  $('result-img').removeAttribute('src'); $('download').removeAttribute('href');
  if($('sign').open)$('sign').close();
  cancelAnimationFrame(request);
  stream?.getTracks().forEach(t=>t.stop()); stream = null;
  if(fileURL) { video.pause(); video.removeAttribute('src'); URL.revokeObjectURL(fileURL); fileURL=null; }
  video.srcObject = null; state.lastVideoTime = -1; tracking = false;
  $('openFile').disabled=false;
  $('camera').textContent = 'Start camera';
  if(restore && state.current) sample();
}
$('camera').onclick = () => begin();
$('openFile').onclick = () => $('movie').click();
$('movie').onchange = e => {
  const file=e.target.files[0]; e.target.value='';
  if(file) begin(file);
};
async function begin(file) {
  if(starting) return;
  if(playing()) { stop(); status(''); return; }
  if(state.busy) return;
  if(!detector) { status('Body tracking is loading. If it fails, open Photo studio.'); return; }
  starting = true;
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
    await video.play();
    if(!playing() || document.hidden) { stop(); return; }
    if(stream) stream.getVideoTracks()[0].onended = () => stop();
    canvas.classList.add('mirror');
    $('camera').textContent = file?'Stop video':'Stop camera';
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
document.addEventListener('visibilitychange',()=>{if(document.hidden && playing()) stop();});

function session(active) { signed=active; $('logout').hidden=!active; }
$('logout').onclick = async () => {
  if(state.busy) return;
  try {
    if(!(await post('/logout',{})).ok) throw Error();
    session(false); stop(); status('Signed out');
  } catch { status('Could not sign out. Please retry.'); }
};
$('cancel').onclick = () => $('sign').close();
$('sign').onclose = () => { $('code').value=''; };
$('login').onsubmit = async e => {
  e.preventDefault();
  const btn=e.submitter; btn.disabled=true;
  try {
    const r=await post('/login',{code:$('code').value}); $('code').value='';
    if(!r.ok) {
      $('loginError').textContent = r.status===429?'Wait a minute before retrying.':'Check the private call code.';
      return;
    }
    session(true);
    if($('sign').open) {
      $('sign').close();
      if(playing()) await capture();
    }
  } catch { $('loginError').textContent='Connection interrupted. Retry.'; }
  finally { btn.disabled=false; }
};

async function capture() {
  if(state.busy || !state.current || starting || $('capture').disabled) return;
  const id=state.current.garment.id;
  if(!playing()) {
    state.busy=true;
    showResult({image:'/looks/'+id+'-result.jpg'});
    return;
  }
  if(!signed) {
    $('loginError').textContent=''; $('sign').showModal(); $('code').focus(); return;
  }
  const sessionAtStart=cameraSession;
  const garment=state.current.garment;
  state.busy=true;
  $('capture').disabled=true;
  $('personal').hidden=true;
  $('women').disabled=$('men').disabled=true;
  $('carousel').inert=true;
  try {
    for(let n=COUNTDOWN_SECONDS;n>0;n--) {
      $('countdown').textContent=n; $('countdown').classList.remove('hidden');
      await sleep(1000);
    }
    $('countdown').classList.add('hidden');
    if(sessionAtStart!==cameraSession)return;
    if(!playing() || !tracking || document.hidden) {
      status('Capture cancelled. Keep your whole body visible.'); return;
    }
    const advice=jointAdvice(latestPose,canvas.width/canvas.height,true);
    if(advice || (turn && !turn.straight)) {
      status((advice||'Face forward')+'. Then tap Fit to me again.');return;
    }
    status(''); flash();
    const crop=poseCrop(latestPose,canvas.width,canvas.height);
    const reference=pointsOn(latestPose,canvas.width,canvas.height).map(
      ([x,y])=>[(x-crop.x)/crop.w,(y-crop.y)/crop.h]);
    const person=frameToDataURL(video,crop);
    $('capture').textContent='Fitting on GPU…';
    status('Fitting one frame. You can keep moving.');
    const r=await post('/api/tryon',{garment_id:id,person_image:person});
    if(sessionAtStart!==cameraSession)return;
    if(r.status===401) { session(false); throw Error('Session expired. Select Fit to me to sign in again.'); }
    if(!r.ok) throw Error('Could not generate this look. Try again in a few seconds.');
    const data=await r.json();
    const image=new Image();
    image.src=data.image;
    await image.decode();
    if(sessionAtStart!==cameraSession)return;
    const look=buildLook(image,data.fit,garment,reference);
    if(!look) {
      status('Could not track this pose. Face forward with arms apart and retry.');
      showResult({image:data.image});
    } else {
      myFits.set(id,{look,image});
      easeByPiece.delete(id);
      status('Your fit is ready.');
      setTimeout(()=>{if($('status').textContent==='Your fit is ready.')status('');},2400);
    }
  } catch(err) {
    if(sessionAtStart===cameraSession) status(err.message || 'Could not render this look.');
  } finally {
    state.busy=!$('result').classList.contains('hidden');
    $('women').disabled=$('men').disabled=false;
    $('carousel').inert=false;
    $('capture').disabled=playing()?!tracking:false;
    updateInfo();
    $('countdown').classList.add('hidden');
  }
}
$('review').onclick=()=>{
  const fit=myFits.get(state.current.garment.id);
  if(fit && !state.busy) { state.busy=true; showResult({image:fit.image.src}); }
};
$('clearFit').onclick=()=>{
  volume?.clear();
  myFits.delete(state.current.garment.id);easeByPiece.delete(state.current.garment.id);updateInfo();
};
$('capture').onclick=capture;
$('close').onclick=()=>{ closeResult(); $('download').removeAttribute('href'); };
window.addEventListener('keydown',e=>{
  if($('sign').open || $('orbit').open) return;
  if(state.busy) {
    if(e.key==='Escape' && !$('result').classList.contains('hidden')) $('close').click();
    return;
  }
  if(!state.current || e.target===$('ease')) return;
  if(e.key==='ArrowRight'||e.key==='ArrowLeft') {
    const i=state.garments.indexOf(state.current.garment);
    choose(state.garments[(i+(e.key==='ArrowRight'?1:-1)+state.garments.length)%state.garments.length].id);
  }
  if((e.key===' '||e.key==='Enter') && e.target===document.body) { e.preventDefault(); capture(); }
});

async function start() {
  $('camera').disabled=true;
  fetch('/session').then(r=>r.json()).then(s=>session(s.signedIn)).catch(()=>session(false));
  await loadCatalog();
  allPieces=state.garments;
  await Promise.all(allPieces.map(async garment=>{
    const image=new Image();
    image.src='/looks/'+garment.id+'-result.jpg';
    await image.decode();
    studioFits.set(garment.id,{image,look:buildLook(image,garment.fit,garment)});
  }));
  setupVolume();
  selectCollection(collection);
  detector=await loadPose();
  status('');
  $('openFile').disabled=$('camera').disabled=false;
}
start().catch(err=>{
  console.error(err);
  status('Body tracking unavailable. Try Chrome or use Photo studio.');
});
