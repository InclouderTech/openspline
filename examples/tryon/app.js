'use strict';
const $=id=>document.getElementById(id);
const names={dress:'Teal Anarkali',rose:'Ruby Bandhani',indigo:'Indigo floral',top:'Embroidered blouse',pants:'Wide-leg trousers',custom:'Your garment'};
const chosen=(el,value)=>el.setAttribute('aria-pressed',String(value));
const message=s=>$('status').textContent=s;
const post=(path,body)=>fetch(path,{method:'POST',body,headers:{'X-Fitting':'1'}});
names.kurta='Embroidered kurta'; names.polo='Forest polo';names.roadster='Roadster black polo';
let retail=null,imported=null;
const mirrorLink=document.querySelector('a[href^="/mirror/"]');
mirrorLink.onclick=()=>productUI.pass(imported);
let male=new URLSearchParams(location.search).get('collection')==='men';
let demoPerson='/looks/person.jpg';
let item='dress',personFile,garmentFile,personURL,garmentURL,generated,busy=false;
function release(url){if(url)URL.revokeObjectURL(url);}
function bundled(){return !personFile&&item!=='custom';}
function result(){return bundled()?'/looks/'+item+'-result.jpg':generated;}
function display(after){
 const use=after&&!!result();
 const url=use?result():(personURL||demoPerson);
 $('view').src=url;
 $('view').alt=use?'Full-body preview of '+names[item]:'Original full-body photo';
 $('caption').textContent=use?names[item]:(personURL?'Your photo':'Sample model');
 $('source').textContent=use?'AI preview':'Original';
 $('download').href=url;$('download').download='drape-'+(use?item:'original')+(use?'.jpg':personFile?.type==='image/png'?'.png':personFile?.type==='image/webp'?'.webp':'.jpg');
 chosen($('before'),!use);chosen($('after'),use);
 $('after').disabled=!result();
}
function refresh(){
 release(generated);generated=null;
 demoPerson=male?'/looks/man.jpg':'/looks/person.jpg';
 chosen($('women'),!male);chosen($('men'),male);
 mirrorLink.href='/mirror/?collection='+(male?'men':'women')+(imported?'&demo=linked':item==='roadster'?'&demo=roadster':'');
 $('productLink').hidden=item!=='roadster';
 for(const el of document.querySelectorAll('.piece')){
  el.hidden=el.dataset.key==='roadster'?(!male||!retail):male!==['polo','kurta'].includes(el.dataset.key);
 }
 document.querySelector('.rack').classList.toggle('mens',male);
 $('portrait').src=personURL||demoPerson;
 $('photoName').textContent=personURL?'Your photo':'Sample model';
 $('useSample').hidden=!personURL;
 for(const el of document.querySelectorAll('.piece'))chosen(el,item===el.dataset.key);
 $('custom').hidden=item!=='custom';
 if(garmentURL)$('garment').src=garmentURL;
 $('action').textContent=bundled()?'Try on my photo':'Generate try-on';
 message('');display(bundled());
}
function showResult(){
 display(true);
 if(innerWidth<=800)$('view').scrollIntoView({behavior:'smooth',block:'center'});
}
function usePerson(file){
 release(personURL);personFile=file;personURL=file?URL.createObjectURL(file):null;refresh();
}
function usePiece(key,file=null,product=null){
 imported=product;
 names.custom=product?.name||"Your garment";
 release(garmentURL);garmentFile=file;garmentURL=file?URL.createObjectURL(file):null;
 item=key;refresh();
 if(bundled())showResult();
}
async function readFile(el,apply){
 const file=el.files[0];el.value='';if(!file)return;
 if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>10485760){
   message('Please choose a JPG, PNG or WebP up to 10 MB.');return;
 }
 try{
  const test=await createImageBitmap(file);
  const ok=Math.min(test.width,test.height)>=200&&test.width*test.height<=24000000;
  test.close();if(!ok)throw Error();
  apply(file);
 }catch{message('Choose a readable photo at least 200 pixels wide and no larger than 24 megapixels.');}
}
$('uploadPerson').onclick=()=>$('personFile').click();
$('personFile').onchange=e=>readFile(e.target,usePerson);
function chooseImported(product){
 const bytes=Uint8Array.from(atob(product.image.split(',')[1]),c=>c.charCodeAt(0));
 $('category').value=product.category;
 $('kind').value=product.kind;
 usePiece('custom',new Blob([bytes],{type:'image/jpeg'}),product);
}
$('addProduct').onclick=()=>{if(!busy)productUI.choose(chooseImported,false,{mode:personFile?'':'photo',next:()=>{if(!personFile)$('take').click();}});};
$('category').onchange=$('kind').onchange=()=>{
 if(imported)Object.assign(imported,{category:$('category').value,kind:$('kind').value});
 refresh();
};
$('before').onclick=()=>display(false);$('after').onclick=()=>display(true);
$('useSample').onclick=()=>usePerson(null);
document.querySelectorAll('.piece').forEach(el=>el.onclick=()=>usePiece(el.dataset.key));
$('guide').onclick=()=>$('tips').showModal();
document.querySelectorAll('dialog .close').forEach(el=>el.onclick=()=>el.closest('dialog').close());
$('reset').onclick=()=>{
 if(busy)return;
 $('category').value='one-pieces';$('kind').value='flat-lay';
 usePerson(null);usePiece(male?'kurta':'dress');
};
$('logout').onclick=async()=>{
 try{
  const r=await post('/logout','');if(!r.ok)throw Error();
  location.replace('/login');
 }catch{message('Could not sign out. Please retry.');}
};
async function generate(){
 if(busy)return;
 if(bundled()){$('personFile').click();return;}
 const body=new FormData();
 if(male)body.set('model','man');
 if(personFile)body.set('person',personFile,'person');
 if(garmentFile){
  body.set('garment',garmentFile,'garment');
  if(imported?.short)body.set('sleeve','short');
  body.set('category',$('category').value);body.set('kind',$('kind').value);
 }else body.set('preset',item);
 message('');busy=true;
 for(const k of ['controls','reset','logout'])$(k).disabled=true;
 $('veil').hidden=false;
 if(innerWidth<=800)$('view').scrollIntoView({behavior:'smooth',block:'center'});
 const start=performance.now();
 $('seconds').textContent='Preparing photos';
 const tick=setInterval(()=>{$('seconds').textContent=Math.floor((performance.now()-start)/1000)+' seconds';},1000);
 try{
  const r=await post('/fit',body);
  if(r.status===401){location.replace('/login?next=%2F%3Fmode%3Dphoto');return;}
  if(!r.ok){
   const problems={409:'Another look is rendering. Please retry in a moment.',413:'Choose a smaller photo.',422:'Use a clear full-length portrait and a front view of the garment.'};
   message(problems[r.status]||'Could not generate a look. Please try a different photo.');return;
  }
  const data=await r.blob();if(data.type!=='image/jpeg')throw Error();
  release(generated);generated=URL.createObjectURL(data);showResult();
  $('action').textContent='Generate another version';
 }catch{message('The connection was interrupted. Please try again.');}
 finally{
  busy=false;clearInterval(tick);$('veil').hidden=true;
  for(const k of ['controls','reset','logout'])$(k).disabled=false;
 }
}
$('generate').onclick=generate;
let camera,interval;
function stopCamera(){
 clearInterval(interval);$('count').textContent='';
 camera?.getTracks().forEach(t=>t.stop());camera=null;$('cameraView').srcObject=null;
}
$('booth').onclose=stopCamera;
$('take').onclick=()=>{
 const category=item==='custom'?$('category').value:item==='pants'?'bottoms':
   ['top','polo','roadster'].includes(item)?'tops':'one-pieces';
 productUI.frameCamera({category,name:names[item]},startCamera,{mode:'photo',upload:()=>$('personFile').click()});
};
async function startCamera(choice,advice){
 $('shotAdvice').textContent=advice;
 $('cameraError').textContent='';$('snap').disabled=$('timer').disabled=true;
 $('booth').showModal();
 try{
  const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'user',width:{ideal:1920},height:{ideal:1080}},audio:false});
  if(!$('booth').open){stream.getTracks().forEach(t=>t.stop());return;}
  camera=stream;$('cameraView').srcObject=stream;
  await $('cameraView').play();
  $('snap').disabled=$('timer').disabled=false;
 }catch{$('cameraError').textContent='Allow camera access or use Upload to choose a photo.';stopCamera();}
};
function capture(){
 const video=$('cameraView'),canvas=document.createElement('canvas');
 if(!camera||!video.videoWidth)return;
 canvas.width=video.videoWidth;canvas.height=video.videoHeight;
 canvas.getContext('2d').drawImage(video,0,0);
 $('booth').close();stopCamera();
 canvas.toBlob(b=>{if(b)usePerson(b);},'image/jpeg',.95);
}
$('snap').onclick=capture;$('timer').onclick=()=>{
 $('timer').disabled=true;
 let left=10;$('count').textContent=left;
 interval=setInterval(()=>{if(--left<=0)capture();else $('count').textContent=left;},1000);
};
window.addEventListener('pagehide',stopCamera);
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
$('women').onclick=()=>{male=false;usePiece('dress');};
$('men').onclick=()=>{male=true;usePiece('kurta');};
const requestedPiece=new URLSearchParams(location.search).get('demo');
if(male)item='kurta';
if(requestedPiece &&
   [...document.querySelectorAll('.piece')].some(el=>el.dataset.key===requestedPiece) &&
   requestedPiece!=='roadster' && male===['kurta','polo'].includes(requestedPiece))item=requestedPiece;
refresh();
const incoming=productUI.receive();
if(incoming)chooseImported(incoming);
fetch('/api/catalog').then(r=>r.json()).then(items=>{
 const g=items.find(p=>p.id==='roadster' && p.product);
 if(!g)return;
 retail=g.product;
 $('retailThumb').src=g.image;
 $('productLink').href=retail.url;
 $('retailThumb').closest('button').hidden=!male;
 if(male && item==='kurta' && !personFile && !busy &&
    new URLSearchParams(location.search).get('demo')==='roadster')usePiece('roadster');
}).catch(()=>{ /* Bundled looks remain available without a retail catalog. */ });
