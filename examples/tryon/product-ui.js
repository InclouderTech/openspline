// Shared by the mirror and the photo studio. Only a product, never a portrait,
// can be passed between views. Retailer text is always inserted as plain text.
const productUI=(()=>{
  const el=id=>document.getElementById(id);
  document.body.insertAdjacentHTML('beforeend',`
    <dialog id="importItem" class="drapeDialog" aria-labelledby="importHeading">
      <button type="button" class="dismiss" aria-label="Cancel">×</button>
      <h2 id="importHeading">Add a product</h2>
      <form id="getProduct">
        <label for="itemUrl">Product page or image link</label>
        <div class="urlRow">
          <input id="itemUrl" required type="url" placeholder="https://…" maxlength="3000" autocomplete="off" autofocus>
          <button type="submit" class="primary">Fetch</button>
        </div>
        <p>Paste a public HTTPS link or <button type="button" id="browseItem">choose a product photo</button>.</p>
        <input type="file" id="itemFile" hidden accept="image/jpeg,image/png,image/webp">
      </form>
      <div id="importStatus" role="status"></div>
      <section id="itemPreview" hidden>
        <label>Choose a clear front view</label>
        <div id="itemPhotos"></div>
        <label>Item name<input id="itemName" maxlength="32"></label>
        <div class="itemTypes">
          <label>Where to fit<select id="itemCategory">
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
      <button type="button" class="primary" id="confirmCamera">Start camera</button>
    </dialog>`);
  const dialog=el('importItem'),guide=el('cameraGuide'),preview=el('itemPreview');
  let controller,selected,onUse,preparing=false,mirror=false;
  for(const d of [dialog,guide]){
    d.querySelector('.dismiss').onclick=()=>d.close();
  }
  const message=text=>{el('importStatus').textContent=text;};
  function reset(){
    selected=null;
    preview.hidden=true;
    el('itemPhotos').replaceChildren();
    message('');
  }
  function fetching(active){
    for(const node of el('getProduct').elements)node.disabled=active;
    el('getProduct').setAttribute('aria-busy',String(active));
  }
  function choose(callback,live=false){
    if(dialog.open || preparing)return;
    mirror=live;
    onUse=callback;
    el('getProduct').reset();
    reset();
    fetching(false);
    dialog.showModal();
    dialog.scrollTop=0;
  }
  dialog.oncancel=e=>{if(preparing)e.preventDefault();};
  dialog.onclose=()=>{controller?.abort();controller=null;reset();};
  el('itemUrl').oninput=reset;
  function updateSleeve(){
    el('sleeveChoice').hidden=el('itemCategory').value==='bottoms';
  }
  el('itemCategory').onchange=updateSleeve;
  function show({images,name,cached},upload){
    const title=name.split(/\s+[|–]\s+/)[0].slice(0,32).trim();
    el('itemName').value=title;
    const hint=(name+' '+el('itemUrl').value).toLowerCase();
    el('itemCategory').value=/dress|kurta|gown|jumpsuit|anarkali/.test(hint)?'one-pieces':
      /pant|jean|trouser|skirt|legging|shorts\b/.test(hint)?'bottoms':'tops';
    el('itemShort').checked=/short.sleeve|sleeveless|t.?shirt|polo|tank.top/.test(hint);
    updateSleeve();
    el('itemKind').value=upload?'flat-lay':'model';
    for(const [i,source] of images.entries()){
      const b=document.createElement('button'),img=new Image();
      b.type='button';
      img.src=source;img.alt='Product photo '+(i+1);
      b.append(img);
      b.onclick=()=>{
        selected=source;
        for(const other of el('itemPhotos').children)other.setAttribute('aria-pressed',String(other===b));
      };
      el('itemPhotos').append(b);
      if(i===0)b.click();
    }
    message(cached?'Using the saved Myntra catalog photo.':'');
    el('importNote').textContent=mirror?
      'AWS fits the sample model first. This replaces your previous import for photos and live video.':
      'Select the item, then generate a try-on with your photo or the sample model.';
    preview.hidden=false;
    el('itemUrl').blur();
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
  async function retrieve(file){
    reset();fetching(true);
    const active=controller=new AbortController();
    message(file?'Opening photo…':'Looking for product photos…');
    try{
      let product;
      if(file)product=await uploadPhoto(file);
      else{
        const url=el('itemUrl').value.trim();
        if(!/^https:\/\//i.test(url))throw Error('Use a public link starting with https://');
        const r=await fetch('/api/product',{method:'POST',signal:active.signal,
          headers:{'Content-Type':'application/json','X-Fitting':'1'},body:JSON.stringify({url})});
        if(r.status===401){location.replace('/login');return;}
        if(!r.ok)throw Error((await r.json().catch(()=>null))?.error||'Could not fetch the item. Choose a product photo instead.');
        product=await r.json();
      }
      if(!active.signal.aborted)show(product,!!file);
    }catch(e){
      if(!active.signal.aborted)message(e.name==='Error'?e.message:'Could not open the item. Try another link or photo.');
    }finally{if(!active.signal.aborted)fetching(false);}
  }
  el('getProduct').onsubmit=e=>{e.preventDefault();retrieve();};
  el('browseItem').onclick=()=>el('itemFile').click();
  el('itemFile').onchange=e=>{
    const file=e.target.files[0];e.target.value='';
    if(file)retrieve(file);
  };
  el('applyItem').onclick=async()=>{
    if(!selected || preparing)return;
    const product={image:selected,name:el('itemName').value.trim()||'My item',
      category:el('itemCategory').value,kind:el('itemKind').value,
      short:!el('sleeveChoice').hidden && el('itemShort').checked};
    preparing=true;
    fetching(true);
    preview.inert=true;
    dialog.querySelector('.dismiss').disabled=true;
    el('applyItem').textContent=mirror?'Fitting on AWS…':'Adding…';
    message(mirror?'Preparing your look on the sample model…':'');
    try{
      await onUse(product);
      dialog.close();
    }catch(e){
      message(e.name==='Error'?e.message:'Could not prepare this item. Try a different photo.');
      el('importStatus').scrollIntoView({block:'nearest'});
    }
    finally{
      preparing=false;fetching(false);preview.inert=false;
      dialog.querySelector('.dismiss').disabled=false;
      el('applyItem').textContent='Use this item';
    }
  };
  function frameCamera(garment,callback){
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
