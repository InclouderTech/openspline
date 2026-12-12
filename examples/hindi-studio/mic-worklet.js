// The AudioContext resamples microphone input to 16 kHz. Send 20 ms packets.
class MicInput extends AudioWorkletProcessor {
  constructor(){
    super();
    this.packet=new Int16Array(320);
    this.used=0;
  }
  process(inputs){
    const samples=inputs[0]?.[0];
    if(!samples) return true;
    for(const value of samples){
      this.packet[this.used++]=Math.max(-32768,Math.min(32767,Math.round(value*32768)));
      if(this.used===this.packet.length){
        this.port.postMessage(this.packet.buffer,[this.packet.buffer]);
        this.packet=new Int16Array(320);
        this.used=0;
      }
    }
    return true;
  }
}
registerProcessor('studio-mic', MicInput);
