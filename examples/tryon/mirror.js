// Added to the pinned kiosk frontend by kiosk.py. Camera frames remain local
// until the user signs in and requests a single full-resolution snapshot.
const model = new Image();
model.src = '/looks/person.jpg';
const status = text => $('status').textContent = text;
const post = (path, data) => fetch(path, {
  method:'POST', headers:{'Content-Type':'application/json','X-Fitting':'1'},
  body: JSON.stringify(data)
});
let detector, stream, lastPose, samplePose, request, starting = false, signed = false, tracking = false;
let fileURL, skeleton, lastSeen=0, direction=0, heldSince=0, latched=false;
const playing = () => Boolean(stream || fileURL);
$('controls').appendChild($('switchTip'));

// The three studio products are photographed on light backdrops. Compute alpha
// once for the preview texture. Keep the original RGB product for GPU inference.
function texture(img) {
  const surface = document.createElement('canvas');
  surface.width = 512;
  surface.height = Math.round(img.naturalHeight * 512 / img.naturalWidth);
  const g = surface.getContext('2d');
  g.drawImage(img,0,0,surface.width,surface.height);
  const rgba = g.getImageData(0,0,surface.width,surface.height);
  const d = rgba.data;
  for(let i=0;i<d.length;i+=4) {
    const low = Math.min(d[i],d[i+1],d[i+2]);
    d[i+3] = (209-low)*14;
  }
  g.putImageData(rgba,0,0);
  // The upstream renderer expects image intrinsic pixel dimensions.
  surface.naturalWidth = surface.width;
  surface.naturalHeight = surface.height;
  return surface;
}

function choose(id) {
  if(state.busy) return;
  selectGarment(id);
  state.smoothed = null;
  document.querySelectorAll('.item').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.id===id)));
  if(lastPose) draw();
}

function next(step) {
  const n=state.garments.length;
  const i=state.garments.indexOf(state.current.garment);
  choose(state.garments[(i+step+n)%n].id);
}

function gesture(now) {
  if(!lastPose || state.busy || $('sign').open || !$('gesture').checked) {
    direction=0; $('progress').firstElementChild.style.width='0%';
    $('how').textContent=lastPose?'Move side to side while facing forward.':'Step back into view.';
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
  $('how').textContent=latched?'Lower your hand to switch again.':step?(step===1?'Next look…':'Previous look…'):'Move side to side while facing forward.';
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
    return {...p,x:old.x+(p.x-old.x)*alpha,y:old.y+(p.y-old.y)*alpha};
  });
  lastSeen=now;
  return skeleton;
}

// Bend a dress along the torso and legs. Each narrow band follows the local
// shoulder/hip/knee angle, with reduced response at the hem during a step.
function drape({img,garment}) {
  const points=lastPose, W=canvas.width, H=canvas.height;
  const pair=i=>{
    const a=points[i], b=points[i+1];
    return {x:W*(a.x+b.x)/2,y:H*(a.y+b.y)/2,width:W*Math.abs(a.x-b.x),
            slope:Math.max(-.32,Math.min(.32,H*(a.y-b.y)/Math.max(1,W*(a.x-b.x))))};
  };
  const s=pair(11), h=pair(23), k=pair(25), a=pair(27);
  const height=h.y-s.y;
  if(height<.06*H || a.y<=h.y || points[11].x<=points[12].x) return;
  const anchors=garment.overlay.anchors;
  const sy=anchors.left_shoulder[1], end=anchors.mid_ankle[1];
  const width=Math.max(s.width,height*.63,h.width*1.25)/(anchors.left_shoulder[0]-anchors.right_shoulder[0]);
  const mix=(p,q,t)=>p+(q-p)*t;
  const stride=Math.min(.12,Math.max(0,(a.width-s.width*.65)/width*.25));
  const hipAt=sy+.325, kneeAt=mix(hipAt,end,.5);
  const footX=mix(h.x,a.x,.66);
  const midX=mix(h.x,footX,.5);
  const kneeX=midX+Math.max(-width*.065,Math.min(width*.065,(k.x-midX)*.36));
  const rows=[
    [sy,s.x,s.y,width,s.slope],
    [hipAt,h.x,h.y,Math.max(width,h.width*3.4),h.slope*.45],
    [kneeAt,kneeX,mix(h.y,a.y,.5),width*(1+stride*.75),h.slope*.12],
    [end,footX,a.y,width*(1+stride),0]
  ];
  let j=0;
  const line=t=>{
    while(j<2 && t>rows[j+1][0]) j++;
    const lo=rows[j], hi=rows[j+1], f=(t-lo[0])/(hi[0]-lo[0]);
    const l=rows[Math.max(0,j-1)][1], r=rows[Math.min(3,j+2)][1];
    const x=f<0 || f>1 ? mix(lo[1],hi[1],f) :
      mix(lo[1],hi[1],f*f*(3-2*f)) + .5*f*(1-f)*((1-f)*(hi[1]-l)-f*(r-lo[1]));
    return [x,mix(lo[2],hi[2],f),mix(lo[3],hi[3],f),mix(lo[4],hi[4],f)];
  };
  ctx.save();
  const steps=96;
  let from=line(0);
  for(let i=0;i<steps;i++) {
    const to=line((i+1)/steps), [x,y,w,tilt]=from;
    const dy=to[1]-y;
    if(dy>0) {
      const overlap=.95+Math.abs(to[3]*to[2]-tilt*w)/2;
      ctx.setTransform(1,tilt,(to[0]-x)/dy,1,x,y);
      ctx.drawImage(img,0,i*img.height/steps,img.width,img.height/steps,
                    -w/2,0,w,dy+overlap);
    }
    from=to;
  }
  ctx.restore();
  // Foreground forearms and hands should be visible when crossing the skirt.
  if(playing()) {
    for(const side of [0,1]) {
      const elbow=points[13+side], wrist=points[15+side], hand=points[19+side];
      if(elbow.visibility<.72 || wrist.visibility<.72 || hand.visibility<.58 || wrist.z>points[23+side].z+.04) continue;
      const path=new Path2D();
      const radius=width*.029;
      for(const [from,to] of [[elbow,wrist],[wrist,hand]]) {
        for(let j=0;j<=15;j++) {
          const x=W*mix(from.x,to.x,j/15), y=H*mix(from.y,to.y,j/15);
          path.moveTo(x+radius,y); path.arc(x,y,radius,0,2*Math.PI);
        }
      }
      ctx.save(); ctx.clip(path); ctx.drawImage(video,0,0,W,H); ctx.restore();
    }
  }
}

function draw() {
  ctx.drawImage(playing() ? video : model, 0,0,canvas.width,canvas.height);
  updateAnchors(lastPose);
  if(state.current && state.smoothed) {
    if(state.current.garment.category==='one-pieces') drape(state.current);
    else drawGarment(ctx,state.current,state.smoothed);
  }
  if(playing()) {
    tracking = !!state.smoothed && [11,12,23,24,27,28].every(i=>{
      const p = lastPose?.[i];
      return p && p.visibility>.45 && p.x>0 && p.x<1 && p.y>0 && p.y<.995;
    });
    $('hint').classList.toggle('hidden',tracking);
    $('capture').disabled = state.busy || !tracking;
  }
}

function sample() {
  skeleton=null; latched=false; direction=0;
  $('how').textContent='Start the camera and stand where your head and shoes are visible.';
  $('progress').firstElementChild.style.width='0%';
  canvas.classList.remove('mirror');
  canvas.width = 600; canvas.height = 900;
  ctx.drawImage(model,0,0,600,900);
  state.smoothed = null;
  if(detector && !samplePose) samplePose = detector.detectForVideo(canvas,performance.now()).landmarks?.[0];
  lastPose = samplePose;
  if(lastPose) draw();
  else $('hint').classList.add('hidden');
  $('capture').disabled = !state.current;
  $('capture').textContent = 'View AI photo';
  $('note').textContent = lastPose ? 'Sample model · 2D overlay' : 'Sample model';
  $('fps').textContent = '';
}

function frame(now) {
  if(!playing()) return;
  try {
    if(video.currentTime!==state.lastVideoTime && video.readyState>=2) {
      state.lastVideoTime = video.currentTime;
      if(canvas.width!==video.videoWidth || canvas.height!==video.videoHeight) {
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        state.smoothed = null;
      }
      lastPose = track(detector.detectForVideo(video, performance.now()).landmarks?.[0],now);
      draw(); gesture(now); tickFps(now);
    }
    request = requestAnimationFrame(frame);
  } catch {
    stop();
    status('Tracking stopped. Try the photo studio or restart the camera.');
  }
}

function stop(restore=true) {
  cancelAnimationFrame(request);
  stream?.getTracks().forEach(t=>t.stop()); stream = null;
  if(fileURL) { video.pause(); video.removeAttribute('src'); URL.revokeObjectURL(fileURL); fileURL=null; }
  video.srcObject = null; state.lastVideoTime = -1; tracking = false;
  $('openFile').disabled=false;
  $('camera').textContent = 'Start camera';
  if(restore && model.naturalWidth) sample();
}
$('camera').onclick = () => begin();
$('openFile').onclick = () => $('movie').click();
$('movie').onchange = e => {
  const file=e.target.files[0]; e.target.value='';
  if(file) begin(file);
};
async function begin(file) {
  if(state.busy || starting) return;
  if(playing()) { stop(); status(''); return; }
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
    $('capture').textContent = 'Capture & render';
    $('note').textContent = 'Live 2D overlay · Capture sends one photo to AWS';
    status(''); fpsFrames=0; fpsStart=performance.now();
    state.smoothed = null;
    request = requestAnimationFrame(frame);
  } catch {
    stop();
    status(file?'Cannot play this video. Try MP4 or WebM.':'Allow camera access in your browser or use Photo studio.');
  } finally { starting=false; $('camera').disabled=false; }
};
window.addEventListener('pagehide',()=>stop(false));
document.addEventListener('visibilitychange',()=>{if(document.hidden && playing() && !state.busy) stop();});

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
  state.busy=true;
  $('camera').disabled=$('capture').disabled=true;
  try {
    for(let n=COUNTDOWN_SECONDS;n>0;n--) {
      $('countdown').textContent=n; $('countdown').classList.remove('hidden');
      await sleep(1000);
    }
    $('countdown').classList.add('hidden');
    if(!playing() || !tracking || document.hidden) {
      state.busy=false; status('Capture cancelled. Keep your whole body visible.'); return;
    }
    status(''); flash();
    const crop=portraitCrop();
    if(state.smoothed.left_hip) {
      const body=state.smoothed;
      const cx=(body.left_hip[0]+body.right_hip[0])/2;
      crop.x=Math.max(0,Math.min(canvas.width-crop.w,Math.round(cx-crop.w/2)));
    }
    const person=frameToDataURL(video,crop);
    stop(); $('capture').disabled=true;
    showResult({loading:true});
    const r=await post('/api/tryon',{garment_id:id,person_image:person});
    if(r.status===401) { session(false); throw Error('Session expired. Start the camera and sign in again.'); }
    if(!r.ok) throw Error('Could not generate this look. Try again in a few seconds.');
    const data=await r.json();
    showResult({image:data.image});
  } catch(err) {
    showResult({error:err.message || 'Could not render this look.'});
  } finally {
    $('camera').disabled=false;
    $('countdown').classList.add('hidden');
  }
}
$('capture').onclick=capture;
$('close').onclick=()=>{ closeResult(); $('download').removeAttribute('href'); };
window.addEventListener('keydown',e=>{
  if($('sign').open) return;
  if(state.busy) {
    if(e.key==='Escape' && !$('result').classList.contains('hidden')) $('close').click();
    return;
  }
  if(!state.current) return;
  if(e.key==='ArrowRight'||e.key==='ArrowLeft') {
    const i=state.garments.indexOf(state.current.garment);
    choose(state.garments[(i+(e.key==='ArrowRight'?1:-1)+state.garments.length)%state.garments.length].id);
  }
  if((e.key===' '||e.key==='Enter') && e.target===document.body) { e.preventDefault(); capture(); }
});

async function start() {
  $('camera').disabled=true;
  fetch('/session').then(r=>r.json()).then(s=>session(s.signedIn)).catch(()=>session(false));
  await Promise.all([model.decode(),loadCatalog()]);
  choose(state.garments[0].id); sample();
  detector=await loadPose();
  sample();
  status(lastPose ? '' : 'Start your camera to try the live overlay.');
  $('openFile').disabled=$('camera').disabled=false;
}
start().catch(err=>{
  console.error(err);
  status('Body tracking unavailable. Try Chrome or use Photo studio.');
});
