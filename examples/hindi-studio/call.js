import {SocketPlayback} from './socket.js';

const $=id=>document.getElementById(id);
const show=(id,flag)=>{$(id).hidden=!flag;};
const label=(id,value)=>{$(id).textContent=value;};

export class LiveCall {
  constructor(ui){
    this.ui=ui;
    this.active=false;
    this.generation=0;
    this.epoch=0;
    this.sources=new Set();
    $('callInput').onchange=$('callMode').onchange=()=>this.hints();
    $('hangup').onclick=()=>this.end();
    $('mute').onclick=()=>{
      this.muted=!this.muted;
      for(const track of this.mic.getTracks())track.enabled=!this.muted;
      label('mute',this.muted?'Unmute mic':'Mute mic');
      label('callStatus',this.listening());
    };
    $('interrupt').onclick=()=>{
      this.stopPlayback();
      this.send({type:'interrupt'});
    };
    $('sendLine').onsubmit=e=>{
      e.preventDefault();
      const text=$('utterance').value.trim();
      if(!text||!this.ready)return;
      this.typedAt=performance.now();
      this.stopPlayback();
      this.send({type:'text',text});
      $('utterance').value='';
    };
    $('enableAudio').onclick=async()=>{
      try{await this.player?.play();show('enableAudio',false);}
      catch{label('studioError','Enable audio in your browser to continue.');}
    };
    addEventListener('pagehide',()=>this.end());
    this.hints();
  }
  hints(){
    const preview=$('provider').value==='preview', aws=$('provider').value==='aws';
    $('callInput').options[0].disabled=preview;
    if(preview)$('callInput').value='keyboard';
    const mic=$('callInput').value==='mic', video=$('callMode').value==='avatar', pro=$('callMode').value==='pro';
    label('callHint',(mic?'Speak naturally in Hindi. You can interrupt at any time. Headphones help avoid echo. ':
      'Type a question and hear the answer in Hindi. ')+(pro?
      'AWS Pro renders at 512 × 512. GPU shutdown is scheduled after 8 idle minutes or 30 minutes total.':video?
      'Your laptop animates the face. No AWS Pro GPU is needed. Wait for Listening before speaking.':'Voice starts as audio arrives. Target under 2 seconds.'));
    label('privacy',aws?(mic?'Amazon Transcribe receives your microphone audio. ':'')+
      'AWS Nova and Polly generate the spoken answer. AWS charges apply.':(mic?'Cartesia receives your microphone audio. ':'')+
      'AWS Bedrock processes the conversation. '+(preview?'Edge Swara speaks the reply.':'Cartesia speaks the reply.')+
      ' Provider charges may apply.');
  }
  reset(){
    this.partial=this.answer=null;
    $('transcript').replaceChildren();
    const welcome=document.createElement('div');
    welcome.className='welcome';
    welcome.textContent='नमस्ते! आप मुझसे हिंदी में बात कर सकते हैं।';
    $('transcript').append(welcome);
    label('callStatus','Ready for a call');label('timing','');label('latency','');
    $('utterance').value='';
  }
  bubble(role,text){
    const log=$('transcript');
    log.querySelector('.welcome')?.remove();
    const item=document.createElement('div');
    item.className='bubble '+role;
    item.textContent=text;
    log.append(item);
    while(log.children.length>24)log.firstChild.remove();
    log.scrollTop=log.scrollHeight;
    return item;
  }
  listening(){
    return !this.mic?'Ready for a question':this.muted?'Mic muted':'Listening…';
  }
  send(event){
    if(this.ws?.readyState===WebSocket.OPEN)this.ws.send(JSON.stringify(event));
  }
  async start(){
    if(this.active)return;
    const serial=++this.generation;
    this.active=true;this.ready=false;this.muted=false;
    this.latestVoice=this.typedAt=this.origin=this.lastEnd=0;
    this.ui.clearMedia();this.reset();this.ui.draw();
    label('studioError','');label('mute','Mute mic');
    label('callStatus','Connecting…');
    const mic=$('callInput').value==='mic', video=$('callMode').value==='avatar';
    this.pro=$('callMode').value==='pro';
    this.planar=false;
    if(this.pro && typeof VideoFrame==='function'){
      try{
        const test=new VideoFrame(new Uint8Array(6),{format:'I420',timestamp:0,codedWidth:2,codedHeight:2});
        document.createElement('canvas').getContext('2d').drawImage(test,0,0);
        test.close();this.planar=true;
      }catch{/* Older browsers receive RGBA. */}
    }
    const opts={mic,video,pro:this.pro,pixels:1,i420:this.planar,face:this.ui.getFace(),provider:$('provider').value};
    show('startCall',false);show('inCall',true);show('callSetup',false);
    show('mute',mic);$('say').disabled=$('mute').disabled=$('interrupt').disabled=true;
    try{
      this.output=new AudioContext({latencyHint:'interactive'});
      await this.output.resume();
      if(serial!==this.generation)return;
      if(mic){
        label('callStatus','Waiting for microphone permission…');
        const stream=await navigator.mediaDevices.getUserMedia({audio:{
          echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}});
        if(serial!==this.generation){stream.getTracks().forEach(t=>t.stop());return;}
        this.mic=stream;
        this.input=new AudioContext({sampleRate:16000,latencyHint:'interactive'});
        await this.input.resume();
        if(serial!==this.generation)return;
        await this.input.audioWorklet.addModule('/assets/mic-worklet.js');
        if(serial!==this.generation)return;
        this.node=new AudioWorkletNode(this.input,'studio-mic');
        this.node.port.onmessage=e=>this.capture(e.data);
        this.input.createMediaStreamSource(stream).connect(this.node);
        // The worklet writes silence to its output. Never play microphone data locally.
        this.node.connect(this.input.destination);
        stream.getAudioTracks()[0].onended=()=>{if(this.active&&this.generation===serial)this.end('Microphone disconnected.');};
      }
      const socket=this.ws=new WebSocket('ws://'+location.host+'/api/live');
      socket.binaryType='arraybuffer';
      socket.onopen=()=>{if(this.active&&serial===this.generation)this.send(opts);};
      socket.onmessage=e=>{
        if(!this.active||serial!==this.generation)return;
        if(typeof e.data==='string')this.event(JSON.parse(e.data));
        else if(this.pro){
          try{this.proFrames(e.data);}
          catch{this.end('Could not play AWS Pro video. Refresh the page and reconnect.');}
        }
        else this.play(e.data);
      };
      socket.onclose=()=>{
        if(this.active&&serial===this.generation)this.end('Connection closed. Check your sign-in and try again.');
      };
    }catch(err){
      if(serial===this.generation)this.end(mic?'Microphone unavailable. Allow microphone access or choose Keyboard.':'Enable audio and try again.');
    }
  }
  capture(data){
    if(!this.ready||this.ws?.readyState!==WebSocket.OPEN)return;
    if(this.ws.bufferedAmount>32000){this.end('Audio upload stalled. Reconnect to try again.');return;}
    if(this.muted)new Int16Array(data).fill(0);
    const pcm=new Int16Array(data);
    let energy=0;
    for(const s of pcm)energy+=s*s;
    if(!this.muted && Math.sqrt(energy/pcm.length)>450)this.latestVoice=performance.now();
    this.ws.send(data);
  }
  event(msg){
    switch(msg.type){
      case 'loading':label('callStatus',msg.text);break;
      case 'pro_ready':{
        label('proQuality','AWS Pro · '+msg.width+' × '+msg.width+' · '+msg.fps+' fps');
        show('proQuality',true);
        break;
      }
      case 'viewer':{
        const player=this.player=new SocketPlayback(msg.session,$('player'));
        $('player').controls=false;
        player.addEventListener('autoplayblocked',()=>show('enableAudio',true));
        player.addEventListener('error',()=>{if(this.player===player)this.end('Video disconnected. Try voice only.');});
        player.addEventListener('media',()=>{
          if(this.player!==player)return;
          const current=player.acknowledgments.at(-1);
          this.firstSound(player.context, current?current.at-.04:player.context.currentTime,true);
        });
        player.addEventListener('statechange',e=>{
          if(e.detail==='ready'&&this.ready&&!this.waiting)label('callStatus',this.listening());
        });
        player.connect().catch(()=>this.end('Could not start local video.'));
        break;
      }
      case 'ready':
        this.ready=true;
        $('say').disabled=$('mute').disabled=$('interrupt').disabled=false;
        label('callStatus',this.listening());
        if(this.player){show('badge',false);show('portrait',false);show('player',true);}
        if(!this.mic)$('utterance').focus();
        break;
      case 'interrupt':
        this.stopPlayback();this.partial=this.answer=null;this.waiting=false;
        label('callStatus',this.listening());break;
      case 'partial':
        if(!this.partial)this.partial=this.bubble('user',msg.text);
        this.partial.textContent=msg.text;break;
      case 'question':
        label('studioError','');
        this.origin=msg.typed?this.typedAt:this.latestVoice;
        this.inputType=msg.typed?'Typed':'Speech';
        this.questionAt=performance.now();this.waiting=true;
        this.partial=this.partial||this.bubble('user',msg.text);
        this.partial.textContent=msg.text;this.partial=null;this.answer=null;
        label('callStatus','Thinking…');label('latency','');label('timing','');break;
      case 'answer':
        this.modelMs=msg.model_ms;
        if(!this.answer)this.answer=this.bubble('bot',msg.text);
        this.answer.textContent=msg.text;
        $('transcript').scrollTop=$('transcript').scrollHeight;break;
      case 'audio_start':
        this.ttsMs=msg.tts_ms;this.serverMs=msg.server_ms;
        if(this.player||this.pro)label('callStatus','Syncing the avatar…');
        break;
      case 'complete':
        if(this.player||(!this.waiting&&!this.sources.size))label('callStatus',this.listening());
        break;
      case 'turn_error':
        this.stopPlayback();this.waiting=false;
        label('callStatus',this.listening());label('studioError',msg.text);break;
      case 'error':this.end(msg.text);break;
    }
  }
  firstSound(clock,when,includesLatency=false){
    if(!this.waiting)return;
    this.waiting=false;
    label('callStatus',this.ui.getName()+' is speaking');
    const delay=when-clock.currentTime+(includesLatency?0:clock.outputLatency||clock.baseLatency||0);
    const now=performance.now()+1000*Math.max(0,delay);
    if(this.origin&&this.origin<=this.questionAt){
      const ms=now-this.origin;
      label('latency',this.inputType+' → audio · ~'+(ms/1000).toFixed(2)+' s');
      $('latency').classList.toggle('late',ms>=2000);
    }
    const recog=this.inputType==='Speech'&&this.origin&&this.origin<=this.questionAt?
      'End detection ~'+Math.round(this.questionAt-this.origin)+' ms · ':'';
    label('timing',recog+'AI first token '+this.modelMs+' ms · Voice '+this.ttsMs+' ms');
    this.latestVoice=0;
  }
  proFrames(data){
    const epoch=this.epoch, header=new DataView(data);
    const width=header.getUint16(0,true),fps=header.getUint16(2,true),n=header.getUint32(4,true);
    const stride=(this.planar?1.5:4)*width*width,count=(data.byteLength-8-n)/stride;
    if(width!==512||fps<1||fps>25||!n||n%2||count!==4)throw Error('Invalid video packet');
    const canvas=$('proCanvas'),clock=this.output;
    const at=this.play(data.slice(8,8+n));
    for(let i=0;i<count && i/fps<n/48000+.25;i++){
      const when=at+i/fps,offset=8+n+i*stride;
      setTimeout(()=>{
        if(epoch===this.epoch && this.active){
          if(canvas.width!==width||canvas.height!==width)canvas.width=canvas.height=width;
          const ctx=canvas.getContext('2d',{alpha:false});
          if(this.planar){
            const frame=new VideoFrame(new Uint8Array(data,offset,stride),{
              format:'I420',timestamp:Math.round(when*1e6),codedWidth:width,codedHeight:width,
              colorSpace:{matrix:'smpte170m',fullRange:false}
            });
            try{ctx.drawImage(frame,0,0);}finally{frame.close();}
          }else{
            ctx.putImageData(new ImageData(new Uint8ClampedArray(data,offset,stride),width,width),0,0);
          }
          show('portrait',false);show('badge',false);show('proCanvas',true);
        }
      },Math.max(0,1000*(when-clock.currentTime)));
    }
  }
  play(data){
    const ctx=this.output,pcm=new Int16Array(data);
    if(!ctx||!pcm.length)return;
    const buf=ctx.createBuffer(1,pcm.length,24000),out=buf.getChannelData(0);
    let first=-1;
    for(let i=0;i<pcm.length;i++){
      out[i]=pcm[i]/32768;
      if(first<0&&Math.abs(pcm[i])>150)first=i;
    }
    const src=ctx.createBufferSource();src.buffer=buf;src.connect(ctx.destination);
    const at=this.lastEnd>=ctx.currentTime+.003?this.lastEnd:ctx.currentTime+.055;
    if(first>=0)this.firstSound(ctx,at+first/24000);
    this.sources.add(src);src.start(at);this.lastEnd=at+buf.duration;
    src.onended=()=>{
      if(this.sources.delete(src)&&!this.sources.size&&this.active&&!this.waiting)label('callStatus',this.listening());
      src.disconnect();
    };
    return at;
  }
  stopPlayback(){
    this.epoch++;
    this.player?.clear();
    for(const src of this.sources){src.stop();src.disconnect();}
    this.sources.clear();this.lastEnd=0;
  }
  end(error=''){
    if(!this.active)return;
    ++this.generation;this.active=this.ready=this.waiting=false;
    this.stopPlayback();this.send({type:'end'});this.ws?.close();this.ws=null;
    this.node?.disconnect();this.node=null;
    this.mic?.getTracks().forEach(t=>t.stop());this.mic=null;
    this.input?.close();this.input=null;this.output?.close();this.output=null;
    this.player?.close();this.player=null;
    $('player').controls=true;this.ui.clearMedia();
    show('proQuality',false);
    show('inCall',false);show('startCall',true);show('enableAudio',false);show('callSetup',true);
    label('callStatus','Call ended');label('studioError',error);
    this.ui.draw();
  }
}
