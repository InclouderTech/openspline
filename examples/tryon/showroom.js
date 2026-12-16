// Model, framing, frozen photo and live playback share a single selection.
let photoStill=null, photoTimer=null, framingPhoto=false, originalPhoto=false;
let displayYaw=-.24, figureRAF=0, dragFigure=null, introduced=false;
const sourceFrame=()=>photoStill||video;
// A generated portrait is already a complete photo. Keep it separate from
// the tracked textures, which can belong to an earlier frame of live video.
const photoFits=new Map();
const fittedPhoto=()=>photoFits.get(state.current?.garment.id);
function photoUpload(still,crop){
  // Keep faces and background detail up to the server's image limit.
  const scale=Math.min(1,1728/Math.max(still.width,still.height));
  const shot=scale===1?still:layer(Math.round(still.width*scale),Math.round(still.height*scale));
  if(shot!==still){
    const c=shot.getContext('2d');
    c.imageSmoothingQuality='high';
    c.drawImage(still,0,0,shot.width,shot.height);
  }
  const jpeg=shot.toDataURL('image/jpeg',.94);
  return jpeg.length<3900000?jpeg:frameToDataURL(still,crop);
}
function drawPhoto(){
  const fit=fittedPhoto(),showing=!!fit && !originalPhoto;
  const src=showing?fit:photoStill;
  if(canvas.width!==src.width || canvas.height!==src.height){
    canvas.width=src.width;canvas.height=src.height;
  }
  ctx.drawImage(src,0,0);
  $('compare').hidden=!fit;
  $('refitPhoto').hidden=!fit;
  $('refitPhoto').disabled=state.busy;
  $('retake').textContent=canvas.classList.contains('unflipped')?'Change photo':'Retake';
  $('compare').textContent=showing?'Show original':'Show fit';
  $('compare').setAttribute('aria-pressed',String(!!fit && originalPhoto));
  $('savePreview').hidden=!!fit;
  $('savePreview').disabled=state.busy;
  $('retake').disabled=state.busy;
  $('photoProgress').hidden=!state.busy;
  $('capture').disabled=state.busy;
  $('capture').textContent=state.busy?'Fitting…':fit?(showing?'Save fit':'Save original'):'Try it on';
  $('sceneLabel').textContent=showing?'Fitted photo':'Original photo';
  $('liveHint').textContent=showing?'Fitted photo':fit?'Original photo':'';
  $('note').textContent=state.busy?'One photo sent':fit?'Try again uses your original photo':'Try it on sends this photo for fitting';
  $('hint').classList.add('hidden');
  placement=null;surroundAt=-Infinity;
  placeMirror();
}
function savePhoto(){
  if(!photoStill || state.busy)return;
  const fit=!originalPhoto && fittedPhoto();
  const src=fit || photoStill;
  const a=document.createElement('a');
  let data;
  // Export native pixels, without any pose layers, UI or display scaling.
  if(canvas.classList.contains('unflipped')){
    data=fit?fit.src:photoStill.toDataURL('image/jpeg',.97);
  }else{
    const out=layer(src.width,src.height);
    const c=out.getContext('2d');
    c.setTransform(-1,0,0,1,src.width,0);
    c.drawImage(src,0,0);
    data=out.toDataURL('image/jpeg',.97);
  }
  // Use a same-origin blob and a connected link so the browser can start
  // the download before the temporary URL is released.
  const binary=atob(data.slice(data.indexOf(',')+1));
  const bytes=new Uint8Array(binary.length);
  for(let i=0;i<bytes.length;i++)bytes[i]=binary.charCodeAt(i);
  const url=URL.createObjectURL(new Blob([bytes],{type:'image/jpeg'}));
  a.href=url;
  a.download='drape-'+(fit?state.current.garment.id:'original')+'.jpg';
  a.hidden=true;
  document.body.append(a);
  try{a.click();}
  finally{a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);}
}
const modelVisible=()=>!$('displayCase').hidden;
let frameChoice='auto',guideAt=-Infinity;
function startFitting(photoMode){
  if(state.busy || starting || !state.current)return;
  const {id,name,image}=state.current.garment;
  const thumbnail=$('carousel').querySelector('[data-id="'+id+'"] img');
  productUI.choose(addLinked,true,{
    mode:photoMode?'photo':'video',
    current:{src:thumbnail?.src||image,name},
    next:()=>guidedCamera(photoMode,true)
  });
}
function guidedCamera(photoMode,fromProduct=false){
  if(state.busy || starting || !state.current)return;
  productUI.frameCamera(state.current.garment,choice=>{
    if(playing())stop();
    frameChoice=choice;
    begin(null,photoMode);
  },fromProduct?{
    mode:photoMode?'photo':'video',
    upload:()=>$(photoMode?'stillFile':'movie').click()
  }:{});
}
function shotAdvice(pose,w,h,full){
  if(full)return jointAdvice(pose,w/h,true);
  const advice=topAdvice(pose,w,h);
  if(advice)return advice;
  const span=(pose[11].x-pose[12].x)*w;
  if(pose[0].y*h<span*.31)return 'Leave some space above your head';
  if(pose[12].x*w<span*.32 || (1-pose[11].x)*w<span*.32)return 'Center both sleeves in the frame';
  if((1-(pose[11].y+pose[12].y)/2)*h<span*1.05)return 'Step back to include your waist';
  return '';
}
function updateShotGuide(now){
  if(now-guideAt<135)return;
  guideAt=now;
  const full=frameChoice==='full';
  const guide=$('shotGuide');
  let advice=full?'Keep your head and shoes in view':'Center your face, shoulders and waist';
  let result;
  if(detector){
    try{
      inputContext.drawImage(video,0,0,inputFrame.width,inputFrame.height);
      result=detector.detectForVideo(inputFrame,performance.now());
      advice=shotAdvice(result.landmarks?.[0],canvas.width,canvas.height,full);
    }catch{ /* Keep the manual guide if tracking is unavailable. */ }
    finally{result?.close?.();}
  }
  const cue=(full?'Full body':'Waist up')+' · '+(advice||'Ready, hold still');
  if(guide.textContent!==cue)guide.textContent=cue;
  guide.dataset.ready=String(!advice);
}
function setView(mode){
  const idle=mode==='model',still=mode==='photo';
  framingPhoto=mode==='shoot';
  stage.classList.toggle('tallSource',!idle && !framingPhoto && canvas.height>canvas.width);
  stage.classList.toggle('opening',idle);
  stage.classList.toggle('shooting',framingPhoto);
  stage.classList.toggle('frozen',still);
  $('startModes').hidden=!idle;
  $('snapTools').hidden=!framingPhoto;
  $('shotGuide').hidden=!framingPhoto;
  if(framingPhoto){guideAt=-Infinity;$('shotGuide').textContent='';}
  $('stillTools').hidden=!still;
  $('resumeLive').hidden=!(still||framingPhoto) || !detector;
  $('freeze').hidden=mode!=='live';
  $('displayCase').hidden=!idle || !volume;
  $('camera').textContent=idle?'Start camera':still?'Back to looks':fileURL?'Stop video':'Stop camera';
  $('inspect').lastChild.textContent=idle?' Garment only':' View in 3D';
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
  $('photoStart').onclick=()=>startFitting(true);
  $('videoStart').onclick=()=>startFitting(false);
  const menu=$('roomMenu');
  menu.querySelector('.dismiss').onclick=()=>menu.close();
  $('moreOptions').onclick=()=>{
    if(state.busy || starting || !state.current)return;
    $('menuInspect').hidden=!volume || !activeFit()?.look;
    $('menuStudio').href=$('studioLink').href;
    menu.showModal();
  };
  $('menuStudio').onclick=()=>productUI.pass(state.current?.garment.linked);
  for(const [button,action] of [['menuModel','capture'],['menuInspect','inspect'],['menuLogout','logout']]){
    $(button).onclick=()=>{menu.close();$(action).click();};
  }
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
  $('shutter').onclick=()=>shutter(true);
  $('localShot').onclick=()=>shutter(false);
  function shutter(fit){
    if(photoTimer){cancelShutter();return;}
    if(!$('snapDelay').checked){pinFrame(fit);return;}
    $('localShot').disabled=true;
    $('snapNote').textContent=fit?'One photo will be sent for fitting':'This photo stays on your device';
    let count=3;
    $('shutter').textContent='Cancel · '+count;
    photoTimer=setInterval(()=>{
      count--;
      if(count>0)$('shutter').textContent='Cancel · '+count;
      else {cancelShutter();pinFrame(fit);}
    },1000);
  };
  $('resumeLive').onclick=()=>{
    if(state.busy)return;
    cancelShutter();
    if(framingPhoto){setView('live');placement=null;updateInfo();status('');}
    else guidedCamera(false);
  };
  $('retake').onclick=()=>{
    if(state.busy || starting)return;
    if(canvas.classList.contains('unflipped'))$('stillFile').click();
    else guidedCamera(true);
  };
  $('refitPhoto').onclick=()=>{if(photoStill && fittedPhoto())renderSelection(true);};
  $('compare').onclick=()=>{originalPhoto=!originalPhoto;draw();};
  $('savePreview').onclick=savePhoto;
  $('openPhoto').onclick=()=>$('stillFile').click();
  $('stillFile').onchange=e=>{
    const file=e.target.files[0];e.target.value='';
    if(file)openPhoto(file);
  };
}
function cancelShutter(){
  clearInterval(photoTimer);photoTimer=null;
  $('shutter').textContent='Capture & fit';
  $('snapNote').textContent='Capture & fit sends one photo for fitting';
  $('localShot').disabled=false;
}
function closeSource(){
  cancelAnimationFrame(request);
  stream?.getTracks().forEach(t=>{t.onended=null;t.stop();});stream=null;
  if(fileURL){
    video.pause(); video.removeAttribute('src');URL.revokeObjectURL(fileURL);fileURL=null;
  }
  video.srcObject=null;state.lastVideoTime=-1;
}
function pinFrame(fit=false){
  if(!playing()||photoStill||state.busy||starting||video.readyState<2)return;
  const shot=layer(video.videoWidth,video.videoHeight);
  shot.getContext('2d').drawImage(video,0,0);
  showStill(shot,true);
  if(fit)capture();
}
function showStill(shot,mirror){
  cancelShutter();closeSource();
  if(stage.classList.contains?.('focusView'))focusView(false);
  photoFits.clear();originalPhoto=false;
  photoStill=shot;
  setView('photo');
  canvas.classList.add('mirror');
  canvas.classList.toggle('unflipped',!mirror);
  resizeVideo();
  $('fps').textContent='';
  $('camera').disabled=$('capture').disabled=false;
  updateInfo();status('');draw();flash();
}
async function openPhoto(file){
  if((playing() && !photoStill) || starting || state.busy)return;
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
    if(session===cameraSession)status('Choose a readable photo between 200 pixels and 24 megapixels.');
  }finally{bitmap?.close();starting=false;}
}
