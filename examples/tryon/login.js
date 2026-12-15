'use strict';
const field=id=>document.getElementById(id);
const password=field('password'),show=field('show'),submit=field('submit');
show.onclick=()=>{
  const hidden=password.type==='password';
  password.type=hidden?'text':'password';
  show.textContent=hidden?'Hide':'Show';
  show.setAttribute('aria-label',show.textContent+' password');
};

function destination(){
  const next=new URLSearchParams(location.search).get('next');
  if(next && /^\/(?:mirror\/)?(?:\?[^#]*)?$/.test(next))return next;
  return '/mirror/';
}

field('login').onsubmit=async e=>{
  e.preventDefault();
  if(submit.disabled)return;
  const error=field('error');
  error.textContent='';
  submit.disabled=true;
  submit.firstElementChild.textContent='Signing in…';
  try{
    const r=await fetch('/login',{
      method:'POST',headers:{'Content-Type':'application/json','X-Fitting':'1'},
      body:JSON.stringify({username:field('username').value.trim(),password:password.value})
    });
    if(r.ok && (await r.json()).signedIn){
      location.replace(destination());
      return;
    }
    if(r.status===429)error.textContent='Too many attempts. Wait one minute and try again.';
    else if(r.status===401 || r.status===400){
      error.textContent='Check your username and password and try again.';
      password.select();
    }else error.textContent='Sign-in is temporarily unavailable. Please try again.';
  }catch{
    error.textContent='Could not connect. Check your connection and try again.';
  }
  submit.disabled=false;
  submit.firstElementChild.textContent='Sign in';
};
