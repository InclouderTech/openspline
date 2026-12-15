// Static fitting-room figure in the garment's shoulder-span coordinate system.
// Curves are sampled around the same joints as the cloth. Negative U values
// select solid materials in the renderer. No body texture or camera input.
function displayFigure(shape){
  const {joints,bottom,shirt,dress}=shape;
  const vertices=[],indices=[];
  const porcelain=-1,denim=-2,shoe=-3,cotton=-4;
  // Profiles in [height, lateral center, front offset, width radius, depth radius].
  function surface(material,rings,steps=36){
    const base=vertices.length/8;
    const point=(i,t)=>{
      const [y,x,z,r,d]=rings[i];
      return [x+r*Math.sin(t),y,z+d*Math.cos(t)];
    };
    for(let i=0;i<rings.length;i++){
      for(let k=0;k<steps;k++){
        const t=tau*k/steps,p=point(i,t),a=point(Math.max(i-1,0),t),b=point(Math.min(i+1,rings.length-1),t);
        const [,,,r,d]=rings[i];
        const nx=d*Math.sin(t),nz=r*Math.cos(t);
        const ny=-(nx*(b[0]-a[0])+nz*(b[2]-a[2]))/Math.max(.00001,b[1]-a[1]);
        const length=Math.hypot(nx,ny,nz);
        vertices.push(...p,material,i/(rings.length-1),nx/length,ny/length,nz/length);
        if(!i)continue;
        const l=base+i*steps+k,m=base+i*steps+(k+1)%steps;
        indices.push(l-steps,m-steps,l,m-steps,m,l);
      }
    }
  }
  const center=(material,rows)=>surface(material,rows.map(([y,z,r,d])=>[y,0,z,r,d]));
  const hip=shape.ref[1][1],ankle=shape.ref[3][1];
  const unit=clamp(ankle/3.8,.96,1.12);
  // Smooth, featureless ceramic head and neck, with a tapered chin.
  center(porcelain,[
    [-1.032,-.043,.005,.006],[-1.026,-.04,.054,.063],[-1.006,-.04,.103,.124],
    [-.97,-.032,.151,.177],[-.928,-.023,.18,.214],[-.865,-.016,.199,.239],
    [-.795,-.009,.202,.25],[-.719,.004,.197,.248],[-.65,.018,.191,.237],
    [-.60,.039,.183,.211],[-.54,.071,.166,.172],[-.485,.102,.145,.134],
    [-.443,.135,.114,.095],[-.414,.167,.079,.064],[-.396,.177,.043,.043],
    [-.39,.184,.005,.005]
  ].map(row=>row.map(n=>n*unit)));
  center(porcelain,[[-.69,-.038,.142,.145],[-.50,-.025,.147,.145],
    [-.36,0,.136,.14],[-.275,.009,.15,.14],[-.205,.011,.173,.144],
    [-.16,.01,.204,.145],[-.064,0,.26,.125]]);
  if(bottom){
    center(cotton,[[-.302,-.014,.166,.165],[-.285,0,.215,.19],[-.212,0,.32,.217],
      [-.136,0,.488,.236],[-.062,0,.516,.251],[.16,0,.476,.286],[.33,.02,.45,.298],
      [.55,0,.421,.244],[.84,0,.39,.22],[1,0,.413,.225],[hip,0,.438,.245]]);
  }
  const trousers=!bottom && !dress;
  if(trousers){
    center(denim,[[hip-.38,0,.395,.222],[hip-.24,-.012,.421,.242],
      [hip-.05,-.019,.467,.275],[hip+.1,-.018,.471,.272],[hip+.2,-.018,.41,.235],
      [hip+.25,-.015,.32,.17],[hip+.275,0,.17,.08],[hip+.278,0,.01,.005]]);
  }
  const floor=ankle+.232;
  for(const [side,sign] of [[0,-1],[3,1]]){
    const [shoulder,elbow,wrist]=joints.slice(side,side+3);
    const armAt=y=>y<elbow[1]?lerpPoint(shoulder,elbow,clamp((y-shoulder[1])/(elbow[1]-shoulder[1]),0,1))[0]:
      lerpPoint(elbow,wrist,clamp((y-elbow[1])/(wrist[1]-elbow[1]),0,1))[0];
    const e=elbow[1],w=wrist[1];
    const limb=(material,rows)=>surface(material,rows.map(([y,r,d,z=0])=>[y,armAt(y),z,r,d]));
    if(bottom)limb(cotton,[[-.12,.022,.024],[-.072,.122,.132],[.024,.156,.17],
      [.22,.162,.169],[.385,.144,.153],[.396,.147,.151]]);
    limb(porcelain,[[.09,.105,.109],[.26,.113,.122],[e*.74,.099,.108],
      [e-.07,.086,.098],[e,.088,.097],[e+.12,.101,.111,.009],
      [e+.21,.099,.108,.017],[w-.17,.07,.078,.032],[w-.05,.058,.062,.042],
      [w+.02,.055,.058,.047]]);
    const hand=wrist[0];
    surface(porcelain,[[w-.032,hand,.044,.057,.061],[w+.044,hand+sign*.006,.048,.061,.082],
      [w+.113,hand+sign*.011,.057,.063,.102],[w+.196,hand+sign*.007,.063,.059,.098],
      [w+.27,hand-sign*.005,.067,.049,.08],[w+.327,hand-sign*.018,.075,.037,.055],
      [w+.353,hand-sign*.028,.081,.015,.028],[w+.36,hand-sign*.029,.083,.003,.005]],24);
    surface(porcelain,[[w+.045,hand,.082,.017,.022],[w+.108,hand-sign*.033,.126,.035,.041],
      [w+.173,hand-sign*.054,.152,.026,.032],[w+.213,hand-sign*.061,.156,.003,.009]],16);
    const knee=joints[side+7][1];
    const foot=sign*clamp(Math.abs(joints[side+8][0]),.285,.37);
    if(!bottom){
      const thickness=dress ? .72:1;
      surface(trousers?denim:porcelain,[
        [hip-.074,.23,0,.212,.207],[hip+.12,.239,0,.238,.255],
        [hip+.34,.246,0,.238,.256],[hip+.57,.256,.01,.213,.232],
        [knee-.18,.273,.022,.169,.188],[knee-.055,.277,.032,.155,.173],
        [knee+.07,.282,.025,.154,.172],[knee+.26,.29,-.005,.16,.187],
        [knee+.435,.3,-.012,.157,.177],[ankle-.17,Math.abs(foot)-.015,-.004,.126,.148],
        [ankle-.048,Math.abs(foot),0,.134,.151],[ankle+.045,Math.abs(foot),0,.124,.142]
      ].map(([y,x,z,r,d])=>[y,x*sign,z,r*thickness,d*thickness]));
    }
    // Shoe upper and a thin contrasting sole.
    const x=bottom?joints[side+8][0]:foot;
    if(bottom)surface(porcelain,[[floor-.52,x,0,.092,.099],[floor-.24,x,0,.083,.097],[floor-.15,x,0,.087,.103]]);
    surface(shoe,[[floor-.26,x,0,.094,.128],[floor-.18,x,.027,.138,.181],
      [floor-.13,x+sign*.014,.098,.146,.254],[floor-.11,x+sign*.03,.151,.149,.304],
      [floor-.07,x+sign*.035,.17,.151,.33],[floor-.044,x+sign*.035,.17,.151,.33]]);
    surface(denim,[[floor-.047,x+sign*.035,.17,.154,.333],[floor-.014,x+sign*.035,.17,.154,.333],
      [floor,x+sign*.035,.17,.147,.325],[floor+.001,x,.16,.002,.005]]);
  }
  return {data:new Float32Array(vertices),indices:new Uint16Array(indices),top:-1.032*unit,floor};
}
