// Compare the middle of each reference at the same resolution. Favor clear
// edges and midtones and penalize colors that occur in only one view.
// Pose and product type still need confirmation from the wearer.
function garmentQuality(bytes,size){
  const colors=new Float32Array(64),lum=new Float32Array(size*size);
  let n=0,clipped=0,detail=0;
  for(let i=0;i<lum.length;i++){
    const j=i*4,r=bytes[j],g=bytes[j+1],b=bytes[j+2];
    lum[i]=.299*r+.587*g+.114*b;
    const x=i%size,y=Math.floor(i/size);
    if(x<size*.18 || x>=size*.82 || y<size*.18 || y>=size*.82)continue;
    colors[(r>>6)*16+(g>>6)*4+(b>>6)]++;
    if(lum[i]<5 || lum[i]>250)clipped++;
    n++;
  }
  for(let y=Math.floor(size*.18);y<size*.82;y++){
    for(let x=Math.floor(size*.18);x<size*.82;x++){
      const i=y*size+x;
      detail+=Math.min(65,Math.abs(4*lum[i]-lum[i-1]-lum[i+1]-lum[i-size]-lum[i+size]));
    }
  }
  return {colors:colors.map(v=>v/n),detail:detail/n,clipped:clipped/n};
}
function suggestReference(metrics){
  let best=0,highest=-Infinity;
  for(const [i,view] of metrics.entries()){
    let overlap=0;
    for(const other of metrics){
      if(other===view)continue;
      for(let k=0;k<64;k++)overlap+=Math.min(view.colors[k],other.colors[k]);
    }
    const score=Math.min(1,Math.log1p(view.detail)/3)-.65*view.clipped+
      .55*overlap/Math.max(1,metrics.length-1);
    if(score>highest){best=i;highest=score;}
  }
  return best;
}
async function measureGarment(source){
  const img=new Image();
  img.src=source;
  await img.decode();
  const size=144,c=document.createElement('canvas');
  c.width=c.height=size;
  const ctx=c.getContext('2d');
  ctx.drawImage(img,0,0,size,size);
  return garmentQuality(ctx.getImageData(0,0,size,size).data,size);
}
// Shared by the mirror and the photo studio. Only a product, never a portrait,
// can be passed between views. Retailer text is always inserted as plain text.
const productUI=(()=>{
  const el=id=>document.getElementById(id);
  document.body.insertAdjacentHTML('beforeend',`
    <dialog id="importItem" class="drapeDialog" aria-labelledby="importHeading">
      <button type="button" class="dismiss" aria-label="Cancel">×</button>
      <div class="stepLabel" id="productStep"></div>
      <h2 id="importHeading">Choose a garment</h2>
      <input type="file" id="itemFile" multiple hidden accept="image/jpeg,image/png,image/webp">
      <form id="getProduct">
        <button type="button" id="browseItem" aria-label="Upload product images">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3M12 16V3m-5 5 5-5 5 5"/></svg>
          <strong>Upload product images</strong>
          <span>Add 2–3 photos of the same garment. Include a clear front view.</span>
        </button>
        <label for="itemUrl">Or paste a product or image link</label>
        <div class="urlRow">
          <input id="itemUrl" required type="url" placeholder="https://www.myntra.com/…" maxlength="3000" autocomplete="off">
          <button type="submit" class="primary">Fetch</button>
        </div>
        <button id="useCurrent" type="button" hidden>
          <img alt="" id="currentThumb">
          <span><small>Continue with</small><strong id="currentLabel"></strong></span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
        </button>
      </form>
      <div id="importStatus" role="status"></div>
      <section id="itemPreview" hidden>
        <div class="previewTitle"><strong id="imageCount"></strong><button type="button" id="startOver">Start over</button></div>
        <div id="itemPhotos"></div>
        <p id="referenceHelp"></p>
        <label>Item name<input id="itemName" maxlength="32"></label>
        <div class="itemTypes">
          <label>Garment<select id="itemCategory">
            <option value="tops">Top</option><option value="one-pieces">Dress or kurta</option><option value="bottoms">Bottoms</option>
          </select></label>
          <label>Photo style<select id="itemKind">
            <option value="model">Worn by a model</option><option value="flat-lay">Product only</option>
          </select></label>
        </div>
        <label id="sleeveChoice"><input id="itemShort" type="checkbox"> Short or no sleeves</label>
        <p id="importNote"></p>
        <button type="button" id="applyItem" class="primary">Use this item</button>
      </section>
    </dialog>
    <dialog id="cameraGuide" class="drapeDialog" aria-labelledby="guideHeading">
      <button type="button" class="dismiss" aria-label="Cancel">×</button>
      <div class="stepLabel" id="cameraStep"></div>
      <h2 id="guideHeading">Frame your shot</h2>
      <p id="recommendedView"></p>
      <div id="viewChoices" role="group" aria-label="Camera framing">
        <button id="waistView" aria-pressed="true">
          <svg viewBox="0 0 76 76" aria-hidden="true"><path d="M5 20V5h15m36 0h15v15M5 56v15h15m36 0h15V56"/><circle cx="38" cy="22" r="10"/><path d="M13 64l3-19q1-7 11-8l4-1q7 8 14 0l4 1q10 1 11 8l3 19M24 48v16m28-16v16"/></svg>
          Waist up
        </button>
        <button id="fullView" aria-pressed="false">
          <svg viewBox="0 0 76 76" aria-hidden="true"><path d="M5 20V5h15m36 0h15v15M5 56v15h15m36 0h15V56"/><circle cx="38" cy="13" r="5"/><path d="M23 42l4-18 7-3q4 4 8 0l7 3 4 18M32 28l-3 37h5l4-21 4 21h5l-3-37"/></svg>
          Full body
        </button>
      </div>
      <p id="viewAdvice" role="status"></p>
      <p>Face the light. Keep the camera level and your hands clear of the garment.</p>
      <button type="button" class="primary" id="confirmCamera">Open camera</button>
      <button type="button" id="mediaAlternative" hidden>Upload my photo</button>
    </dialog>`);
  const dialog=el('importItem'),guide=el('cameraGuide'),preview=el('itemPreview');
  let controller,selected,onUse,catalogImage,options={},preparing=false,mirror=false,photos=[],suggested=0;
  for(const d of [dialog,guide]){
    d.querySelector('.dismiss').onclick=()=>d.close();
  }
  const message=text=>{el('importStatus').textContent=text;};
  const actionLabel=()=>options.mode?'Continue to camera':'Use this item';
  function reset(){
    photos=[];selected=null;catalogImage=null;
    preview.hidden=true;el('getProduct').hidden=false;
    el('itemPhotos').replaceChildren();
    el('getProduct').reset();
    el('itemFile').value='';
    el('applyItem').textContent=actionLabel();
    el('importHeading').textContent='Choose a garment';
    message('');
  }
  function fetching(active){
    for(const node of el('getProduct').elements)node.disabled=active;
    preview.inert=active;
    dialog.setAttribute('aria-busy',String(active));
  }
  function choose(callback,live=false,config={}){
    if(dialog.open || preparing)return;
    mirror=live;
    onUse=callback;
    options=config;
    el('productStep').textContent=options.mode?(options.mode==='video'?'Live video':'Photo')+'  /  1 of 2':'New look';
    el('useCurrent').hidden=!options.current;
    if(options.current){
      el('currentThumb').src=options.current.src;
      el('currentLabel').textContent=options.current.name;
    }
    reset();
    fetching(false);
    dialog.showModal();
    dialog.scrollTop=0;
  }
  dialog.oncancel=e=>{if(preparing)e.preventDefault();};
  dialog.onclose=()=>{
    controller?.abort();controller=null;
    reset();
    el('currentThumb').removeAttribute('src');
    options={};
  };
  el('useCurrent').onclick=()=>{
    const next=options.next;
    dialog.close();
    next?.();
  };
  el('startOver').onclick=()=>{reset();el('browseItem').focus();};
  function updateSleeve(){
    el('sleeveChoice').hidden=el('itemCategory').value==='bottoms';
  }
  el('itemCategory').onchange=updateSleeve;
  function pick(i){
    selected=photos[i].image;
    const tiles=el('itemPhotos').querySelectorAll('.refPhoto');
    tiles.forEach((b,j)=>b.setAttribute('aria-pressed',String(j===i)));
    el('referenceHelp').textContent=photos.length===1?
      'Add another view to compare, or continue with this photo.':
      'We compared sharpness, lighting and color. Choose the clearest front view. Only the selected photo is used for fitting.';
  }
  function gallery(){
    const list=el('itemPhotos');
    list.replaceChildren();
    suggested=suggestReference(photos.map(p=>p.metric));
    el('imageCount').textContent=photos.length+' of 3 images';
    for(const [i,photo] of photos.entries()){
      const tile=document.createElement('div'),b=document.createElement('button'),img=new Image();
      b.type='button';b.className='refPhoto';
      img.src=photo.image;img.alt='Product photo '+(i+1);
      b.append(img);
      b.onclick=()=>pick(i);
      if(suggested===i && photos.length>1){
        const label=document.createElement('span');
        label.textContent='Suggested';b.append(label);
      }
      const remove=document.createElement('button');
      remove.type='button';remove.className='removePhoto';
      remove.textContent='×';remove.setAttribute('aria-label','Remove product photo '+(i+1));
      remove.onclick=()=>{
        photos.splice(i,1);
        message('');
        if(photos.length)gallery();else reset();
      };
      tile.append(b,remove);list.append(tile);
    }
    if(photos.length<3){
      const more=document.createElement('button');
      more.type='button';more.className='addView';more.textContent='+ Add view';
      more.onclick=()=>el('itemFile').click();
      list.append(more);
    }
    pick(suggested);
  }
  function show(product,upload){
    if(product){
      const {name,cached}=product;
      if(cached)catalogImage=product.images[0];
      el('itemName').value=name.split(/\s+[|–]\s+/)[0].slice(0,32).trim();
      const hint=(name+' '+(upload?'':el('itemUrl').value)).toLowerCase();
      el('itemCategory').value=/dress|kurta|gown|jumpsuit|anarkali/.test(hint)?'one-pieces':
        /pant|jean|trouser|skirt|legging|shorts\b/.test(hint)?'bottoms':'tops';
      el('itemShort').checked=!cached && !/(?:full|long).?sleeve/.test(hint) &&
        /short.?sleeve|sleeveless|t-?shirt|tank.top/.test(hint);
      updateSleeve();
      el('itemKind').value=upload?'flat-lay':'model';
      el('importNote').textContent=cached?'Using the saved Myntra catalog image.':
        mirror?'We’ll prepare this garment on the model first.':'Check the photo style before continuing.';
    }
    el('getProduct').hidden=true;
    el('importHeading').textContent='Check the garment';
    preview.hidden=false;
    gallery();
    dialog.scrollTop=0;
  }
  async function uploadPhoto(file){
    if(!['image/jpeg','image/webp','image/png'].includes(file.type) || file.size>10485760)
      throw Error('Choose a JPG, PNG or WebP up to 10 MB.');
    const bitmap=await createImageBitmap(file);
    try{
      const {width,height}=bitmap;
      if(Math.min(width,height)<200||width*height>24000000)throw Error('Use a photo at least 200 pixels on each side and up to 24 megapixels.');
      const ratio=Math.min(1,1080/width,1280/height);
      const c=document.createElement('canvas');
      c.width=Math.round(width*ratio);c.height=Math.round(height*ratio);
      const ctx=c.getContext('2d',{alpha:false});
      ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);
      ctx.drawImage(bitmap,0,0,c.width,c.height);
      return {name:file.name.replace(/\.[^.]+$/,''),images:[c.toDataURL('image/jpeg',.93)]};
    }finally{bitmap.close();}
  }
  async function retrieve(files){
    if(preparing || dialog.getAttribute('aria-busy')==='true')return;
    if(files && files.length+photos.length>3){
      message('Choose up to three photos per garment. You can remove a photo to make room.');
      return;
    }
    fetching(true);
    const active=controller=new AbortController();
    message(files?'Checking product images…':'Finding product images…');
    try{
      let product;
      if(files){
        product={name:'',images:[]};
        for(const file of files){
          if(active.signal.aborted)return;
          const decoded=await uploadPhoto(file);
          if(!product.name)product.name=decoded.name;
          product.images.push(decoded.images[0]);
        }
      }else{
        const url=el('itemUrl').value.trim();
        if(!/^https:\/\//i.test(url))throw Error('Use a public link starting with https://');
        const r=await fetch('/api/product',{method:'POST',signal:active.signal,
          headers:{'Content-Type':'application/json','X-Fitting':'1'},body:JSON.stringify({url})});
        if(r.status===401){location.replace('/login');return;}
        if(!r.ok)throw Error((await r.json().catch(()=>null))?.error||'Could not fetch the item. Choose a product photo instead.');
        product=await r.json();
      }
      const extra=[];
      for(const image of product.images.slice(0,3)){
        if(active.signal.aborted)return;
        if([...photos,...extra].some(p=>p.image===image))continue;
        extra.push({image,metric:await measureGarment(image)});
      }
      if(active.signal.aborted)return;
      if(!extra.length)throw Error('This image is already selected. Choose a different view.');
      const first=photos.length===0;
      photos.push(...extra);
      message(extra.length<product.images.length?'Duplicate images were skipped.':'');
      show(first?product:null,!!files);
    }catch(e){
      if(!active.signal.aborted)message(e.name==='Error'?e.message:'Could not open the item. Try another link or photo.');
    }finally{if(!active.signal.aborted)fetching(false);}
  }
  el('getProduct').onsubmit=e=>{e.preventDefault();retrieve();};
  el('browseItem').onclick=()=>el('itemFile').click();
  el('itemFile').onchange=e=>{
    const files=Array.from(e.target.files);e.target.value='';
    if(files.length)retrieve(files);
  };
  el('applyItem').onclick=async()=>{
    if(!selected || preparing)return;
    const product={image:selected,name:el('itemName').value.trim()||'My item',
      category:el('itemCategory').value,kind:el('itemKind').value,
      short:!el('sleeveChoice').hidden && el('itemShort').checked};
    preparing=true;
    fetching(true);
    dialog.querySelector('.dismiss').disabled=true;
    el('applyItem').textContent=mirror?'Preparing garment…':'Adding…';
    message(mirror?'Preparing your look on the model…':'');
    try{
      const saved=catalogImage===selected && product.category==='tops' && product.kind==='model' &&
        !product.short && product.name==='Roadster black polo';
      await onUse(product,saved?'roadster':null);
      const next=options.next;
      dialog.close();
      next?.();
    }catch(e){
      message(e.name==='Error'?e.message:'Could not prepare this item. Try a different photo.');
      el('importStatus').scrollIntoView({block:'nearest'});
    }finally{
      preparing=false;fetching(false);
      dialog.querySelector('.dismiss').disabled=false;
      el('applyItem').textContent=actionLabel();
    }
  };
  function frameCamera(garment,callback,{mode,upload}={}){
    const video=mode==='video';
    el('cameraStep').textContent=mode?(video?'Live video':'Photo')+'  /  2 of 2':'Camera';
    el('guideHeading').textContent=video?'Set up live video':'Take your photo';
    el('confirmCamera').textContent=video?'Start live video':'Open camera';
    el('mediaAlternative').hidden=!upload;
    el('mediaAlternative').textContent=video?'Choose a video':'Upload my photo';
    el('mediaAlternative').onclick=()=>{guide.close();upload?.();};
    const top=garment.category==='tops';
    el('recommendedView').textContent=garment.name+' · '+(top?'Waist up works best for tops.':'Show your whole outfit from head to shoes.');
    el('waistView').hidden=!top;
    let choice;
    function select(full){
      choice=full?'full':'waist';
      el('waistView').setAttribute('aria-pressed',String(!full));
      el('fullView').setAttribute('aria-pressed',String(full));
      el('viewAdvice').textContent=full?'Step back until your head, hands and both shoes fit inside the frame.':
        'Center your face and keep both shoulders, sleeves and waist in view.';
    }
    select(!top);
    el('waistView').onclick=()=>select(false);
    el('fullView').onclick=()=>select(true);
    el('confirmCamera').onclick=()=>{
      guide.close();
      callback(choice,el('viewAdvice').textContent);
    };
    guide.showModal();
  }
  // Pass only the selected garment on same-tab navigation, never the camera
  // image, retailer URL or fit. Consume once and expire interrupted transfers.
  function pass(product){
    try{
      sessionStorage.removeItem('drape-item');
      if(product)sessionStorage.setItem('drape-item',JSON.stringify({product,time:Date.now()}));
    }catch{ /* A disabled storage API still allows independent imports. */ }
  }
  function receive(){
    try{
      const raw=sessionStorage.getItem('drape-item');
      sessionStorage.removeItem('drape-item');
      if(!raw || new URLSearchParams(location.search).get('demo')!=='linked')return;
      const {product,time}=JSON.parse(raw);
      if(Date.now()-time<30000 && product.image.startsWith('data:image/jpeg;base64,'))return product;
    }catch{ /* Reimport if a transfer expired. */ }
  }
  return {choose,frameCamera,pass,receive,open:()=>dialog.open||guide.open};
})();
