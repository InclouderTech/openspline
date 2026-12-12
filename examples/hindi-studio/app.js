import {LiveCall} from './call.js';
const $ = id => document.getElementById(id);
const show = (id, visible) => { $(id).hidden = !visible; };
let state = {}, face = 'asha', rendering = false, videoURL, audioURL, polling = false;
let live = true;
const names = {asha:'Asha', maya:'Maya'};
const namesHi = {asha:'आशा', maya:'माया'};
const params = new URLSearchParams(location.search);
const requestedFace = ['asha','maya'].includes(params.get('call')) ? params.get('call') : null;
const quickVoice = params.get('mode') === 'voice';
const quickPro = params.get('mode') === 'pro';
const stages = {
  off:'GPU offline', launching:'Starting GPU…', booting:'Booting AWS…',
  installing:'Installing OpenSpline…', downloading:'Loading Pro weights…',
  loading:'Warming up the GPU…', ready:'Pro is ready', complete:'Pro is ready', streaming:'Pro live',
  error:'Last render failed · ready to retry', rendering:'Rendering…', failed:'GPU launch failed'
};
async function api(path, body) {
  const opt = body === undefined ? {} : {method:'POST', headers:{
    'Content-Type':'application/json','X-Studio':'1'},body:JSON.stringify(body)};
  const response = await fetch('/api/'+path,opt);
  if (!response.ok) {
    const detail = (await response.json().catch(()=>({}))).detail;
    if(response.status===401 && state.user) await refresh();
    throw new Error(detail || 'Request failed. Please retry.');
  }
  return path === 'speak' ? response.blob() : response.json();
}
function clearMedia(){
  for (const id of ['player','audio']) {
    $(id).pause(); $(id).removeAttribute('src'); $(id).load(); show(id,false);
  }
  if(videoURL) URL.revokeObjectURL(videoURL);
  if(audioURL) URL.revokeObjectURL(audioURL);
  videoURL=audioURL=null;
  show('badge',true);show('portrait',true);show('download',false);
  show('proCanvas',false);
  $('download').removeAttribute('href');
}
function count(){$('count').textContent = $('script').value.length + ' / 360';}
function selectFace(name){
  clearMedia();
  $('script').value = $('script').value.replace('मैं '+namesHi[face]+' हूँ','मैं '+namesHi[name]+' हूँ');
  face=name; count();
  $('portrait').src = '/assets/'+name+'.png';
  $('badge').textContent = names[face]+' · Hindi';
  $('title').textContent = live ? 'Talk to '+names[face] : 'Give '+names[face]+' a voice';
  if(live) call.reset();
  document.querySelectorAll('.face').forEach(b=>b.classList.toggle('selected',b.dataset.face===name));
}
function hints(){
  call.hints();
  $('providerHint').textContent = $('provider').value==='preview' ?
    'Preview sends your text to Microsoft Edge for Hindi speech.' :
    'Pipecat sends your text to Cartesia. Your voice plan applies.';
}
function draw(){
  const s=state;
  const gpuStage=s.worker&&s.stage==='off'?'booting':s.stage;
  const ready=['ready','complete','error'].includes(s.stage);
  const starting = s.worker || s.stage === 'launching';
  const blocked = rendering || !!s.busy || call.active;
  $('status').textContent = s.busy==='speech' ? 'Generating speech…' :
    s.stage==='rendering' && s.total ? 'Rendering · '+s.block+' of '+s.total+' blocks' :
    s.busy==='render' ? 'Preparing portrait…' : stages[gpuStage] || 'Connecting…';
  const pro = $('callMode').value==='pro';
  const timer = 'AWS Mumbai · '+(s.gpu_type || (live && pro?'g6e.2xlarge':'g5.2xlarge')) +
    (s.worker ? ' · ≤ '+Math.ceil(s.remaining/60)+' min left' : '');
  $('timer').textContent = timer;
  $('render').textContent = !starting ? 'Start AWS Pro →' : (blocked ? 'Working…' : ready ? 'Generate video →' : 'Starting Pro…');
  $('render').disabled = blocked || (starting && !ready);
  show('stop',s.worker);
  ['stop','listen','mic','provider','script','size','seed','settings','keyStatus','logout','sample'].forEach(id=>$(id).disabled=blocked);
  show('sample',s.sample&&!live);
  show('gpuWarning',s.worker||pro);
  show('stopLive',s.worker&&!call.active);
  $('stopLive').disabled=blocked;
  const incompatible=pro && s.worker && !s.live_pro;
  $('proStatus').textContent = (incompatible?'Stop the export GPU to switch to live.':
    (stages[gpuStage] || 'Connecting…'))+' · '+timer;
  $('exportTab').disabled=$('liveTab').disabled=call.active || rendering;
  const canCall=s.live_pro && (ready || s.stage==='streaming');
  $('startCall').textContent = !pro ? 'Start call →' : !starting ? 'Start AWS Pro →' :
    incompatible ? 'Stop export GPU first' : canCall ? 'Start AWS Pro call →' : 'Starting AWS Pro…';
  $('startCall').disabled=blocked || (pro && starting && !canCall);
  document.querySelectorAll('.face').forEach(el=>el.disabled=blocked);
  $('keyStatus').textContent=s.saved ? 'Key saved ✓' : s.configured ? 'Key configured' : 'Add key';
  if(s.notice) $('studioError').textContent=s.notice;
}
async function refresh(){
  const prev=state.user;
  state=await api('state');
  show('initial',false);
  show('auth',!state.user);show('studio',!!state.user);show('account',!!state.user);
  if(!state.user){
    if(prev){
      call.end();clearMedia();$('vault').close();$('keys').reset();$('script').value=$('script').defaultValue;
      selectFace('asha');$('studioError').textContent='';
    }
    $('greeting').textContent=state.setup?'Set up your studio':'Welcome back';
    $('intro').textContent=state.setup?'Create the owner account for this computer.':'Sign in to start a live Hindi conversation.';
    if(requestedFace && !state.setup){
      $('intro').textContent='Sign in to talk to '+names[requestedFace]+' in Hindi. Your microphone stays off until you start the call.';
      if(requestedFace==='maya'){
        const preview=document.querySelector('#auth .scene img');
        preview.onload=()=>{
          preview.alt='Maya, a fictional Indian avatar';
          document.querySelector('#auth .caption b').textContent='नमस्ते, मैं माया हूँ।';
          document.querySelector('#auth .caption span').textContent='Maya   /   Hindi · India';
        };
        preview.onerror=()=>{preview.onload=preview.onerror=null;preview.src='/assets/asha.png';};
        preview.src='/assets/maya.png';
      }
    }
    $('submitLogin').textContent=state.setup?'Create account →':'Sign in →';
    $('password').autocomplete=state.setup?'new-password':'current-password';
    return;
  }
  if(!prev){
    $('provider').value=(state.saved||state.configured)?'cartesia':'preview';
    $('callInput').value=$('provider').value==='preview'?'keyboard':'mic';
    hints();count();show('maya',state.faces.includes('maya'));
    if(state.faces.includes('maya'))$('maya').querySelector('img').src='/assets/maya.png';
    if(!requestedFace && state.live_pro){
      $('provider').value='aws';
      $('callInput').value='mic';
      $('callMode').value='pro';
      toggleMode(true);
    }
    if(requestedFace){
      $('provider').value=quickVoice||quickPro||!(state.saved||state.configured)?'aws':'cartesia';
      $('callInput').value='mic';
      $('callMode').value=quickVoice?'voice':quickPro?'pro':'avatar';
      toggleMode(true);
      if(state.faces.includes(requestedFace))selectFace(requestedFace);
      else $('studioError').textContent='This portrait is unavailable. Select another avatar.';
    }
  }
  draw();
}
$('login').onsubmit=async e=>{
  e.preventDefault();$('submitLogin').disabled=true;$('authError').textContent='';
  try{
    await api('account/'+(state.setup?'register':'login'),{username:$('username').value,password:$('password').value});
    $('login').reset();await refresh();
  }catch(err){$('authError').textContent=err.message;await refresh();}
  finally{$('password').value='';$('submitLogin').disabled=false;}
};
$('logout').onclick=async()=>{await api('logout',{});await refresh();};
function settings(){
  $('keys').reset();$('voiceError').textContent='';
  $('voice').value=state.voice;show('remove',state.saved);
  $('vaultNote').textContent=state.saved?'A key is saved. Leave the key blank to keep it.':'Add a Cartesia key for Hindi speech.';
  $('vault').showModal();
}
$('settings').onclick=$('keyStatus').onclick=settings;
$('vault').onclose=()=>{$('keys').reset();};
$('close').onclick=()=>$('vault').close();
async function save(remove){
  try{
    const secret=$('key').value.trim();
    if(!remove&&!secret&&!state.saved&&!state.configured)throw new Error('Enter a Cartesia key.');
    await api('voice',{secret:secret||null,voice:$('voice').value.trim(),remove});
    $('vault').close();await refresh();
    $('provider').value=(state.saved||state.configured)?'cartesia':'preview';
    $('callInput').value=$('provider').value==='preview'?'keyboard':'mic';hints();
  }catch(err){$('voiceError').textContent=err.message;}
}
$('keys').onsubmit=e=>{e.preventDefault();save(false);};
$('remove').onclick=()=>{if(confirm('Remove your saved Cartesia key and voice ID?'))save(true);};
$('script').oninput=count;
$('provider').onchange=()=>{$('callInput').value=$('provider').value==='preview'?'keyboard':'mic';hints();};
document.querySelectorAll('.face').forEach(el=>el.onclick=()=>selectFace(el.dataset.face));
async function worker(action){
  $('studioError').textContent='';
  $('render').disabled=$('stop').disabled=$('stopLive').disabled=$('startCall').disabled=true;
  try{await api('worker/'+action,{});}
  catch(e){$('studioError').textContent=e.message;}
  await refresh();
}
async function speak(audio){
  if($('provider').value==='cartesia'&&!state.saved&&!state.configured){settings();return;}
  if(!$('script').value.trim()){$('script').focus();return;}
  $('studioError').textContent='';rendering=true;clearMedia();draw();
  try{
    const blob=await api('speak',{face,provider:$('provider').value,text:$('script').value,
      size:+$('size').value,seed:+$('seed').value,audio_only:audio});
    if(!state.user)return;
    const media=$(audio?'audio':'player');
    if(audio){
      media.src=audioURL=URL.createObjectURL(blob);
    }else{
      media.src=videoURL=URL.createObjectURL(blob);
      $('download').href=videoURL;$('download').download=face+'-hindi-pro.mp4';
      show('download',true);show('portrait',false);show('badge',false);
    }
    media.hidden=false; await media.play().catch(()=>{});
  }catch(err){$('studioError').textContent=err.message;}
  finally{rendering=false;await refresh();}
}
$('listen').onclick=()=>speak(true);
$('sample').onclick=async()=>{
  selectFace('asha'); $('player').src='/api/sample';
  show('portrait',false);show('badge',false);show('player',true);
  await $('player').play().catch(()=>{});
};
$('render').onclick=()=>state.worker?speak(false):worker('start');
$('stop').onclick=$('stopLive').onclick=()=>worker('stop');
const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
if(Recognition){
  show('mic',true);
  $('mic').onclick=()=>{
    if(!confirm('Use Hindi dictation? Your browser may send microphone audio to its speech service.'))return;
    const rec=new Recognition();rec.lang='hi-IN';rec.maxAlternatives=1;
    rec.onresult=e=>{$('script').value=e.results[0][0].transcript.slice(0,360);count();};
    rec.onerror=()=>{$('studioError').textContent='Dictation unavailable. You can type Hindi instead.';};
    rec.onend=()=>{$('mic').textContent='◉ Dictate in Hindi';};
    $('mic').textContent='Listening…';rec.start();
  };
}
const call=new LiveCall({getFace:()=>face, getName:()=>names[face],draw,clearMedia});
$('callMode').addEventListener('change',draw);
$('startCall').onclick=()=>{
  if($('provider').value==='cartesia'&&!state.saved&&!state.configured){settings();return;}
  if($('callMode').value==='pro'&&!state.worker)return worker('start-live');
  call.start();
};
function toggleMode(enabled){
  $('awsOption').hidden=!enabled;
  if(!enabled&&$('provider').value==='aws'){
    $('provider').value=(state.saved||state.configured)?'cartesia':'preview';
    $('callInput').value=$('provider').value==='preview'?'keyboard':'mic';
  }
  live=enabled;
  $('liveTab').setAttribute('aria-pressed',String(live));
  $('exportTab').setAttribute('aria-pressed',String(!live));
  show('livePane',live);show('exportPane',!live);
  $('studioError').textContent='';selectFace(face);hints();draw();
}
$('liveTab').onclick=()=>toggleMode(true);
$('exportTab').onclick=()=>toggleMode(false);
await refresh().catch(()=>{$('initial').textContent='Could not reach the studio. Restart the launcher.';});
setInterval(async()=>{
  if(polling || !state.user) return;
  polling=true;
  try{await refresh();}catch{$('studioError').textContent='Studio disconnected. Check the launcher window.';}
  finally{polling=false;}
},2500);
