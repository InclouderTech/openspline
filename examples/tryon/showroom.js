// Model, framing, frozen photo and live playback share a single selection.
let photoStill=null, photoTimer=null, framingPhoto=false, originalPhoto=false;
let displayYaw=-.24, figureRAF=0, dragFigure=null, introduced=false;
const sourceFrame=()=>photoStill||video;
const modelVisible=()=>!$('displayCase').hidden;
function setView(mode){
  const idle=mode==='model',still=mode==='photo';
  framingPhoto=mode==='shoot';
  stage.classList.toggle('tallSource',!idle && !framingPhoto && canvas.height>canvas.width);
  stage.classList.toggle('opening',idle);
  stage.classList.toggle('shooting',framingPhoto);
  stage.classList.toggle('frozen',still);
  $('startModes').hidden=!idle;
  $('snapTools').hidden=!framingPhoto;
  $('stillTools').hidden=!still;
  $('resumeLive').hidden=!(still||framingPhoto);
  $('freeze').hidden=mode!=='live';
  $('displayCase').hidden=!idle || !volume;
  $('camera').textContent=idle?'Start camera':still?'3D model':fileURL?'Stop video':'Stop camera';
  $('inspect').lastChild.textContent=idle?' Garment only':' View in 3D';
  $('sign').querySelector('p').textContent=still?
    'Enter your private call code to send the selected photo through Cloudflare to the Mumbai GPU. The result opens when ready.':
    'Enter your private call code. After three seconds in a full-body pose, one photo goes through Cloudflare to the Mumbai GPU. Your video stays on this device.';
  $('login').querySelector('[type="submit"]').textContent=still?'Unlock & fit photo':'Unlock & capture';
  if(idle){
    $('camera').disabled=$('openFile').disabled=!detector;
  }else cancelAnimationFrame(figureRAF);
  if(!still)originalPhoto=false;
}
function paintFigure(){
  if(!modelVisible())return;
  const surface=$('figure'),look=activeFit()?.look;
  if(!look){$('displayCase').hidden=true;return;}
  const ratio=Math.min(2,window.devicePixelRatio||1);
  const w=Math.round(surface.clientWidth*ratio),h=Math.round(surface.clientHeight*ratio);
  if(!w||!h)return;
  if(surface.width!==w)surface.width=w;
  if(surface.height!==h)surface.height=h;
  try{
    volume.paint(surface.getContext('2d'),look,1,null,null,{figure:true,yaw:displayYaw,pitch:0,zoom:1});
    for(const btn of document.querySelectorAll('[data-yaw]')){
      btn.setAttribute('aria-pressed',String(Math.abs(angleDelta(displayYaw,Number(btn.dataset.yaw)*Math.PI/180))<.04));
    }
  }catch{
    $('displayCase').hidden=true;
    $('sceneLabel').textContent='Sample photo';
  }
}
function rotateFigure(yaw,animate=false){
  cancelAnimationFrame(figureRAF);
  const from=displayYaw,change=angleDelta(from,yaw);
  const duration=animate && !matchMedia('(prefers-reduced-motion: reduce)').matches?570:0;
  const start=performance.now();
  function redraw(now){
    if(!modelVisible())return;
    const t=duration?clamp((now-start)/duration,0,1):1;
    displayYaw=from+change*(1-(1-t)**3);
    paintFigure();
    if(t<1)figureRAF=requestAnimationFrame(redraw);
  }
  figureRAF=requestAnimationFrame(redraw);
}
function showModel(){
  setView('model');
  if(!modelVisible())return;
  if(!introduced){
    introduced=true;
    displayYaw=-.53;
    rotateFigure(-.19,true);
  }else rotateFigure(displayYaw);
}
function setupShowroom(){
  const surface=$('figure');
  $('capture').before($('startModes'));
  $('photoStart').onclick=()=>begin(null,true);
  $('videoStart').onclick=()=>begin();
  surface.onpointerdown=e=>{
    if(!e.isPrimary)return;
    cancelAnimationFrame(figureRAF);
    surface.setPointerCapture(e.pointerId);
    dragFigure={x:e.clientX,yaw:displayYaw,id:e.pointerId};
  };
  surface.onpointermove=e=>{
    if(dragFigure?.id===e.pointerId)rotateFigure(dragFigure.yaw+(e.clientX-dragFigure.x)*tau/surface.clientWidth);
  };
  surface.onlostpointercapture=()=>{dragFigure=null;};
  surface.onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight','Home'].includes(e.key))return;
    e.preventDefault();e.stopPropagation();
    rotateFigure(e.key==='Home'?0:displayYaw+(e.key==='ArrowRight' ? .17:-.17));
  };
  for(const button of document.querySelectorAll('[data-yaw]')){
    button.onclick=()=>rotateFigure(Number(button.dataset.yaw)*Math.PI/180,true);
  }
  new ResizeObserver(()=>{if(modelVisible())paintFigure();}).observe(surface);
  $('freeze').onclick=()=>pinFrame();
  $('shutter').onclick=()=>{
    if(photoTimer){cancelShutter();return;}
    if(!$('snapDelay').checked){pinFrame();return;}
    let count=3;
    $('shutter').textContent='Cancel · '+count;
    photoTimer=setInterval(()=>{
      count--;
      if(count>0)$('shutter').textContent='Cancel · '+count;
      else {cancelShutter();pinFrame();}
    },1000);
  };
  $('resumeLive').onclick=()=>{
    if(state.busy)return;
    cancelShutter();
    if(framingPhoto){setView('live');placement=null;updateInfo();status('');}
    else {stop();begin();}
  };
  $('retake').onclick=()=>{if(!state.busy){stop();begin(null,true);}};
  $('compare').onclick=()=>{originalPhoto=!originalPhoto;draw();};
  $('savePreview').onclick=()=>{
    if(!photoStill)return;
    const a=document.createElement('a');
    a.href=canvas.toDataURL('image/jpeg',.95);
    a.download='drape-'+(originalPhoto?'original':state.current.garment.id)+'.jpg';
    a.click();a.removeAttribute('href');
  };
  $('openPhoto').onclick=()=>$('stillFile').click();
  $('stillFile').onchange=e=>{
    const file=e.target.files[0];e.target.value='';
    if(file)openPhoto(file);
  };
}
function cancelShutter(){
  clearInterval(photoTimer);photoTimer=null;
  $('shutter').textContent='Capture photo';
}
function closeSource(){
  cancelAnimationFrame(request);
  stream?.getTracks().forEach(t=>{t.onended=null;t.stop();});stream=null;
  if(fileURL){
    video.pause(); video.removeAttribute('src');URL.revokeObjectURL(fileURL);fileURL=null;
  }
  video.srcObject=null;state.lastVideoTime=-1;
}
function pinFrame(){
  if(!playing()||photoStill||state.busy||starting||video.readyState<2)return;
  const shot=layer(video.videoWidth,video.videoHeight);
  shot.getContext('2d').drawImage(video,0,0);
  showStill(shot,true);
}
function showStill(shot,mirror){
  cancelShutter();closeSource();
  photoStill=shot;
  setView('photo');
  canvas.classList.add('mirror');
  canvas.classList.toggle('unflipped',!mirror);
  resizeVideo();
  inputContext.drawImage(shot,0,0,inputFrame.width,inputFrame.height);
  readPose(performance.now());
  $('fps').textContent='';
  $('camera').disabled=false;
  updateInfo();status('');draw();flash();
}
async function openPhoto(file){
  if(playing() || starting || state.busy || !detector)return;
  if(!['image/jpeg','image/webp','image/png'].includes(file.type)||file.size>10485760){
    status('Choose a JPG, PNG or WebP up to 10 MB.');return;
  }
  starting=true;
  const session=cameraSession;
  let bitmap;
  try{
    bitmap=await createImageBitmap(file);
    if(session!==cameraSession || document.hidden)return;
    const {width,height}=bitmap;
    if(Math.min(width,height)<200 || width*height>24000000)throw Error();
    const s=Math.min(1,2160/Math.max(width,height));
    const shot=layer(Math.round(width*s),Math.round(height*s));
    shot.getContext('2d').drawImage(bitmap,0,0,shot.width,shot.height);
    showStill(shot,false);
  }catch{
    if(session===cameraSession){stop();status('Choose a readable photo between 200 pixels and 24 megapixels.');}
  }finally{bitmap?.close();starting=false;}
}
