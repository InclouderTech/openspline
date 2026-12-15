const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function page(target, status){
  const fields={
    username:{value:' demo '},
    password:{value:'testing',type:'password',select(){}},
    show:{setAttribute(){}}, login:{}, error:{}, submit:{firstElementChild:{}}
  };
  const requests=[], redirects=[];
  vm.runInNewContext(fs.readFileSync(__dirname+'/login.js','utf8'),{
    document:{getElementById:id=>fields[id]}, URLSearchParams,
    location:{search:'?next='+encodeURIComponent(target),replace:url=>redirects.push(url)},
    fetch:async(url,options)=>{
      requests.push([url,options]);
      return {ok:status===200,status,json:async()=>({signedIn:true})};
    }
  });
  return {fields,requests,redirects,submit:()=>fields.login.onsubmit({preventDefault(){}})};
}

test('sign in once and return to the requested fitting view',async()=>{
  for(const target of ['/?mode=photo','/mirror/?collection=men&demo=roadster']){
    const p=page(target,200);
    await Promise.all([p.submit(),p.submit()]);
    assert.deepEqual(p.redirects,[target]);
    assert.equal(p.requests.length,1);
    const [url,options]=p.requests[0];
    assert.equal(url,'/login');
    assert.equal(options.method,'POST');
    assert.equal(options.headers['X-Fitting'],'1');
    assert.deepEqual(JSON.parse(options.body),{username:'demo',password:'testing'});
  }
});
test('reject external and non-page destinations',async()=>{
  for(const target of ['https://other.invalid','//other.invalid','/\\other.invalid','/api/catalog','javascript:alert(1)']){
    const p=page(target,200);
    await p.submit();
    assert.deepEqual(p.redirects,['/mirror/']);
  }
});
test('failed sign-in permits retry and keeps credentials off the URL',async()=>{
  for(const status of [400,401,429,503]){
    const p=page('/',status);
    p.fields.show.onclick();
    assert.equal(p.fields.password.type,'text');
    p.fields.show.onclick();
    assert.equal(p.fields.password.type,'password');
    await p.submit();
    assert.equal(p.fields.submit.disabled,false);
    assert.equal(p.redirects.length,0);
    assert.ok(p.fields.error.textContent);
    assert.doesNotMatch(p.fields.error.textContent,/testing|demo/);
  }
});
