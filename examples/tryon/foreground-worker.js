// Classic worker so the pinned Tasks loader can import its WASM glue.
// Only a single cropped frame can be in flight. No network video transport.
async function boot(){
  const {FilesetResolver,ImageSegmenter,ObjectDetector}=await import('/mirror/vision_bundle.mjs');
  const files=await FilesetResolver.forVisionTasks('/mirror/wasm');
  async function task(type,path,settings){
    return type.createFromOptions(files,{
      baseOptions:{modelAssetPath:'/mirror/'+path,delegate:'CPU'},
      runningMode:'VIDEO',...settings
    });
  }
  const layers=await task(ImageSegmenter,'layers.tflite',{outputCategoryMask:true,outputConfidenceMasks:false});
  let objects=null, lastScan=-Infinity;
  self.onmessage=({data:{frame,time,id,scan}})=>{
    try{
      let phones=null;
      if(scan && objects && time-lastScan>=230){
        lastScan=time;
        try{
          phones=objects.detectForVideo(frame,time).detections.map(d=>({
            ...d.boundingBox,score:d.categories[0].score
          }));
          // Report a handheld device immediately, before segmentation.
          if(phones.length)self.postMessage({id,phones});
        }catch{objects=null;}
      }
      layers.segmentForVideo(frame,time,result=>{
        const {width,height}=result.categoryMask;
        const labels=result.categoryMask.getAsUint8Array().slice();
        self.postMessage({id,labels,width,height,devices:!!objects},[labels.buffer]);
      });
    }catch(error){self.postMessage({error:'segment: '+String(error).slice(0,200)});}
    finally{frame.close();}
  };
  self.postMessage({ready:true});
  // Phone detection is optional. Keep face and hand segmentation usable if
  // the second model cannot be loaded on this device.
  objects=await task(ObjectDetector,'objects.tflite',{
    scoreThreshold:.27,maxResults:2,categoryAllowlist:['cell phone']
  }).catch(error=>{self.postMessage({warning:'objects: '+String(error).slice(0,200)});return null;});
}
boot().catch(error=>self.postMessage({error:'startup: '+String(error).slice(0,200)}));
