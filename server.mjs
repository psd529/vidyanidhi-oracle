import { execFile } from 'node:child_process';
import { createHash, createHmac, randomInt, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createLoginLimiter, loginClient } from './src/auth/login-limit.mjs';
import { maximumPasswordBytes, minimumPasswordLength, validNewPassword } from './src/auth/password-policy.mjs';

const deriveKey = promisify(scrypt);
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const sessionState = new Map(); // Only in-process form state, never the source of authorization.
// QR photo transfers are rows in vidyanidhi.photo_transfers (migration
// 066), never process memory: an app restart must not lose an uploaded
// photo between the phone upload and the desktop confirm.
function databaseName() {
  const name = process.env.VIDYANIDHI_DB_NAME;
  if (!name) throw new Error('VIDYANIDHI_DB_NAME সেট করুন (কোন ডাটাবেজে চলবে তা স্পষ্ট থাকতে হবে)।');
  return name;
}
function publicOrigin() {
  const origin = process.env.VIDYANIDHI_PUBLIC_ORIGIN;
  if (!origin) throw new Error('VIDYANIDHI_PUBLIC_ORIGIN সেট করুন (সাইটের পূর্ণ HTTPS ঠিকানা)।');
  const url = new URL(origin);
  if (url.protocol !== 'https:') throw new Error('VIDYANIDHI_PUBLIC_ORIGIN অবশ্যই HTTPS ঠিকানা হতে হবে।');
  return url.origin;
}
function inlineFunctionScript(fn) {
  // HTML normalizes line endings before evaluating inline scripts and checking CSP hashes.
  return '('+fn.toString().replace(/\r\n?/g,'\n')+')();';
}

function enhancePhonePhoto() {
  const form=document.getElementById('phone-photo');
  if(!form){
    const next=document.querySelector('[data-phone-next]');
    if(!next)return;
    async function checkPhase(){
      const url=new URL(next.href);
      url.searchParams.set('phase','1');
      try{
        const response=await fetch(url,{cache:'no-store'});
        if(response.status===403||response.status===404){
          next.textContent='QR-এর মেয়াদ শেষ। অফিসে আবার খুলুন।';
          return;
        }
        if(response.ok&&(await response.json()).nid){location.replace(next.href);return;}
      }catch{}
      setTimeout(checkPhase,3000);
    }
    setTimeout(checkPhase,3000);
    return;
  }
  const camera=document.getElementById('phone-camera');
  const gallery=document.getElementById('phone-gallery');
  const preview=document.getElementById('phone-preview');
  const send=document.getElementById('phone-send');
  const retake=document.getElementById('phone-retake');
  const error=document.getElementById('phone-error');
  const maxBytes=Number(form.dataset.maxBytes);
  const maxDimension=maxBytes>500000?2000:900;
  let chosen=null;
  let objectUrl='';
  let sending=false;
  const showError=text=>{error.textContent=text;};
  const pick=input=>{
    const file=input.files?.[0];
    if(!file)return;
    if(file.size>20000000){showError('ছবি ২০ মেগাবাইটের মধ্যে রাখুন।');input.value='';return;}
    chosen=file;
    showError('');
    if(objectUrl)URL.revokeObjectURL(objectUrl);
    objectUrl=URL.createObjectURL(file);
    preview.src=objectUrl;
    preview.hidden=false;
    send.disabled=false;
    retake.hidden=false;
  };
  camera.addEventListener('change',()=>pick(camera));
  gallery.addEventListener('change',()=>pick(gallery));
  retake.addEventListener('click',()=>{
    chosen=null;
    camera.value='';gallery.value='';
    preview.hidden=true;preview.removeAttribute('src');
    if(objectUrl)URL.revokeObjectURL(objectUrl);
    objectUrl='';
    send.disabled=true;retake.hidden=true;showError('');
    camera.focus();
  });
  const decode=async file=>{
    try{return await createImageBitmap(file);}catch{}
    return await new Promise((resolve,reject)=>{
      const url=URL.createObjectURL(file);
      const image=new Image();
      image.onload=()=>{URL.revokeObjectURL(url);resolve(image);};
      image.onerror=()=>{URL.revokeObjectURL(url);reject(new Error('decode'));};
      image.src=url;
    });
  };
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if(sending||!chosen)return;
    sending=true;
    send.disabled=true;retake.disabled=true;camera.disabled=true;gallery.disabled=true;
    send.textContent='পাঠানো হচ্ছে…';
    let bitmap;
    try{
      // Every photo goes through canvas to JPEG — small ones too, and HEIC
      // whenever the browser can decode it — so the server only ever
      // receives a bounded JPEG, never a raw camera file.
      bitmap=await decode(chosen);
      const sourceWidth=bitmap.width||bitmap.naturalWidth;
      const sourceHeight=bitmap.height||bitmap.naturalHeight;
      let ratio=Math.min(1,maxDimension/Math.max(sourceWidth,sourceHeight));
      let blob=null;
      for(const quality of [.85,.75,.65,.55]){
        const canvas=document.createElement('canvas');
        canvas.width=Math.max(1,Math.round(sourceWidth*ratio));
        canvas.height=Math.max(1,Math.round(sourceHeight*ratio));
        canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
        blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',quality));
        if(blob&&blob.size<=maxBytes)break;
        ratio*=.8;
      }
      if(!blob||blob.size>maxBytes)throw new Error('too-large');
      const body=new FormData();
      body.append('photo',new File([blob],'photo.jpg',{type:'image/jpeg'}));
      const response=await fetch(form.action,{method:'POST',body});
      document.open();document.write(await response.text());document.close();
    }catch{
      sending=false;
      send.disabled=false;retake.disabled=false;camera.disabled=false;gallery.disabled=false;
      send.textContent='পাঠান';
      showError('এই ছবিটি পড়া যায়নি (HEIC হলে ফোনের সেটিংসে JPEG করুন)। আবার তুলুন বা অন্য ছবি বাছুন।');
    }finally{bitmap?.close?.();}
  });
}
const phonePhotoScript=inlineFunctionScript(enhancePhonePhoto);
const phonePhotoHash=createHash('sha256').update(phonePhotoScript).digest('base64');
function pollPhotoTransfer() {
  const box=document.getElementById('qr-sync-box');
  if(!box)return;
  const countdown=box.querySelector('.qr-countdown span');
  const ring=box.querySelector('.qr-countdown');
  const status=document.getElementById('qr-sync-status');
  const bar=box.querySelector('.qr-progress i');
  const connection=box.querySelector('[data-qr-connection]');
  const phoneState=box.querySelector('[data-qr-phone-state]');
  const preview=box.querySelector('.qr-studio-preview');
  const bn=new Intl.NumberFormat('bn-BD',{minimumIntegerDigits:2});
  const bnPlain=new Intl.NumberFormat('bn-BD');
  let expires=Number(box.dataset.expires)||Date.now()+300000;
  const tickCountdown=()=>{
    if(!box.isConnected)return;
    const left=Math.max(0,Math.ceil((expires-Date.now())/1000));
    if(countdown)countdown.textContent=box.dataset.profileFlow==='1'&&box.dataset.ready==='1'&&left?
      'সম্পন্ন':bn.format(Math.floor(left/60))+':'+bn.format(left%60);
    if(ring){ring.style.setProperty('--qr-left',Math.min(100,left/300*100)+'%');ring.classList.toggle('qr-urgent',left<=30);}
    if(left>0)setTimeout(tickCountdown,1000);
    else{
      box.dataset.expired='1';
      if(connection)connection.textContent='মেয়াদ শেষ';
      if(phoneState)phoneState.textContent='মেয়াদ শেষ';
      const img=box.querySelector('img.qr-code');if(img)img.hidden=true;
      if(status)status.textContent='QR-এর মেয়াদ শেষ। নতুন QR তৈরি করুন।';
      const confirm=preview?.querySelector('form button');
      if(confirm)confirm.disabled=true;
    }
  };
  box.closest('[data-qr-shell]')?.querySelector('[data-qr-nid-start]')?.addEventListener('submit',async event=>{
    event.preventDefault();
    const form=event.currentTarget;
    const button=form.querySelector('button');
    button.disabled=true;
    try{
      const response=await fetch(form.action,{method:'POST',body:new URLSearchParams(new FormData(form)),cache:'no-store'});
      const page=new DOMParser().parseFromString(await response.text(),'text/html');
      const next=page.querySelector('[data-qr-shell]');
      if(!response.ok||!next?.querySelector('#qr-sync-box[data-nid="1"]'))throw Error('Cannot start NID');
      const current=box.closest('[data-qr-shell]');
      const currentCode=current.querySelector('.qr-studio-code img');
      const nextCode=next.querySelector('.qr-studio-code img');
      if(currentCode?.getAttribute('src')===nextCode?.getAttribute('src'))nextCode.replaceWith(currentCode);
      current.replaceWith(next);
      pollPhotoTransfer();
    }catch{
      status.textContent='NID ধাপ খোলা যায়নি। আবার চেষ্টা করুন।';
      button.disabled=false;
    }
  });
  tickCountdown();
  if(box.dataset.ready==='1')return;
  const endpoint='/photo-transfer/status?key='+encodeURIComponent(box.dataset.key);
  async function updatePreview(data) {
    const response=await fetch(location.href,{cache:'no-store'});
    if(!response.ok || box.dataset.expired==='1')return false;
    const page=new DOMParser().parseFromString(await response.text(),'text/html');
    const next=page.querySelector('.qr-studio-preview');
    const nextBox=page.getElementById('qr-sync-box');
    if(!next || !nextBox || (data.ready && nextBox.dataset.ready!=='1') ||
      (data.hasFront && nextBox.dataset.frontShown!=='1'))return false;
    for(const selector of ['.qr-studio-photos','[data-qr-confirm]']){
      const content=next.querySelector(selector);
      const current=preview.querySelector(selector);
      if(content && current)current.replaceWith(content);
    }
    box.dataset.frontShown='1';
    if(!data.ready)return false;
    box.dataset.ready='1';
    status.textContent=next.querySelector('#qr-sync-status').textContent;
    if(connection)connection.textContent='ছবি পৌঁছেছে';
    if(phoneState)phoneState.textContent='পাঠানো হয়েছে ✓';
    const reset=box.querySelector('.qr-studio-time form button');
    if(reset)reset.textContent='আবার তুলুন (নতুন QR)';
    const phoneLink=box.querySelector('.qr-studio-phone>a');
    if(phoneLink)phoneLink.hidden=true;
    const avatar=box.closest('[data-qr-shell]')?.querySelector('[data-qr-member-avatar]');
    const photo=preview.querySelector('.qr-preview img');
    if(box.dataset.profileFlow==='1' && box.dataset.nid==='0' && avatar && photo){
      const portrait=photo.cloneNode();
      portrait.alt='সদস্যের নতুন প্রোফাইল ছবি';
      portrait.dataset.qrMemberAvatar='';
      avatar.replaceWith(portrait);
      const nidButton=box.closest('[data-qr-shell]')?.querySelector('[data-qr-nid-start] button');
      if(nidButton)nidButton.disabled=false;
    }
    return true;
  }
  async function check() {
    if(!box.isConnected||box.dataset.expired==='1')return;
    if(document.hidden){setTimeout(check,8000);return;}
    try {
      const response=await fetch(endpoint,{cache:'no-store'});
      if(response.status===403 || response.status===404) {
        const img=box.querySelector('img.qr-code');if(img)img.hidden=true;
        if(status)status.textContent='QR আর সক্রিয় নেই। নিচের বোতাম থেকে নতুন QR খুলুন।';
        return;
      }
      if(response.ok) {
        const data=await response.json();
        if(data.expiresAt)expires=data.expiresAt;
        if(data.phoneSeen)box.dataset.connected='1';
        if(connection && data.phoneSeen)connection.textContent='ফোন যুক্ত হয়েছে';
        if(phoneState && data.phoneSeen)phoneState.textContent=data.hasFront?'পেছনের ছবি পাঠান':'ছবি তুলুন বা বাছুন';
        if(bar)bar.style.width=(data.progress||0)+'%';
        if(status&&!data.ready){
          const left=Math.max(0,Math.ceil((data.remaining||0)/1000));
          status.textContent=(data.hasFront?'সামনের ছবি এসেছে। ফোনে পেছনের ছবি পাঠান।'
            :data.phoneSeen?'ফোন QR খুলেছে। ছবি তুলে “পাঠান” চাপুন।'
            :'QR সক্রিয় আছে। ফোনে স্ক্যান করে ছবি পাঠান।')+' মেয়াদ বাকি '+bnPlain.format(left)+' সেকেন্ড।';
        }
        if((data.ready || (data.hasFront&&!box.dataset.frontShown)) && await updatePreview(data))return;
      }
    } catch {
      // Retry when the connection returns.
    }
    setTimeout(check,2000);
  }
  setTimeout(check,2000);
}
const qrPollScript=inlineFunctionScript(pollPhotoTransfer);
const qrPollHash = createHash('sha256').update(qrPollScript).digest('base64');
function enhanceCashbookScale(parseAmount) {
  const scale=document.querySelector('.balance-scale');
  const input=document.getElementById('counted-cash');
  if(!scale||!input)return;
  const closing=Math.round(Number(scale.dataset.closingPaisa)||0);
  const beam=scale.querySelector('.scale-beam');
  const countedOut=scale.querySelector('[data-counted-out]');
  const diffOut=scale.querySelector('[data-scale-diff]');
  const closeBtn=document.getElementById('close-day-submit');
  const money=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const paid=Number(scale.dataset.paidPaisa);
  const hint=document.getElementById('cash-count-hint');
  const day=document.getElementById('cashbook-day');
  let submitting=false;
  const update=()=>{
    if(day.value!==day.defaultValue||submitting){
      closeBtn.disabled=true;
      closeBtn.setAttribute('aria-disabled','true');
      hint.textContent=submitting?'দিন বন্ধ হচ্ছে…':'তারিখ বদলেছে। আগে হিসাব দেখুন।';
      return;
    }
    const raw=parseAmount(input.value,true);
    scale.querySelector('[data-pan-label]').textContent=input.value?'প্রদান + গোনা নগদ':'প্রদান + বইয়ের নগদ';
    if(raw===null){
      scale.dataset.balanced='unknown';
      input.setAttribute('aria-invalid',String(!!input.value));
      hint.textContent=input.value?'সঠিক অঙ্ক লিখুন, যেমন ১২,৫০০.৫০':'';
      if(closeBtn){closeBtn.disabled=true;closeBtn.setAttribute('aria-disabled','true');}
      if(countedOut)countedOut.textContent=input.value?'—':'৳'+money.format((paid+closing)/100);
      if(diffOut)diffOut.textContent='হাতে গোনা নগদ লিখলেই পার্থক্য দেখাবে';
      if(beam)beam.style.setProperty('--tilt','0deg');
      return;
    }
    const counted=Math.round(Number(raw)*100);
    const diff=counted-closing;
    if(closeBtn){closeBtn.disabled=diff!==0;closeBtn.setAttribute('aria-disabled',String(diff!==0));}
    scale.dataset.balanced=diff===0?'1':'0';
    input.setAttribute('aria-invalid',String(diff!==0));
    hint.textContent=diff===0?'✓ নগদ মিলেছে':'পার্থক্য ৳'+money.format(Math.abs(diff)/100)+' · দিন বন্ধ করা যাবে না';
    if(countedOut)countedOut.textContent='৳'+money.format((paid+counted)/100);
    if(diffOut)diffOut.textContent=diff===0?'মিলেছে · পার্থক্য ৳০'
      :'পার্থক্য ৳'+money.format(Math.abs(diff)/100)+' · গোনা নগদ '+(diff<0?'কম':'বেশি');
    if(beam){
      const tilt=diff===0?0:Math.sign(diff)*Math.min(4,Math.max(.8,Math.abs(diff)/Math.max(1,Math.abs(closing))*8));
      beam.style.setProperty('--tilt',tilt.toFixed(2)+'deg');
    }
  };
  day.addEventListener('input',update);
  day.addEventListener('change',update);
  input.form.addEventListener('submit',event=>{
    update();
    if(closeBtn.disabled){event.preventDefault();return;}
    submitting=true;
    update();
  });
  window.addEventListener('pageshow',()=>{submitting=false;update();});
  input.addEventListener('input',()=>{
    const previous=document.getElementById('cash-close-error');
    if(previous)previous.hidden=true;
  });
  input.addEventListener('input',update);
  update();
}
const cashbookScaleScript=('('+enhanceCashbookScale.toString()+')('+normalizedAmount.toString()+');').replace(/\r\n?/g,'\n');
const cashbookScaleHash=createHash('sha256').update(cashbookScaleScript).digest('base64');
const sessionAgeSeconds = 8 * 60 * 60;
const cookieName = '__Host-vidyanidhi';
const cookieFlags = '; Path=/; HttpOnly; Secure; SameSite=Strict';
const loginError = 'ইমেইল বা পাসওয়ার্ড সঠিক নয়।';
const databaseUnavailable = 'এখন লগইন করা যাচ্ছে না। পরে আবার চেষ্টা করুন।';
const singleSociety = '(SELECT min(id) FROM vidyanidhi.societies HAVING count(*) = 1)';
const loginLimiter = createLoginLimiter();
let checksInProgress = 0;
const checkWaiters = [];
// Password checks are deliberately expensive (scrypt), so only two run at
// once; a third valid sign-in waits in a short FIFO queue instead of an
// instant 429. The queue is bounded and every waiter times out.
function acquireCheckSlot(timeoutMs = 10000) {
  if (checksInProgress < 2) { checksInProgress++; return Promise.resolve(true); }
  if (checkWaiters.length >= 8) return Promise.resolve(false);
  return new Promise(resolve => {
    const waiter = { resolve, timer:null };
    waiter.timer = setTimeout(() => {
      const index = checkWaiters.indexOf(waiter);
      if (index >= 0) checkWaiters.splice(index, 1);
      resolve(false);
    }, timeoutMs);
    waiter.timer.unref?.();
    checkWaiters.push(waiter);
  });
}
function releaseCheckSlot() {
  const waiter = checkWaiters.shift();
  if (waiter) { clearTimeout(waiter.timer); waiter.resolve(true); return; }
  checksInProgress = Math.max(0, checksInProgress - 1);
}

// B1: every query carries a server-side statement_timeout via PGOPTIONS
// (4s normally, 9s for report reads) so a runaway query dies in Postgres,
// not only when the psql child is killed.
const reportQueryOptions = {timeout:10000, statementTimeoutMs:9000};

function query(sql, options = {}) {
  const {statementTimeoutMs = 4000, env: extraEnv, ...execOptions} = options;
  const pgOptions = [process.env.PGOPTIONS, '-c statement_timeout=' + statementTimeoutMs]
    .filter(Boolean).join(' ');
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.VIDYANIDHI_PSQL_BIN || '/usr/bin/psql', [
      '-X', '-w', '-A', '-t', '-q', '-h', process.env.VIDYANIDHI_DB_HOST || '/var/run/postgresql',
      ...(process.env.VIDYANIDHI_DB_PORT ? ['-p', process.env.VIDYANIDHI_DB_PORT] : []),
      '-U', process.env.VIDYANIDHI_DB_USER || 'vidyanidhi',
      '-d', databaseName(), '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    ], { timeout:5000, maxBuffer:10*1024*1024, ...execOptions,
      env:{...process.env, ...extraEnv, PGOPTIONS:pgOptions} }, (error, stdout, stderr) => {
      if (error) {
        error.databaseCode = /ERROR:\s+([0-9A-Z]{5}):/.exec(stderr)?.[1];
        reject(error);
      }
      else resolve(stdout.trim());
    });
    child.stdin.on('error', reject);
    child.stdin.end(sql + '\n');
  });
}

function validEmail(email) {
  return Boolean(email && email.length <= 254 && /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email));
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const digest = await deriveKey(password, salt, 64, scryptOptions);
  return ['scrypt', 32768, 8, 3, salt.toString('hex'), digest.toString('hex')].join('$');
}

async function verifyPassword(password, storedHash) {
  const match = /^scrypt\$32768\$8\$3\$([0-9a-f]{32})\$([0-9a-f]{128})$/.exec(storedHash ?? '');
  const salt = match ? Buffer.from(match[1], 'hex') : Buffer.alloc(16);
  const expected = match ? Buffer.from(match[2], 'hex') : Buffer.alloc(64);
  const computed = await deriveKey(password, salt, 64, scryptOptions);
  return timingSafeEqual(computed, expected) && Boolean(match);
}

function render(content, photoLayout = '') {
  return '<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>বিদ্যানিধি</title>' + fontPreload + favicon + (photoLayout ? '<link rel="stylesheet" href="'+workspaceStyleUrl+'">' : '') + '<style>' +
    ':root{font-family:var(--brand-font);color:var(--ink);background:var(--canvas)}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem;background:radial-gradient(44rem 26rem at 108% -12%,#12a37c2e,transparent 62%),radial-gradient(36rem 22rem at -12% 108%,#c9a24a26,transparent 60%),linear-gradient(160deg,#07392c,var(--brand-950))}main{width:min(100%,28rem);background:linear-gradient(180deg,#fff,#fbfdfc);border:1px solid #ffffff;padding:2.1rem;border-radius:1.7rem;box-shadow:0 2rem 5rem #00000066,0 0 0 1px #c9a24a40}.screen-motto{color:var(--gold-700);letter-spacing:.04em}h1{margin:0 0 .3rem;font-size:2.1rem;letter-spacing:-.02em;color:var(--brand-900)}h2{font-size:1.15rem;margin:0 0 1.4rem;font-weight:500}label{display:block;margin:1rem 0 .35rem;font-weight:750;color:var(--brand-900)}input,button{width:100%;font:inherit;min-height:3.3rem;padding:.7rem .95rem;border-radius:.95rem}input{border:1.5px solid var(--input-border);background:#fcfefd}input:focus{outline:none;border-color:var(--brand-700);box-shadow:0 0 0 4px #12a37c2e}button{margin-top:1.35rem;border:0;border-radius:999px;color:white;background:var(--gradient-brand);font-weight:850;cursor:pointer;box-shadow:0 14px 30px #0a5c4640;transition:transform 160ms,filter 160ms}button:hover{filter:brightness(1.09);transform:translateY(-2px)}a{color:var(--brand-700);text-underline-offset:.2em}input:focus-visible,button:focus-visible{outline:3px solid var(--gold-500);outline-offset:3px}p[role=alert]{color:var(--danger)}@media print{.screen-motto{display:none}}@media (prefers-reduced-motion:no-preference){main{animation:auth-rise 560ms cubic-bezier(.22,1,.36,1) both}@keyframes auth-rise{from{opacity:0;transform:translateY(1rem)}to{opacity:1;transform:none}}}' + '</style><main'+(photoLayout ? ' class="'+photoLayout+'"' : '')+'><p class="screen-motto">' + motto + '</p><h1>বিদ্যানিধি</h1>' + content + '</main></html>';
}

// Original 256px seal from public/favicon.ico in psd529/bidyanidhi-shobhano-epro-237d929e at 7104d93.
const logoBytes = Buffer.from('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', 'base64');
const logoPath = '/assets/vidyanidhi-seal.png';
const fontPath = '/assets/fonts/noto-sans-bengali-v33.woff2';
const workspaceStylePath = '/assets/app.css';
const workspaceStyle = readFileSync(new URL('./assets/app.css', import.meta.url));
const workspaceStyleUrl = workspaceStylePath + '?v=' + createHash('sha256').update(workspaceStyle).digest('hex').slice(0,12);
const installManifestPath = '/app.webmanifest';
const installIconSizes = [192, 512];
const installIconPath = size => '/assets/app-icon-'+size+'.png';
const installManifest = Buffer.from(JSON.stringify({
  id:'/', name:'বিদ্যানিধি অফিস', short_name:'বিদ্যানিধি', lang:'bn', start_url:'/office',
  scope:'/', display:'standalone', theme_color:'#083a2c', background_color:'#06231b',
  icons:installIconSizes.map(size=>({src:installIconPath(size),sizes:size+'x'+size,type:'image/png'})),
}));
const installHead = '<link rel="manifest" href="'+installManifestPath+'">'+
  '<link rel="apple-touch-icon" href="'+installIconPath(192)+'">';
const workspaceAssets = new Map([
  [installManifestPath, {body:installManifest,type:'application/manifest+json; charset=utf-8'}],
  ...installIconSizes.map(size=>[installIconPath(size),{
    body:readFileSync(new URL('.'+installIconPath(size),import.meta.url)),type:'image/png',
  }]),
  [workspaceStylePath, { body:workspaceStyle, type:'text/css; charset=utf-8' }],
  [fontPath, { body:readFileSync(new URL('./assets/fonts/noto-sans-bengali-v33.woff2', import.meta.url)), type:'font/woff2' }],
]);
const brandStyle = '<style>@view-transition{navigation:auto}@font-face{font-family:"Noto Sans Bengali";font-style:normal;font-weight:100 900;font-display:swap;src:url('+fontPath+') format("woff2");unicode-range:U+0951-0952,U+0964-0965,U+0980-09FE,U+1CD0,U+1CD2,U+1CD5-1CD6,U+1CD8,U+1CE1,U+1CEA,U+1CED,U+1CF2,U+1CF5-1CF7,U+200C-200D,U+20B9,U+25CC,U+A8F1,U+11DF0-11DF1}:root{  --brand-950:#03130e;--brand-900:#06231b;--brand-800:#083a2c;--brand-700:#0a5c46;--brand-500:#12a37c;--brand-300:#6fd3b2;--brand-100:#e2f4ec;  --gold-300:#e8cf8f;--gold-500:#c9a24a;--gold-700:#9a7424;--glass:rgba(255,255,255,.72);--ink:#10201b;--muted:#47645b;--line:#d7e5dd;--paper:#fff;--canvas:#edf3ef;  --danger:#a82134;--warning:#805402;--success:#0f7a52;--input-border:#7fa393;  --radius-sm:.7rem;--radius:1.1rem;--radius-lg:1.6rem;  --shadow-1:0 1px 2px #06231b0d,0 10px 30px #06231b0f;  --shadow-2:0 6px 18px #06231b1a,0 24px 55px #06231b1f;  --shadow-gold:0 10px 30px #c9a24a33;  --gradient-brand:linear-gradient(120deg,var(--brand-800),var(--brand-700) 52%,#0d8a68);  --gradient-aurora:linear-gradient(100deg,var(--brand-500),#2bb3a3 42%,var(--gold-500));  --ease-out:cubic-bezier(.22,1,.36,1);--ease-spring:cubic-bezier(.34,1.56,.64,1);--ease-emph:cubic-bezier(.2,0,0,1);--ease-in:cubic-bezier(.4,0,1,1);  --t-fast:120ms;--t-base:260ms;--t-slow:460ms;--t-xslow:520ms;--t-hero:800ms;  --shadow-3:0 10px 30px #0b2e261f,0 30px 60px #0b2e2614;--glow-gold:0 0 0 1px #c9a24a66,0 8px 24px #c9a24a33;  --brand-ink:var(--brand-900);--brand-action:var(--brand-700);--brand-accent:var(--gold-500);--brand-focus:var(--brand-500);--brand-font:"Noto Sans Bengali","Nirmala UI",system-ui,sans-serif}</style>';
const favicon = '<link rel="icon" type="image/png" href="' + logoPath + '">' + brandStyle;
const fontPreload = '<link rel="preload" href="' + fontPath + '" as="font" type="font/woff2" crossorigin>';
const printWatermark = '<img class="print-watermark" src="' + logoPath + '" alt="" aria-hidden="true">';
const watermarkStyle = '.print-watermark{display:none}@media print{.print-watermark{display:block;position:fixed;' +
  'inset:0;margin:auto;width:65mm;height:65mm;opacity:.09;pointer-events:none;z-index:1}}';
const motto = 'শ্রীশ্রী গুরু-গৌরাঙ্গ জয়তঃ';

const societyName = 'বিদ্যানিধি সঞ্চয় ও ঋণদান সমবায় সমিতি লিমিটেড';

function renderAuth(content) {
  return `<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${societyName}</title>
  ${fontPreload}
  ${favicon}
  ${installHead}
  <style>
    #install-app[hidden],#install-done[hidden],#install-help[hidden]{display:none}
    .install-app-button{margin:.4rem 0 1rem}
    #install-help{padding:.85rem 1rem;border:1px solid #ccdcd2;border-radius:.85rem;background:#f4faf6}
    #install-help summary{font-weight:750;cursor:pointer}
    #install-help dt{font-weight:750;margin:.65rem 0 .15rem}
    #install-help dd{margin:0}
    dialog.logout-finale[open]{position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;box-sizing:border-box;border:0;margin:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:.85rem;background:radial-gradient(ellipse at 50% 45%,#126451,#092f28 75%);color:white;text-align:center}
    .logout-finale strong{display:grid;place-items:center;background:linear-gradient(135deg,#edcf78,#be9940);color:#103d33;border-radius:26%;width:2em;height:2em;font-size:clamp(2rem,5vw,3.5rem);box-shadow:0 0 0 .55rem #eacb6f26,0 .7rem 2rem #001b1466}
    .logout-finale b{font-size:clamp(2.1rem,5vw,3.4rem)}
    .logout-finale span{color:#e1c36f;font-size:1.2rem}
    .logout-finale button{color:white;background:transparent;border:1px solid #ffffff70;border-radius:2rem;width:auto;padding:.6rem 1.5rem}
    @media(prefers-reduced-motion:no-preference){
      .logout-finale[open]{animation:logout-fade .7s ease-out both}
      .logout-finale strong{animation:logout-rise 1s .6s both}
      .logout-finale b{animation:logout-rise .8s 1.5s both}
      .logout-finale span{animation:logout-rise .8s 2.2s both}
    }
    @keyframes logout-fade{from{opacity:0}to{opacity:1}}
    @keyframes logout-rise{from{opacity:0;transform:translateY(.6rem) scale(.9)}to{opacity:1;transform:none}}

    :root {
      font-family: var(--brand-font);
      color: var(--ink);
      background: var(--brand-900);
      line-height: 1.55;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: clamp(1rem, 4vw, 3rem);
      background:
        radial-gradient(60rem 45rem at 64% 35%, #0b6350, transparent 80%),
        linear-gradient(140deg, #0d3026, #0d3d31 74%);
    }
    main {
      width: min(100%, 76rem);
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap:clamp(1.5rem,5vw,5rem); align-items:center;
      align-items: stretch;
      border: 0; background: transparent; box-shadow: none; overflow: visible;
    }
    header {
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: clamp(2rem, 5vw, 4rem);
      color: #f4faf5;
      position: relative; isolation: isolate; overflow: hidden;
background: transparent;
    }
    .mark {
      display: block; width: clamp(3.2rem, 6vw, 5rem); height: auto;
      aspect-ratio: 1; object-fit: contain; background: #e9cb78; padding: .3rem;
      margin-bottom: .75rem; border-radius: 1rem;
      box-shadow: 0 0 0 2px #c9a24a99, 0 1rem 2.6rem #00000066;
    }
    .invocation { margin: 0 0 .55rem; color: var(--gold-300); font-size: .95rem; letter-spacing: .04em; }
    .auth-points { margin: 1.15rem 0 0; color: #cdeadd; font-size: .98rem; }
    .auth-points b { color: #fff; }
    .auth-tagline { color: #edcf82; margin: .5rem 0; }
    h1 { margin: 0; max-width: 14ch; font-size: clamp(2.2rem, 4.6vw, 4.2rem); line-height: 1.22; font-weight:950; }
    section { position:relative; isolation:isolate; padding: clamp(1.25rem, 3vw, 2.5rem); color:#12352a; background:#fff; border:1px solid #d9c58e; border-radius:1.2rem; box-shadow:0 1.8rem 4rem #001c1450; } section p{color:#53695f} section label{color:#12352a} section input{color:#12352a;background:#f7faf8;border-color:#cfd8cf} .remember-row{display:flex;align-items:center;gap:.6rem;font-weight:650} .remember-row input{width:1.25rem;min-height:1.25rem;accent-color:#0a6b4f} .lock-note{text-align:center;font-size:.9rem}
    h2 { margin: 0; font-size: clamp(1.45rem, 2.2vw, 1.85rem); line-height: 1.35; }
    p { margin: .5rem 0 1.2rem; color: #cdeadd; }
    label { display: block; margin: 1.1rem 0 .4rem; font-weight: 750; color: #d8f0e4; }
    input, select, button { width: 100%; min-height: 3.35rem; border-radius: .95rem; font: inherit; }
    input, select { padding: .7rem .95rem; border: 1.5px solid #ffffff40; color: #fff; background: #04291f80;
      transition: border-color 160ms, box-shadow 160ms, background 160ms; }
    input:focus, select:focus { outline: none; border-color: #c9a24a; background: #fff;
      box-shadow: 0 0 0 3px #f0d48a40, 0 0 28px #f0d48a66; }
    input:focus-visible, select:focus-visible, button:focus-visible { outline: 3px solid var(--gold-500); outline-offset: 3px; }
    button { margin-top: 1.4rem; padding: .75rem 1rem; border: 0; border-radius: .7rem;
      background: linear-gradient(100deg,#f0d48a,#c9a24a); color: #17301f; font-weight: 850; cursor: pointer;
      box-shadow: 0 14px 30px #0a5c4640, inset 0 1px 0 #ffffff40;
      transition: transform 160ms cubic-bezier(.22,1,.36,1), filter 160ms, box-shadow 160ms; }
    button:hover { filter: brightness(1.09); transform: translateY(-2px); box-shadow: 0 18px 38px #0a5c464d; }
    button:active { transform: scale(.98); }
    @media (prefers-reduced-motion: no-preference) {
      main { animation: auth-rise 620ms cubic-bezier(.22,1,.36,1) both; } section { animation: auth-portal 760ms cubic-bezier(.22,1,.36,1) both; } @keyframes auth-portal { from { opacity:.55; transform:translateY(.7rem) scale(.985); filter:blur(2px); } to { opacity:1; transform:none; filter:none; } }
      .mark { animation: auth-seal 900ms cubic-bezier(.34,1.56,.64,1) both; }
      @keyframes auth-rise { from { opacity: 0; transform: translateY(1.1rem) scale(.99); } to { opacity: 1; transform: none; } }
      @keyframes auth-seal { from { opacity: 0; transform: translateY(.6rem) rotate(-5deg) scale(.92); } to { opacity: 1; transform: none; } }
    }
    section::before { content:''; position:absolute; inset:-1px; border-radius:inherit; padding:1.5px; pointer-events:none;
      background:conic-gradient(from var(--auth-angle,0deg),transparent 0 62%,#f0d48a 78%,#fff6d8 84%,transparent 96%);
      -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0); -webkit-mask-composite:xor; mask-composite:exclude; }
    @property --auth-angle { syntax:'<angle>'; initial-value:0deg; inherits:false; }
    @media (prefers-reduced-motion: no-preference) { section:focus-within::before { animation:auth-border-travel 2.4s linear infinite; } section:has(p[role="alert"]) { animation:auth-shake 300ms ease-in-out; } @keyframes auth-shake { 20%,60%{transform:translateX(-5px)} 40%,80%{transform:translateX(5px)} }
      @keyframes auth-border-travel { to { --auth-angle:360deg; } } }
    p[role="alert"] { color: #922536; }
    a { color: #115c47; }
    h3 { margin-bottom: .35rem; }
    ul { padding-inline-start: 1.2rem; overflow-wrap: anywhere; }
    #password-rule { margin: .35rem 0 0; font-size: .88rem; }
    .password-field { position:relative; }
    .password-field input { padding-right:5.2rem; }
    .password-toggle { position:absolute; right:.45rem; top:50%; translate:0 -50%; width:auto; min-height:2.4rem; margin:0; padding:.35rem .8rem; font-size:.9rem; }
    .forgot-password { margin-top:1.2rem; padding:.9rem 1rem; border:1px solid #d7e5dd; border-radius:.9rem; background:#fff; color:#12352a; } .forgot-password strong{color:#0a5c46} .password-hint{margin:.5rem 0 0;font-size:.9rem}
    
    .forgot-password p { margin:.5rem 0 0; }
    @media print { .invocation { display: none; } }
    @media (max-width: 650px) {
      main { grid-template-columns: minmax(0, 1fr); max-width: 31rem; gap:1rem; }
      header { padding: .75rem .25rem .3rem; display:grid; grid-template-columns:auto 1fr; gap:.15rem .85rem; align-items:center; }
      .mark { grid-row:1/4; width:3.4rem; margin:0; }
      .invocation { margin:0; font-size:.77rem; }
      h1 { max-width:none; font-size:1.65rem; }
      .auth-tagline { margin:0; font-size:.86rem; }
      .auth-points { display:none; }
    }
    @media screen and (min-width:900px) and (prefers-reduced-motion:no-preference) {
      header { position:relative; isolation:isolate; overflow:hidden; }
      header::before { content:''; position:absolute; z-index:-1; inset:-20%; background:radial-gradient(ellipse at 30% 10%,var(--brand-500),transparent 58%); opacity:.24; animation:login-light 12s var(--ease-out) alternate infinite; }
      @keyframes login-light { from { transform:translateX(-8%); } to { transform:translateX(10%); } }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <img class="mark" src="${logoPath}" alt="" width="96" height="96">
      <p class="invocation">${motto}</p>
      <h1>বিদ্যানিধি</h1>
      <p class="auth-tagline">সমিতির প্রতিটি টাকার নির্ভুল হিসাব</p>
      <p class="auth-points">সঞ্চয় · ঋণ · আদায় · ক্যাশবুক · রিপোর্ট</p>
    </header>
    <section aria-labelledby="auth-heading">${content}</section>
  </main>
</body>
</html>`;
}

const officeRoles = { admin: 'অ্যাডমিন', manager: 'ম্যানেজার', credit_officer: 'ক্রেডিট অফিসার' };

// Bengali display formatting for user-visible money/dates. CSV/TSV exports and
// date-input values stay ISO on purpose; only rendered text goes through here.
const bnNumberFormat = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
function bnNum(value) {
  const number = Number(value);
  return Number.isFinite(number) ? bnNumberFormat.format(number) : '—';
}
function bnTaka(value) {
  if (value === null || value === undefined || value === '') return '—';
  const number = Number(value);
  return Number.isFinite(number) ? '৳' + bnNumberFormat.format(number) : '—';
}
function bnDay(value) {
  if (!value) return '—';
  const date = new Date(String(value).slice(0,10) + 'T00:00:00Z');
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('bn-BD',{dateStyle:'long',timeZone:'Asia/Dhaka'}).format(date)
    : String(value);
}
function bnDateTime(value) {
  if (!value) return '—';
  const wall = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(String(value));
  if (wall) {
    // Stored as Asia/Dhaka wall time text; format in UTC so the clock digits
    // stay exactly as recorded, only the language changes.
    const date = new Date(wall[1] + 'T' + wall[2] + ':' + wall[3] + ':00Z');
    return new Intl.DateTimeFormat('bn-BD',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:'UTC'}).format(date);
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('bn-BD',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:'Asia/Dhaka'}).format(date)
    : String(value);
}

// One task-based shell for every role. The nine sections are the product map;
// role filtering only removes work a role cannot open. Existing routes and
// server-side authorization stay unchanged.
import { AsyncLocalStorage } from 'node:async_hooks';
const permissionContext=new AsyncLocalStorage();
const permissionLabels={
  "collection.entry": "আদায় এন্ট্রি",
  "member.create": "নতুন সদস্য",
  "loan.apply": "ঋণ আবেদন",
  "loan.approve": "ঋণ অনুমোদন",
  "loan.disburse": "ঋণ বিতরণ ও বীমা",
  "cashbook.view": "ক্যাশবুক দেখা",
  "expense.entry": "খরচ এন্ট্রি",
  "payable.post": "মাসিক দায় পোস্ট",
  "day.close": "দিন বন্ধ",
  "collection.mobile": "মোবাইলে আদায়",
  "audit.view": "অডিট লগ দেখা",
  "report.view": "বকেয়া ও ডিপিএস/এফডিআর রিপোর্ট"
};
const pageGrants=new Map(Object.entries({
 '/collection':'collection.entry','/collection/quick':'collection.entry','/members/collection':'collection.entry',
 '/loans/new':'loan.apply','/reports/expenses':'expense.entry','/reports/expenses/receipt':'expense.entry',
 '/reports/monthly-payables':'payable.post','/reports/closing':'day.close','/reports/audit':'audit.view',
 '/reports/cashbook':'cashbook.view','/reports/loan-arrears':'report.view','/reports/term-deposits':'report.view',
 '/reports/annual':'report.view','/members/import':'member.create','/members/nid':'member.create',
 '/members/quick-assignment':'member.assign'
}));
// member.assign is not a staff_permissions key: it mirrors the admin-set
// staff_accounts.can_manage_assignments flag so the sidebar never offers a
// manager a page that would answer 403.

function permits(key){
 const grants=permissionContext.getStore();
 return !key || !grants || grants.has(key);
}
const workspaceSections = [
  {key:'today', label:'ড্যাশবোর্ড', icon:'⌂', primary:true, items:[
    ['today-admin','/office/admin-dashboard','আজকের কাজ',['admin']],
    ['today-office','/office','আজকের কাজ',['manager','credit_officer']],
  ]},
  {key:'members', label:'সদস্য', icon:'♧', primary:true, items:[
    ['members','/members','সদস্য তালিকা'],
    ['assignment','/members/quick-assignment','দ্রুত সদস্য বরাদ্দ',['admin','manager']],
  ]},
  {key:'collection', label:'আদায়', icon:'◎', primary:true, items:[
    ['collection','/collection','আদায় এন্ট্রি'],
    ['alert-pending','/reports/daily?pending=1','রসিদ পোস্ট বাকি — হিসাব মেলাতে দেখুন'],
  ]},
  {key:'loans', label:'ঋণ', icon:'▤', primary:true, items:[
    ['loans','/loans','আবেদন ও চক্র'],
    ['loan-approval','/loans/second','বড় ঋণ অনুমোদন',['admin']],
    ['arrears','/reports/loan-arrears','ঋণের বকেয়া',['admin','manager']],
    ['alert-loans','/loans?pending=1','ঋণ সিদ্ধান্ত বাকি — আবেদন দেখুন'],
  ]},
  {key:'deposits', label:'সঞ্চয় ও বিনিয়োগ', icon:'◍', items:[
    ['savings','/members?view=savings','সদস্যভিত্তিক সঞ্চয়'],
    ['deposits','/reports/term-deposits','ডিপিএস ও এফডিআর',['admin','manager']],
    ['alert-settlement','/reports/term-deposits/settlements','নিষ্পত্তি অনুমোদন বাকি — প্রস্তাব দেখুন',['admin','manager']],
  ]},
  {key:'accounts', label:'হিসাব', icon:'▦', items:[
    ['cashbook','/reports/cashbook','ক্যাশবুক',['admin','manager']],
    ['expenses','/reports/expenses','খরচ এন্ট্রি ও অনুমোদন',['admin','manager']],
    ['payables','/reports/monthly-payables','মাসিক খরচ ও দায়',['admin','manager']],
    ['opening','/reports/opening-balances','প্রারম্ভিক হিসাব',['admin']],
    ['closing','/reports/closing','হিসাব সমাপনী',['admin','manager']],
  ]},
  {key:'reports', label:'রিপোর্ট', icon:'▥', items:[
    ['collection-report','/reports/daily','আজকের রসিদ'],
    ['annual','/reports/annual','বার্ষিক অডিট',['admin','manager']],
  ]},
  {key:'administration', label:'প্রশাসন', icon:'⚙', items:[
    ['officers','/office/admin/officers-permissions','অফিসার ও পারমিশন',['admin']],
    ['staff','/office/staff-pins','স্টাফ ও PIN',['admin','manager']],
    ['audit','/reports/audit','অডিট লগ',['admin','manager']],
    ['calendar','/office/calendar','সমিতির ক্যালেন্ডার',['admin','manager']],
    ['settings','/office/admin-dashboard?view=settings','সেটিংস',['admin']],
  ]},
];

const navigationAliases = {
  office:'today-office',
  'admin-dashboard':'today-admin',
  reports:'collection-report',
  'admin-settings':'settings',
};

// Dashboard actions and alerts must obey the same permission and role rules
// as the corresponding workspace destinations.
function workspaceLinkAllowed(role, href) {
  const path=href.split(/[?#]/,1)[0];
  const destinations=workspaceSections.flatMap(section=>section.items)
    .filter(([,url])=>url.split('?')[0]===path);
  return (role==='admin'||permits(pageGrants.get(path))) &&
    (!destinations.length||destinations.some(([, , ,roles])=>!roles||roles.includes(role)));
}

function visibleWorkspaceSections(role) {
  return workspaceSections.map(section => ({
    ...section,
    items:section.items.filter(([,href,,roles]) => (!roles || roles.includes(role)) && permits(pageGrants.get(href.split('?')[0]))),
  })).filter(section => section.items.length);
}

function activeWorkspaceSection(role, active) {
  const current = navigationAliases[active] || active;
  return visibleWorkspaceSections(role).find(section =>
    section.items.some(([key]) => key === current))?.key || '';
}

function sectionNavigation(role, active, {moreOnly = false, expandAll = false, skipHrefs = null} = {}) {
  const current = navigationAliases[active] || active;
  const sections = visibleWorkspaceSections(role)
    .filter(section => !moreOnly || !section.primary);
  return sections.map(section => {
    const items = skipHrefs ? section.items.filter(([,href]) => !skipHrefs.has(href)) : section.items;
    if (!items.length) return '';
    const isCurrent = items.some(([key]) => key === current);
    const open = expandAll || (role==='credit_officer' && section.key==='loans');
    const links = items.map(([key,href,label]) =>
      '<a class="section-link" href="'+href+'"'+(key===current?' aria-current="page"':'')+(section.key==='alerts'?' data-alert-key="'+key+'"':'')+'>'+
      '<span>'+label+'</span>'+(section.key==='alerts'?'<span class="alert-count" hidden></span>':'')+'</a>').join('');
    if (skipHrefs?.has(section.items[0][1])) return links;
    return '<details class="nav-group section-group '+(section.primary?'is-primary':'is-secondary')+(isCurrent?' is-current':'')+'" data-section="'+section.key+'"'+
      (open?' open':'')+'><summary><span class="desk-nav-icon" aria-hidden="true">'+section.icon+'</span>'+
      '<span class="section-label">'+section.label+'</span></summary><div>'+links+'</div></details>';
  }).join('');
}

function simpleNavigation(role, active) {
  const current = navigationAliases[active] || active;
  return visibleWorkspaceSections(role).map(({key,label,icon,items})=>{
    const [[first,href],...rest]=items;
    const selected=rest.some(([id])=>id===current);
    const main='<a class="simple-nav-item" data-simple="'+key+'" href="'+href+'"'+
      (first===current?' aria-current="page"':selected?' aria-current="true"':'')+
      '><span class="simple-nav-icon" aria-hidden="true">'+icon+'</span><span>'+label+'</span></a>';
    if(!rest.length)return main;
    return '<div class="desk-section">'+main+'<details'+(selected?' open':'')+'><summary aria-label="'+label+' বিভাগ খুলুন">⌄</summary>'+
      rest.map(([id,path,text])=>'<a data-simple="'+id+'" href="'+path+'"'+(id===current?' aria-current="page"':'')+'>'+text+'</a>').join('')+
      '</details></div>';
  }).join('');
}

function mobileWorkspaceNavigation(role, active) {
  const current = navigationAliases[active] || active;
  const currentSection = activeWorkspaceSection(role, active);
  const sections = visibleWorkspaceSections(role);
  const credit = role==='credit_officer';
  const onBar = section => section.primary && !(credit && section.key==='loans');
  const tabs = sections.filter(onBar).map(section => {
    const [key,href] = section.items[0];
    const currentAttribute = key===current ? ' aria-current="page"'
      : section.key===currentSection ? ' aria-current="true"' : '';
    return '<a class="mobile-tab" href="'+href+'"'+currentAttribute+'>'+
      '<span class="mobile-tab-icon" aria-hidden="true">'+section.icon+'</span>'+(credit && section.key==='today'?'হোম':section.key==='today'?'আজকের কাজ':section.label)+'</a>';
  });
  const moreCurrent = sections.some(section => !onBar(section) && section.key===currentSection);
  return '<nav class="mobile-navigation'+(credit?' mobile-navigation-credit':'')+'" aria-label="মোবাইল নেভিগেশন">'+tabs.join('')+
    '<details class="mobile-more"'+(moreCurrent?' data-current':'')+'><summary class="mobile-tab">'+
    '<span class="mobile-tab-icon" aria-hidden="true">⋯</span><span class="mobile-more-label">আরও</span><span class="mobile-close-label">বন্ধ</span></summary>'+
     '<div class="mobile-menu-panel"><div class="mobile-menu-heading"><strong>আরও কাজ</strong><small>প্রয়োজনীয় বিভাগ বেছে নিন</small></div>'+
    '<div class="nav section-nav">'+sectionNavigation(role,active,{skipHrefs:new Set(sections.filter(onBar).map(section=>section.items[0][1]))})+'</div></div></details></nav><script>'+mobileNavigationScript+'</script>';
}

function enhanceMobileNavigation() {
  const bar=document.querySelector('.mobile-navigation');
  const menu=bar.querySelector('.mobile-more');
  const summary=menu.querySelector('summary');
  const close=()=>{ menu.open=false; };
  document.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&menu.open) {
      close();
      summary.focus();
    }
  });
  document.addEventListener('click',event=>{ if(menu.open&&!bar.contains(event.target))close(); });
  window.addEventListener('pagehide',close);
  const handle=menu.querySelector('.mobile-menu-heading'); let touchY=null,touchX=null;
  handle.addEventListener('touchstart',e=>{touchY=e.touches[0].clientY;},{passive:true});
  handle.addEventListener('touchend',e=>{if(touchY!==null&&e.changedTouches[0].clientY-touchY>64){close();summary.focus();}touchY=null;},{passive:true});
  handle.addEventListener('touchcancel',()=>{touchY=null;},{passive:true});
  bar.addEventListener('touchstart',e=>{touchX=e.touches[0].clientX;},{passive:true});
  bar.addEventListener('touchend',e=>{if(touchX===null||menu.open)return;const dx=e.changedTouches[0].clientX-touchX;touchX=null;if(Math.abs(dx)<64)return;const tabs=[...bar.querySelectorAll(':scope > a.mobile-tab')];const i=tabs.findIndex(t=>t.hasAttribute('aria-current'));const next=tabs[i+(dx<0?1:-1)];if(next)location.href=next.href;},{passive:true});
  matchMedia('(max-width:720px)').addEventListener('change',close);
}

const mobileNavigationScript=inlineFunctionScript(enhanceMobileNavigation);
const mobileNavigationHash=createHash('sha256').update(mobileNavigationScript).digest('base64');

const officeSessionMeta = '<meta name="office-session" content="">';

function protectOfficeForms() {
  let [account, remaining, scope] = document.querySelector('meta[name="office-session"]').content.split(':');
  if (!account) return;
  const warningTime = 60000;
  let locked=false,protectExpired=()=>{};
  const ring=document.createElement('span');
  ring.className='session-ring';
  ring.setAttribute('aria-hidden','true');
  const notice = document.createElement('section');
  notice.className = 'session-notice';
  notice.hidden = true;
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  const keep = document.createElement('button');
  keep.type = 'button';
  keep.textContent = 'সেশন চালু রাখুন';
  const signIn = document.createElement('a');
  const recoveryParams=new URLSearchParams({next:location.pathname+location.search});
  if(document.body.dataset.lockEmail) recoveryParams.set('email',document.body.dataset.lockEmail);
  signIn.href = '/login?' + recoveryParams;
  signIn.target = '_blank';
  signIn.rel = 'noopener';
  signIn.textContent = 'নতুন ট্যাবে লগইন করুন';
  signIn.hidden = true;
  notice.append(ring,message, keep, signIn);
  document.getElementById('main-content').prepend(notice);

  let deadline = Date.now() + Number(remaining);
  let timer;
  let pending;
  let needsLogin = false;
  let nextActivityCheck = 0;
  let sending = false;
  let resume;
  let busy;
  let busyForm;

  const show = (text, login = false) => {
    message.textContent = text;
    ring.hidden=true;
    signIn.hidden = !login;
    keep.hidden = login;
    notice.hidden = false;
  };
  const tick = () => {
    clearTimeout(timer);
    if(locked)return;
    const time = deadline - Date.now();
    if (time <= 0) {
      needsLogin = true; protectExpired();
      show('সেশনের মেয়াদ শেষ। এই ট্যাব খোলা রাখুন। নতুন ট্যাবে একই অ্যাকাউন্টে লগইন করে এখানে ফিরে জমা দিন।', true);
    } else if (time <= warningTime) {
      show('১ মিনিটের মধ্যে সেশন শেষ হবে। খসড়া রেখে একই অ্যাকাউন্টে আবার লগইন করুন।',true);
      const secs=Math.ceil(time/1000);
      ring.hidden=false;
      ring.textContent=(Math.floor(secs/60)+':'+String(secs%60).padStart(2,'0')).replace(/\d/g,d=>'০১২৩৪৫৬৭৮৯'[d]);
      ring.style.setProperty('--left',time/warningTime*360+'deg');
      timer = setTimeout(tick, Math.min(time,1000));
    } else {
      if (!sending) notice.hidden = true;
      timer = setTimeout(tick, time - warningTime);
    }
  };
  async function checkSession(renew = false) {
    if (pending) {
      const current = await pending;
      if (!renew || !current) return current;
    }
    const check = (async () => {
      try {
        const response = await fetch('/office/session' + (renew ? '?continue=1' : ''), {
          method: 'POST', headers: { 'X-Office-Account': account }, signal: AbortSignal.timeout(8000),
        });
        if (response.status === 401 || response.status === 409) {
          clearTimeout(timer);
          needsLogin = true; protectExpired();
          show(response.status === 409
            ? 'অন্য অ্যাকাউন্ট চালু আছে। এই ফর্ম জমা দিতে নতুন ট্যাবে আগের অ্যাকাউন্টে লগইন করুন।'
            : 'সেশনের মেয়াদ শেষ। এই ট্যাব খোলা রাখুন। নতুন ট্যাবে একই অ্যাকাউন্টে লগইন করে এখানে ফিরে জমা দিন।', true);
          return false;
        }
        if (!response.ok) throw Error();
        const state=await response.json();
        if(scope && state.scope && state.scope!==scope && !locked){
          needsLogin=true;
          protectExpired();
          return false;
        }
        scope=state.scope||scope;
        deadline = Date.now() + state.remaining;
        needsLogin = false;
        tick();
        return true;
      } catch {
        show('সংযোগ যাচাই করা যায়নি। লেখা এই ট্যাবে আছে। সংযোগ ফিরে এলে আবার চেষ্টা করুন।');
        return false;
      }
    })();
    pending = check;
    try { return await check; }
    finally { if (pending === check) pending = null; }
  }
  keep.addEventListener('click', () => checkSession(true));
  window.addEventListener('focus', () => {
    checkSession();
  });
  document.addEventListener('input', event => {
    if (event.isTrusted && event.target.form?.method === 'post' &&
        !needsLogin && !pending && Date.now() >= Math.max(deadline - warningTime, nextActivityCheck)) {
      nextActivityCheck = Date.now() + 15000;
      checkSession(true);
    }
  });
  const clearBusy = () => {
    busy?.removeAttribute('aria-disabled');
    busy?.classList.remove('is-busy');
    busy?.removeAttribute('aria-busy');
    busyForm?.removeAttribute('aria-busy');
    busy = null;
    busyForm = null;
    sending = false;
  };
  window.addEventListener('pageshow', event => {
    if (event.persisted) { clearBusy(); checkSession(); }
  });
  document.addEventListener('submit', async event => {
    const form = event.target;
    const submitter = event.submitter;
    if(locked){event.preventDefault();return;}
    if (event.defaultPrevented || form === resume ||
        (submitter?.getAttribute('formmethod') || form.method) !== 'post') return;
    const action = new URL(submitter?.getAttribute('formaction') || form.action, location.href);
    if (action.origin !== location.origin || action.pathname === '/logout') return;
    if (action.pathname === '/photo-transfer/start' && form.elements.namedItem('direct')) {
      form.elements.namedItem('direct').value = matchMedia('(max-width: 720px)').matches ? '1' : '';
    }
    event.preventDefault();
    if (sending) return;
    sending = true;
    busy = submitter;
    busyForm = form;
    busy?.setAttribute('aria-disabled', 'true');
    busy?.classList.add('is-busy');
    busy?.setAttribute('aria-busy', 'true');
    form.setAttribute('aria-busy', 'true');
    show('সেশন যাচাই হচ্ছে…');
    if (!await checkSession(true)||locked) {
      clearBusy();
      notice.scrollIntoView({block:'nearest'});
      return;
    }
    show('সংরক্ষণ হচ্ছে…');
    keep.hidden = true;
    resume = form;
    let submitted;
    form.addEventListener('submit', next => { submitted = next; }, {once:true});
    try { form.requestSubmit(submitter || undefined); }
    finally { resume = null; }
    if (!submitted || submitted.defaultPrevented) {
      clearBusy();
      tick();
    }
  });
  tick();
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    // M0 digit odometer: each Bengali digit rolls in its own column,
    // 40ms stagger from the right, 900ms. The server text is the truth:
    // aria-label carries it during the roll and the exact text is
    // restored when the roll ends.
    for (const el of document.querySelectorAll('.dashboard-kpis dd > span,.admin-kpis dd,.tree-core strong')) {
      const original = el.textContent.trim();
      if (!/[০-৯]/.test(original) || !/^(৳?-?[০-৯][০-৯,]*(\.[০-৯]{1,2})?(টি| জন|%)?)$/.test(original)) continue;
      const digits = [...original].filter(ch => /[০-৯]/.test(ch)).length;
      if (digits < 2) continue;
      el.setAttribute('role','img');
      el.setAttribute('aria-label', original);
      const bnDigits = '০১২৩৪৫৬৭৮৯';
      const visual = document.createElement('span');
      visual.className = 'odometer';
      visual.setAttribute('aria-hidden','true');
      let digitIndex = 0;
      const strips = [];
      for (const ch of original) {
        if (/[০-৯]/.test(ch)) {
          const col = document.createElement('span');
          col.className = 'odo-digit';
          const strip = document.createElement('span');
          strip.className = 'odo-strip';
          strip.textContent = [...bnDigits].join('\n');
          col.append(strip);
          visual.append(col);
          strips.push({strip, value:bnDigits.indexOf(ch),
            delay:(digits - 1 - digitIndex) * 40});
          digitIndex++;
        } else {
          const span = document.createElement('span');
          span.textContent = ch;
          visual.append(span);
        }
      }
      el.textContent = '';
      el.append(visual);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        for (const {strip, value, delay} of strips) {
          strip.style.transitionDelay = delay + 'ms';
          strip.style.transform = 'translateY(' + (-value) + 'em)';
        }
      }));
      setTimeout(() => {
        el.textContent = original;
        el.removeAttribute('role');
        el.removeAttribute('aria-label');
      }, 950 + digits * 40);
    }
    for (const card of document.querySelectorAll('.admin-card,.dashboard-kpis > div,.dashboard-three > div,.member-metric,.tree-branch,.dashboard-tree,.insight-chart,.insight-task-card')) {
      card.addEventListener('pointermove', e => { const r = card.getBoundingClientRect(); card.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100) + '%'); card.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100) + '%'); });
    }
  }
  // Liquid tab morph: sliding pill follows hover/focus, click keeps normal
  // navigation (no fake reload-free data). Geometry is re-measured when the
  // Bengali font swaps in and whenever the tab bar itself resizes, so the
  // pill never sits on stale pre-font widths. Reduced motion keeps the pill
  // parked on the current tab instead of chasing the pointer.
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const nav of document.querySelectorAll('.liquid-tabs,.directory-segments,.member-tabs,.member-profile-tabs')) {
    nav.classList.add('liquid-tabs');
    const pill=document.createElement('span'); pill.className='liquid-pill'; pill.setAttribute('aria-hidden','true'); nav.prepend(pill);
    const home=()=>nav.querySelector('[aria-current]')||nav.querySelector('a');
    const move = el => {
      if (!el) return;
      const frame = nav.getBoundingClientRect();
      const tab = el.getBoundingClientRect();
      const left = tab.left - frame.left - nav.clientLeft + nav.scrollLeft;
      const top = tab.top - frame.top - nav.clientTop + nav.scrollTop;
      pill.style.width = tab.width + 'px';
      pill.style.height = tab.height + 'px';
      pill.style.transform = 'translate(' + left + 'px,' + top + 'px)';
      pill.style.opacity = '1';
    };
    move(home());
    if (!reducedMotion) {
      nav.addEventListener('pointerover',e=>move(e.target.closest('a')));
      nav.addEventListener('focusin',e=>move(e.target.closest('a')));
      nav.addEventListener('pointerleave',()=>move(home()));
      nav.addEventListener('focusout',e=>{ if(!nav.contains(e.relatedTarget)) move(home()); });
    }
    const syncTab = () => {
      const target = reducedMotion ? home() :
        nav.querySelector('a:hover') || nav.querySelector('a:focus-visible') || home();
      move(target);
    };
    window.addEventListener('resize',syncTab);
    document.fonts?.ready.then(syncTab);
    if (window.ResizeObserver) {
      const sizes = new ResizeObserver(syncTab);
      sizes.observe(nav);
      nav.querySelectorAll('a').forEach(tab => sizes.observe(tab));
    }
  }
  for (const dot of document.querySelectorAll('.insight-dot')) {
    const tip=dot.closest('.insight-chart')?.querySelector('.insight-tooltip');
    const show=()=>{if(tip)tip.textContent=dot.dataset.label;};
    dot.addEventListener('pointerover',show); dot.addEventListener('focus',show); dot.addEventListener('click',show);
  }
  const switchPanel=document.getElementById('officer-switch');
  const switchLink=document.querySelector('.topbar-officer-switch');
  const memberLookup=switchLink && document.querySelector('.topbar-search input[type="search"]');
  if (memberLookup) {
    const fullHint=memberLookup.placeholder;
    const compact=window.matchMedia('(max-width:720px)');
    const updateHint=()=>{ memberLookup.placeholder=compact.matches?'সদস্য খুঁজুন':fullHint; };
    updateHint();
    compact.addEventListener('change',updateHint);
  }
  const dirtyForms=new Set();
  document.addEventListener('input',event=>{
    if(event.isTrusted && event.target.form?.method==='post') dirtyForms.add(event.target.form);
  });
  document.addEventListener('change',event=>{
    if(event.isTrusted && event.target.form?.method==='post') dirtyForms.add(event.target.form);
  });
  let draftPrompt;
  const openSwitch = () => {
    if (switchLink && dirtyForms.size) {
      if(typeof HTMLDialogElement==='undefined'){
        window.open(switchLink.href,'_blank','noopener');
        return;
      }
      if(!draftPrompt){
        draftPrompt=document.createElement('dialog');
        draftPrompt.className='officer-draft-prompt';
        draftPrompt.setAttribute('aria-labelledby','officer-draft-title');
        draftPrompt.innerHTML='<h2 id="officer-draft-title">সংরক্ষণ হয়নি এমন লেখা আছে</h2>'+
          '<p>এই ট্যাবে ফর্মটি খোলা থাকবে। জমা দেওয়ার আগে আগের অফিসারের অ্যাকাউন্টে ফিরে আসুন।</p>'+
          '<div><button type="button" data-draft-stay autofocus>ফিরে যান</button>'+
          '<button type="button" data-draft-switch>ফর্ম রেখে বদলান</button></div>';
        draftPrompt.querySelector('[data-draft-stay]').addEventListener('click',()=>draftPrompt.close());
        draftPrompt.querySelector('[data-draft-switch]').addEventListener('click',()=>{
          window.open(switchLink.href,'_blank','noopener');
          draftPrompt.close();
        });
        document.body.append(draftPrompt);
      }
      if(!draftPrompt.open)draftPrompt.showModal();
      return;
    }
    if (switchPanel?.parentElement instanceof HTMLDialogElement) {
      if(!switchPanel.parentElement.open) {
        switchPanel.parentElement.showModal();
        switchPanel.querySelector('[data-switch-position="0"][data-officer-switch],[data-switch-position="0"] [data-officer-switch]')?.focus({preventScroll:true});
      }
    } else if (switchLink) location.href=switchLink.href;
  };
  if(switchPanel?.querySelector('.officer-roster') && typeof HTMLDialogElement!=='undefined') {
    const dialog=document.createElement('dialog');
    dialog.className='officer-switch-dialog';
    dialog.setAttribute('aria-label','এক পিসিতে অফিসার বদল');

    document.body.append(dialog);
    dialog.append(switchPanel);
    switchPanel.querySelector('[data-switch-close]').hidden=false;
    switchPanel.querySelector('[data-switch-close]').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
    dialog.addEventListener('close',()=>{
      if(location.hash==='#officer-switch') history.replaceState(history.state,'',location.pathname+location.search);
    });
    const cards=[...switchPanel.querySelectorAll('[data-officer-switch]')];
    let position=Math.max(0,cards.findIndex(card=>card.hasAttribute('aria-current')));
    const place=(index, focus=false)=>{
      position=(index+cards.length)%cards.length;
      for(const [i,card] of cards.entries()){
        let distance=(i-position+cards.length)%cards.length;
        if(distance>cards.length/2) distance-=cards.length;
        const slot=card.closest('.officer-switch-form')||card;
        slot.dataset.switchPosition=String(distance);
        slot.inert=Math.abs(distance)>1;
      }
      if(focus)cards[position].focus({preventScroll:true});
    };
    place(position);
    for(const [step,button] of [...switchPanel.querySelectorAll('[data-switch-step]')].entries()){
      button.hidden=cards.length<2;
      button.addEventListener('click',()=>place(position+(step?1:-1),true));
    }
    dialog.addEventListener('keydown',event=>{
      if(!['ArrowLeft','ArrowRight'].includes(event.key))return;
      event.preventDefault();
      place(position+(event.key==='ArrowLeft'?-1:1),true);
    });
    cards.forEach((card,index)=>card.addEventListener('click',event=>{
      if(index===position)return;
      event.preventDefault();
      place(index,true);
    }));
  }
  if(switchLink){
    switchLink.addEventListener('click',event=>{
      if(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
      event.preventDefault();
      openSwitch();
    });
  }
  const openAnchoredSwitch=()=>{
    if(location.hash==='#officer-switch' && switchPanel?.parentElement instanceof HTMLDialogElement)openSwitch();
  };
  window.addEventListener('hashchange',openAnchoredSwitch);
  openAnchoredSwitch();
  document.addEventListener('keydown',event=>{
    if(!event.altKey||event.key.toLowerCase()!=='o')return;
    if(!switchPanel && !switchLink)return;
    // Never hijack typing: Alt+O inside a field belongs to the field.
    if(event.target.closest?.('input,textarea,select,[contenteditable]'))return;
    event.preventDefault();
    if(switchPanel && !(switchPanel.parentElement instanceof HTMLDialogElement))switchPanel.scrollIntoView({block:'center'});
    else openSwitch();
  });
  // Dynamic island success (mobile + desktop): mirrors collection success, dismissible.
  const success=document.querySelector('.collection-success');
  if (success) {
    const island=document.createElement('div'); island.className='dynamic-island'; island.setAttribute('role','status');
    island.innerHTML='<span aria-hidden="true">✓</span><span></span><button type="button" aria-label="বন্ধ করুন">×</button>';
    island.children[1].textContent=success.dataset.notice;
    island.querySelector('button').addEventListener('click',()=>island.remove());
    document.body.append(island);
    setTimeout(()=>island.remove(),5000);
  }
  // Sidebar: remember expanded sections across pages (was resetting every navigation).
  try {
    const saved=JSON.parse(sessionStorage.getItem('vn-nav-open')||'[]');
    for (const group of document.querySelectorAll('.desktop-navigation .section-group')) {
      if (saved.includes(group.dataset.section)) group.open=true;
      group.addEventListener('toggle',()=>{
        const open=[...document.querySelectorAll('.desktop-navigation .section-group[open]')].map(g=>g.dataset.section);
        try{sessionStorage.setItem('vn-nav-open',JSON.stringify(open));}catch{}
      });
    }
  } catch {}
  {
    const menu=document.querySelector('.topbar-alert-menu');
    const format=new Intl.NumberFormat('bn-BD');
    let loading=false;
    async function refreshAlerts(){
      if(!menu||loading)return;
      loading=true;
      const error=menu.querySelector('.alert-error');
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),10000);
      try{
        const response=await fetch('/office/alert-counts',{cache:'no-store',signal:controller.signal});
        if(!response.ok)throw Error();
        const counts=await response.json();
        let total=0;
        for(const link of document.querySelectorAll('[data-alert-key]')){
          const n=Number(counts[link.dataset.alertKey]||0);
          const badge=link.querySelector('.alert-count');
          badge.textContent=format.format(n);
          badge.hidden=!n;
          link.hidden=!n&&!link.hasAttribute('aria-current');
          if(menu.contains(link))total+=n;
        }
        for(const group of document.querySelectorAll('.section-group[data-section="alerts"]')){
          group.hidden=!group.querySelector('[data-alert-key]:not([hidden])');
        }
        const badge=menu.querySelector('.topbar-alert-count');
        badge.textContent=format.format(total);
        badge.hidden=!total;
        menu.querySelector('summary').setAttribute('aria-label','আজকের বাকি কাজ · '+format.format(total));
        menu.querySelector('.topbar-alert-empty').hidden=total!==0;
        error.hidden=true;
      }catch{
        error.hidden=false;
        menu.querySelector('.topbar-alert-empty').hidden=true;
        menu.querySelector('.topbar-alert-count').hidden=true;
        menu.querySelector('summary').setAttribute('aria-label','আজকের বাকি কাজ');
        for(const link of menu.querySelectorAll('[data-alert-key]')){
          link.hidden=false;
          link.querySelector('.alert-count').hidden=true;
        }
      }finally{clearTimeout(timer);loading=false;}
    }
    if(menu){
      document.addEventListener('click',event=>{if(!menu.contains(event.target))menu.open=false;});
      document.addEventListener('keydown',event=>{
        if(event.key==='Escape'&&menu.open){menu.open=false;menu.querySelector('summary').focus();}
      });
      menu.addEventListener('toggle',()=>{if(menu.open)refreshAlerts();});
      window.addEventListener('pageshow',event=>{if(event.persisted)refreshAlerts();});
      document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshAlerts();});
      refreshAlerts();
    }
  }
  // Expense journal preview: debit head / credit cash-or-bank mirror the
  // amount as it is typed, with a plain warning past the available balance.
  // Display only; the database function re-checks balance and closed days.
  for (const input of document.querySelectorAll('.expense-reverse [name=reason]')) {
    input.addEventListener('input', () => input.setCustomValidity(input.value.trim() ? '' : 'বাতিলের কারণ লিখুন।'));
  }
  for (const form of document.querySelectorAll('[data-expense-form]')) {
    const amountField = form.querySelector('[name="amount"]');
    const headField = form.querySelector('[name="account"]');
    const debit = form.querySelector('[data-expense-debit]');
    const credit = form.querySelector('[data-expense-credit]');
    const amounts = form.querySelectorAll('[data-expense-amount]');
    const warning = form.querySelector('[data-expense-warning]');
    const route = form.querySelector('[data-expense-route]');
    const format = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
    const update = () => {
      const raw = amountField.value.trim().replace(/[০-৯]/g, d => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
      const normalized = /^[1-9][0-9]?(?:,[0-9]{2})*,[0-9]{3}(?:[.][0-9]{1,2})?$/.test(raw) ? raw.replaceAll(',','') : raw;
      const amount = /^(?:0|[1-9][0-9]{0,11})(?:[.][0-9]{1,2})?$/.test(normalized) ? Number(normalized) : 0;
      const method = form.querySelector('[name="method"]:checked')?.value || 'cash';
      const balance = Number(method === 'bank' ? form.dataset.bank : form.dataset.cash) || 0;
      debit.textContent = headField.selectedOptions[0]?.textContent || 'খরচের খাত';
      credit.textContent = method === 'bank' ? 'ব্যাংক স্থিতি' : 'হাতে নগদ';
      for (const node of amounts) node.textContent = amount > 0 ? '৳' + format.format(amount) : '—';
      warning.textContent = amount > balance
        ? 'সতর্কতা: এই অঙ্ক ' + (method === 'bank' ? 'ব্যাংক' : 'নগদ') + ' স্থিতি ৳' + format.format(balance) +
          '-এর চেয়ে বেশি। স্থিতি না বাড়লে পোস্ট হবে না।' : '';
      const invalid=raw && !amount;
      if(invalid)warning.textContent='সঠিক টাকার অঙ্ক লিখুন।';
      amountField.setCustomValidity(warning.textContent);
      amountField.setAttribute('aria-invalid',String(Boolean(warning.textContent)));
      route.textContent = amount > 5000
        ? '৳৫,০০০-এর বেশি: অন্য অ্যাডমিন/ম্যানেজারের অনুমোদনের পর খাতায় পোস্ট হবে।'
        : '৳৫,০০০ বা কম: সংরক্ষণের সঙ্গে সঙ্গে খাতায় পোস্ট হবে।';
    };
    const receipt = form.querySelector('#expense-photo');
    const receiptPreview = form.querySelector('[data-expense-photo-preview]');
    const removePhoto=form.querySelector('[data-remove-receipt]');
    let receiptUrl;
    function validateReceipt(){
      const file=receipt.files[0];
      receipt.setCustomValidity(file && (!file.size || file.size>2000000 || !['image/jpeg','image/png'].includes(file.type))
        ? '২ মেগাবাইটের মধ্যে JPG বা PNG দিন।' : '');
    }
    removePhoto.addEventListener('click',()=>{
      receipt.value='';
      receipt.dispatchEvent(new Event('change',{bubbles:true}));
      receipt.focus();
    });
    receipt?.addEventListener('change', () => {
      if (receiptUrl) URL.revokeObjectURL(receiptUrl);
      const file = receipt.files[0];
      // A local selection supersedes every pending phone response.
      closeReceiptQr();
      removePhoto.hidden=!file;
      receiptPreview.hidden = !file || !receipt.validity.valid;
      if (!receiptPreview.hidden) {
        receiptUrl = URL.createObjectURL(file);
        receiptPreview.src = receiptUrl;
      } else receiptPreview.removeAttribute('src');
    });
    const qrButton = form.querySelector('[data-expense-qr]');
    const qrPanel = form.querySelector('[data-expense-qr-panel]');
    const qrImage = form.querySelector('[data-expense-qr-image]');
    const qrStatus = form.querySelector('[data-expense-qr-status]');
    let qrRun = 0;
    function closeReceiptQr(){
      qrRun++; qrPanel.hidden = true; qrButton.disabled = false;
      qrImage.removeAttribute('src');
      validateReceipt();
    }
    form.querySelector('[data-expense-qr-close]').addEventListener('click',closeReceiptQr);
    qrButton?.addEventListener('click', async () => {
      const run = ++qrRun;
      receipt.setCustomValidity('রসিদের ছবি আসা পর্যন্ত অপেক্ষা করুন অথবা QR বন্ধ করুন।');
      qrButton.disabled = true;
      qrPanel.hidden = false;
      qrImage.removeAttribute('src');
      qrStatus.textContent = 'QR তৈরি হচ্ছে…';
      try {
        const start = await fetch('/photo-transfer/start', {method:'POST', body:new URLSearchParams({kind:'expense'})});
        if (!start.ok) throw new Error();
        const {key} = await start.json();
        if (run !== qrRun) return;
        const suffix = '?key=' + encodeURIComponent(key);
        qrImage.src = '/photo-transfer/qr' + suffix;
        qrStatus.textContent = 'ফোন দিয়ে স্ক্যান করুন';
        const poll = async () => {
          if (run !== qrRun) return;
          try {
            const response = await fetch('/photo-transfer/status' + suffix);
            if (!response.ok) throw new Error();
            const status = await response.json();
            if (run !== qrRun) return;
            if (status.ready) {
              const incoming = await fetch('/photo-transfer/image' + suffix);
              if (!incoming.ok) throw new Error();
              const blob = await incoming.blob();
              if (run !== qrRun) return;
              const files = new DataTransfer();
              files.items.add(new File([blob],blob.type==='image/png'?'receipt.png':'receipt.jpg',{type:blob.type}));
              receipt.files = files.files;
              dirtyForms.add(form);
              receipt.dispatchEvent(new Event('change',{bubbles:true}));
              qrPanel.hidden = true;
              qrButton.disabled = false;
              return;
            }
            qrStatus.textContent = status.phoneSeen ? 'ফোন যুক্ত হয়েছে · ছবির অপেক্ষায়' : 'ফোন দিয়ে স্ক্যান করুন';
            if (status.remaining > 0) setTimeout(poll, 1500);
            else throw new Error();
          } catch {
            if (run === qrRun) {qrStatus.textContent='QR-এর মেয়াদ শেষ বা সংযোগ বিচ্ছিন্ন। আবার QR খুলুন।'; qrButton.disabled=false;}
          }
        };
        await poll();
      } catch {
        if (run === qrRun) {qrStatus.textContent='QR খোলা যায়নি। QR অনুমতি যাচাই করুন।'; qrButton.disabled=false;}
      }
    });
    form.addEventListener('reset', event => {
      if ((amountField.value || form.elements.note.value || receipt.files.length) &&
          !window.confirm('এই খরচের খসড়া বাতিল করবেন?')) {
        event.preventDefault();
        return;
      }
      dirtyForms.delete(form);
      qrRun++;
      qrPanel.hidden = true;
      qrButton.disabled = false;
      setTimeout(() => {
        receipt.dispatchEvent(new Event('change',{bubbles:true}));
        update();
      },0);
    });
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    update();
  }
  // New-member stepped form: JS shows one step at a time with progress and
  // per-step validation; without JS every fieldset stays visible and the
  // same POST works. Server errors reopen on the step holding the bad field.
  let enableMemberDraft;
  for (const form of document.querySelectorAll('form.member-registration[data-stepped]')) {
    const steps = [...form.querySelectorAll('fieldset[data-step]')];
    if (steps.length < 2) continue;
    const list = form.closest('.member-registration-layout')?.querySelector('.member-steps');
    const submit = form.querySelector('button[type="submit"]');
    const bar = document.createElement('div');
    bar.className = 'member-step-progress';
    bar.innerHTML = '<span></span><i aria-hidden="true"><b></b></i>';
    if (list) {
      const sidebar = document.createElement('aside');
      sidebar.className = 'member-wizard-sidebar';
      list.before(sidebar);
      sidebar.append(bar,list);
    } else form.prepend(bar);
    const nav = document.createElement('div');
    nav.className = 'member-step-nav';
    nav.innerHTML = '<button type="button" data-step-back>← পেছনে</button>' +
      '<button type="button" data-step-next>পরের ধাপ →</button>';
    submit.before(nav);
    nav.append(submit);
    const back = nav.querySelector('[data-step-back]');
    const next = nav.querySelector('[data-step-next]');
    const skipNid = form.querySelector('[data-step-skip-nid]');
    for (const field of form.querySelectorAll('#member-mobile,#nominee-mobile')) {
      const feedback=document.createElement('small');
      feedback.className='member-inline-feedback';
      feedback.id=field.id+'-live-feedback';
      feedback.setAttribute('aria-live','polite');
      field.after(feedback);
      const describedBy=field.getAttribute('aria-describedby');
      field.setAttribute('aria-describedby',[describedBy,feedback.id].filter(Boolean).join(' '));
      const validate=()=>{
        const raw=field.value.trim().replace(/[০-৯]/g,digit=>String('০১২৩৪৫৬৭৮৯'.indexOf(digit)))
          .replace(/[ -]/g,'').replace(/^(?:\+88|88)(?=01)/,'');
        const invalid=Boolean(raw)&&!/^01[3-9][0-9]{8}$/.test(raw);
        const message=invalid?'মোবাইল নম্বর ঠিক নয় — ১১ অঙ্ক দিন।':'';
        field.setCustomValidity(message);
        if (invalid) field.setAttribute('aria-invalid','true');
        else field.removeAttribute('aria-invalid');
        feedback.textContent=message;
      };
      field.addEventListener('input',validate);
      field.addEventListener('blur',validate);
    }

    const currentAddress = form.querySelector('#member-address');
    const permanentAddress = form.querySelector('#member-permanent');
    const sameAddress = form.querySelector('[data-same-address]');
    if (sameAddress && currentAddress && permanentAddress) {
      let previousPermanent = permanentAddress.value;
      sameAddress.hidden = false;
      const syncAddress = () => {
        if (sameAddress.querySelector('input').checked) permanentAddress.value = currentAddress.value;
      };
      sameAddress.addEventListener('change', event => {
        if (event.target.checked) {
          previousPermanent = permanentAddress.value;
          syncAddress();
        } else {
          permanentAddress.value = previousPermanent;
        }
        permanentAddress.readOnly = event.target.checked;
      });
      currentAddress.addEventListener('input', syncAddress);
    }
    const badStep = steps.findIndex(step => step.querySelector('[aria-invalid="true"]'));
    let current = badStep >= 0 ? badStep : 0;
    const bn = new Intl.NumberFormat('bn-BD');
    let saveStep=()=>{};
    const show = index => {
      current = Math.max(0, Math.min(steps.length - 1, index));
      steps.forEach((step, i) => { step.hidden = i !== current; });
      if (list) [...list.children].forEach((item, i) => {
        item.classList.toggle('current', i === current);
        item.classList.toggle('done', i < current);
      });
      bar.querySelector('span').textContent =
        'ধাপ ' + bn.format(current + 1) + ' / ' + bn.format(steps.length);
      bar.querySelector('b').style.width = ((current + 1) / steps.length * 100) + '%';
      back.disabled = current === 0;
      next.hidden = current === steps.length - 1;
      submit.hidden = current !== steps.length - 1;
      saveStep();
    };
    const stepValid = () => {
      for (const field of steps[current].querySelectorAll('input,select,textarea')) {
        if (!field.validity.valid) { field.reportValidity(); field.focus(); return false; }
      }
      return true;
    };
    next.addEventListener('click', () => {
      if (stepValid()) { show(current + 1); steps[current].querySelector('input,select,textarea,a')?.focus(); }
    });
    back.addEventListener('click', () => show(current - 1));
    if (skipNid) {
      skipNid.hidden = false;
      skipNid.addEventListener('click', () => {
        form.querySelector('#member-nid').value = '';
        next.click();
      });
    }
    form.addEventListener('submit', event => {
      if (current !== steps.length - 1) {
        event.preventDefault();
        if (stepValid()) show(current + 1);
      }
    });
    show(current);
    // Only restore this tab's registration on reload, never a fresh member.
    enableMemberDraft=async(secret,prefix)=>{
      if(!secret || badStep>=0 || form.querySelector('[name=nid_document]'))return;
      const reload=performance.getEntriesByType('navigation')[0]?.type==='reload';
      const id=(reload && history.state?.registration) || crypto.randomUUID();
      history.replaceState({...history.state,registration:id},'');
      const key=prefix+account+':registration';
      const additionalData=encoder.encode(key+':'+id);
      const fields=[...form.querySelectorAll('fieldset input,fieldset select,fieldset textarea')]
        .filter(el=>!['password','hidden','file','submit'].includes(el.type));
      let revision=0;
      const save=async()=>{
        const version=++revision;
        try{
          const values=fields.map(el=>el.type==='checkbox'?el.checked:el.value);
          const data=encoder.encode(JSON.stringify({values,step:current,at:Date.now()}));
          const iv=crypto.getRandomValues(new Uint8Array(12));
          const bytes=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},secret,data));
          if(version===revision)sessionStorage.setItem(key,btoa(String.fromCharCode(...iv,...bytes)));
        }catch{}
      };
      form.addEventListener('input',save);
      form.addEventListener('change',save);
      saveStep=save;
      const sealed=sessionStorage.getItem(key);
      if(!reload){sessionStorage.removeItem(key);return;}
      if(!sealed)return;
      const bytes=Uint8Array.from(atob(sealed),c=>c.charCodeAt(0));
      const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12),additionalData},secret,bytes.slice(12));
      const draft=JSON.parse(new TextDecoder().decode(data));
      if(revision || Date.now()-draft.at>8*3600000 || fields.length!==draft.values.length)return;
      fields.forEach((el,i)=>{
        if(el.type==='checkbox')el.checked=draft.values[i];
        else if(el.tagName!=='SELECT'||[...el.options].some(o=>o.value===draft.values[i]))el.value=draft.values[i];
      });
      for(const field of form.querySelectorAll('#member-mobile,#nominee-mobile'))field.dispatchEvent(new Event('input'));
      show(draft.step);
    };
  }
  // Bengali custom file picker label (native input kept for a11y, visually wrapped).
  for (const input of document.querySelectorAll('input[type="file"]')) {
    if(input.dataset.bnFile)continue; input.dataset.bnFile='1';
    const wrap=document.createElement('span'); wrap.className='bn-file';
    const btn=document.createElement('span'); btn.className='bn-file-btn'; btn.textContent='ফাইল বাছুন';
    const name=document.createElement('span'); name.className='bn-file-name'; name.textContent='কোনো ফাইল বাছা হয়নি';
    input.before(wrap); wrap.append(btn,name,input);
    input.addEventListener('change',()=>{name.textContent=input.files[0]?.name||'কোনো ফাইল বাছা হয়নি';});
  }

  // --- Shared-PC officer isolation -------------------------------------
  const draftPrefix='vn-sealed-draft:';
  const clearVnStorage = (keepDrafts = false) => {
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith('vn-') && !(keepDrafts && key.startsWith(draftPrefix))) sessionStorage.removeItem(key);
      }
    } catch {}
  };
  try {
    const previousOfficer = sessionStorage.getItem('vn-officer');
    if (previousOfficer && previousOfficer !== account) clearVnStorage(true);
    sessionStorage.setItem('vn-officer', account);
  } catch {}
  const draftMemberId = field => {
    const hidden = field.form?.querySelector('input[name="member_id"]')?.value;
    if (hidden) return hidden.split(':')[0];
    const action = field.form?.getAttribute('action') || '';
    return new URLSearchParams(action.split('?')[1] || '').get('id') ||
      new URLSearchParams(location.search).get('id') || '';
  };
  const draftSecret=document.querySelector('meta[name="office-draft-key"]')?.content;
  const draftKey=draftSecret && window.crypto?.subtle
    ? crypto.subtle.importKey('raw',Uint8Array.from(atob(draftSecret),ch=>ch.charCodeAt(0)),
      'AES-GCM',false,['encrypt','decrypt']).catch(()=>null)
    : null;
  const encoder=new TextEncoder();
  if(enableMemberDraft && draftKey)draftKey.then(secret=>enableMemberDraft(secret,draftPrefix)).catch(()=>{});
  for (const field of document.querySelectorAll('[data-collection-total],#amount')) {
    const memberId = draftMemberId(field);
    if (!memberId) continue;
    const legacyKey='vn-draft:'+account+':'+memberId;
    const key=draftPrefix+account+':'+memberId;
    const additionalData=encoder.encode(key);
    let revision=0;
    const savedOnThisPage=field.value;
    field.addEventListener('input', async () => {
      const current=++revision;
      const value=field.value;
      try {
        if(!value.trim()){
          sessionStorage.removeItem(key);
          sessionStorage.removeItem(legacyKey);
          return;
        }
        const secret=await draftKey;
        if(!secret)return;
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const bytes=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},secret,encoder.encode(value)));
        if(current!==revision)return;
        sessionStorage.setItem(key,btoa(String.fromCharCode(...iv,...bytes)));
        sessionStorage.removeItem(legacyKey);
      } catch {}
    });
    if (!savedOnThisPage && !document.querySelector('.collection-success')) {
      (async()=>{
        try {
          const sealed=sessionStorage.getItem(key);
          const secret=await draftKey;
          if(!secret)return;
          let saved=sessionStorage.getItem(legacyKey);
          if(sealed){
            const bytes=Uint8Array.from(atob(sealed),ch=>ch.charCodeAt(0));
            saved=new TextDecoder().decode(await crypto.subtle.decrypt(
              {name:'AES-GCM',iv:bytes.subarray(0,12),additionalData},secret,bytes.subarray(12)));
          }
          if(saved && !revision && !field.value){
            field.value=saved;
            field.dispatchEvent(new Event('input',{bubbles:true}));
          }
        } catch {}
      })();
    }
  }
  if (document.querySelector('.collection-success')) {
    // The money is saved; that member's draft must not reappear next time.
    const done = new Set();
    const urlId = new URLSearchParams(location.search).get('id');
    if (urlId) done.add(urlId);
    for (const row of document.querySelectorAll('tr')) {
      if (!row.querySelector('.collection-receipt')) continue;
      const href = row.querySelector('a[href*="/members/profile"]')?.getAttribute('href') || '';
      const id = new URLSearchParams(href.split('?')[1] || '').get('id');
      if (id) done.add(id);
    }
    try {
      for (const id of done) {
        sessionStorage.removeItem(draftPrefix+account+':'+id);
        sessionStorage.removeItem('vn-draft:'+account+':'+id);
      }
    } catch {}
  }
  // Logout is distinct from a cancellable shared-PC handover.
  const logoutKey='vn-logout:'+account;
  let loggingOut=false;
  const leaveDesk=()=>{
    document.body.hidden=true;
    clearVnStorage();
    location.replace('/login');
  };
  window.addEventListener('storage',event=>{
    if(event.key===logoutKey && Number(event.newValue)>=performance.timeOrigin)leaveDesk();
  });
  window.addEventListener('pagehide',event=>{
    if(event.persisted)document.documentElement.style.visibility='hidden';
  });
  window.addEventListener('pageshow',event=>{
    if(!event.persisted)return;
    try{if(Number(localStorage.getItem(logoutKey))>=performance.timeOrigin)return leaveDesk();}catch{}
    document.documentElement.style.visibility='';
  });
  document.addEventListener('submit',async event=>{
    const form=event.target;
    if(form.getAttribute('action')!=='/logout'||event.defaultPrevented)return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if(loggingOut||locked)return;
    loggingOut=true;
    const button=form.querySelector('button');
    button.disabled=true;
    try{
      const result=await fetch('/logout',{method:'POST',headers:{'X-Office-Account':account,'X-Office-Logout':'desk'},
        redirect:'error',signal:AbortSignal.timeout(12000)});
      if(result.status===409){loggingOut=false;button.disabled=false;await checkSession();return;}
      if(result.status!==204)throw Error();
      try{localStorage.setItem(logoutKey,String(Date.now()));}catch{}
      clearVnStorage();
      document.body.hidden=true;
      location.replace('/login#signed-out');
    }catch{
      loggingOut=false;
      button.disabled=false;
      show('লগ আউট নিশ্চিত করা যায়নি। সংযোগ যাচাই করে আবার চেষ্টা করুন।');
    }
  },true);

  // --- Shared-PC idle lock ----------------------------------------------
  // Revoke the idle session without navigating away from unfinished forms.
  if (document.body.dataset.sharedPc === '1') {
    const idleMs=Number(document.body.dataset.lockIdleMs)||900000;
    let lastActivity=Date.now(),idleTimer,lastWrite=0;
    const activityKey=()=> 'vn-activity:'+account+':'+(scope||'local');
    const warn=notice.cloneNode(true);
    warn.classList.add('idle-warning');
    warn.querySelector('a').remove();
    warn.querySelector('button').textContent='কাজ চালিয়ে যান';
    warn.querySelector('button').addEventListener('click',activity);
    document.body.append(warn);
    function readActivity(){
      try{
        const stamp=Number(localStorage.getItem(activityKey()));
        if(stamp>lastActivity && stamp<=Date.now())lastActivity=stamp;
      }catch{}
    }
    function schedule(){
      clearTimeout(idleTimer);
      if(locked)return;
      if(Date.now()-lastActivity>=idleMs-warningTime)readActivity();
      const left=lastActivity+idleMs-Date.now();
      if(left<=0)return lock(true);
      warn.hidden=!(left<=warningTime && idleMs>warningTime && deadline>lastActivity+idleMs);
      if(!warn.hidden){
        warn.querySelector('p').textContent='নিষ্ক্রিয় থাকলে ১ মিনিটের মধ্যে পিসি লক হবে। খসড়া এই ট্যাবে থাকবে।';
        const seconds=Math.ceil(left/1000);
        const counter=warn.querySelector('.session-ring');
        counter.hidden=false;
        counter.textContent=(Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')).replace(/[0-9]/g,d=>'০১২৩৪৫৬৭৮৯'[d]);
        counter.style.setProperty('--left',left/warningTime*360+'deg');
      }
      idleTimer=setTimeout(schedule,left>warningTime?left-warningTime:Math.min(left,1000));
    }
    function activity(event){
      if(locked)return;
      // Avoid moving the warning button out from under a pointer or touch.
      if(event?.type==='pointermove' && (!warn.hidden || Date.now()-lastWrite<500))return;
      if(event && event.type!=='click' && warn.contains(event.target))return;
      const now=Date.now();
      if(now-lastActivity>=idleMs)readActivity();
      if(now-lastActivity>=idleMs)return lock(true);
      lastActivity=now;
      if(now-lastWrite>=500){
        try{localStorage.setItem(activityKey(),String(now));}catch{}
        lastWrite=now;
      }
      schedule();
    }
    window.addEventListener('storage',event=>{
      if(!locked && event.key===activityKey()){readActivity();schedule();}
    });
    async function lock(idle){
      if(locked)return;
      locked=true;
      warn.hidden=true;
      clearTimeout(idleTimer);
      clearTimeout(timer);
      window.dispatchEvent(new Event('blur'));
      document.querySelector('.pin-secret')?.remove();
      for(const field of document.querySelectorAll('input[type=password]'))field.value='';
      const overlay=document.createElement('dialog');
      overlay.className='idle-lock';
      overlay.setAttribute('aria-label','পিসি লক হয়েছে');
      overlay.innerHTML='<div class="idle-lock-card"><span aria-hidden="true">🔒</span><h2>পিসি লক হয়েছে</h2>'+
        '<p role="status"></p><form hidden method="post"><label>নিজের PIN দিন<span class="unlock-entry"><input type="password" inputmode="numeric" maxlength="4" pattern="[0-9০-৯]{4}" autocomplete="off" required><span aria-hidden="true" class="pin-dots"><i></i><i></i><i></i><i></i></span></span></label><button>লক খুলুন</button></form>'+
        '<p>খসড়া এই ট্যাবে আছে। একই অ্যাকাউন্টে ফিরুন।</p><a target="_blank" rel="noopener">নতুন ট্যাবে লগইন করুন</a> <button type="button" hidden>ফিরে আসুন</button></div>';
      document.body.append(overlay);
      overlay.addEventListener('cancel',event=>event.preventDefault());
      overlay.showModal();
      const status=overlay.querySelector('[role=status]');
      const form=overlay.querySelector('form'),input=form.querySelector('input');
      const dots=form.querySelectorAll('.pin-dots i');
      const paintPin=()=>dots.forEach((dot,i)=>dot.classList.toggle('on',i<input.value.length));
      input.addEventListener('input',paintPin);
      const retry=overlay.querySelector('button[type=button]');
      const link=overlay.querySelector('a');
      link.href=signIn.href;
      let challenge='',revoked=!idle;
      const headers={'X-Office-Account':account};
      if(scope)headers['X-Office-Scope']=scope;
      const restore=async()=>{
        if(!revoked||!await checkSession(true)){
          status.textContent='একই অফিসারের লগইন যাচাই করা যায়নি।';
          return;
        }
        locked=false;
        overlay.close();
        overlay.remove();
        lastActivity=Date.now();
        tick();
        activity();
      };
      const revoke=async()=>{
        retry.hidden=link.hidden=true;
        status.textContent='১৫ মিনিট কোনো কাজ হয়নি। সেশন বন্ধ হচ্ছে…';
        try{
          const res=await fetch('/office/lock',{method:'POST',headers,signal:AbortSignal.timeout(10000)});
          if(!res.ok&&![401,409].includes(res.status))throw Error();
          revoked=true;
          if(res.ok)challenge=(await res.json()).challenge||'';
          status.textContent=challenge?'১৫ মিনিট কোনো কাজ হয়নি।':
            '১৫ মিনিট কোনো কাজ হয়নি। নতুন ট্যাবে একই অ্যাকাউন্টে লগইন করে এখানে ফিরে আসুন।';
          if(challenge){form.hidden=false;input.focus();}
        }catch{
          status.textContent='সেশন বন্ধ নিশ্চিত হয়নি। সংযোগ ফিরে এলে আবার চেষ্টা করুন।';
          retry.textContent='আবার চেষ্টা করুন';
        }
        retry.hidden=false;
        link.hidden=!revoked;
        if(revoked)retry.textContent='ফিরে আসুন';
      };
      retry.onclick=()=>revoked?restore():revoke();
      form.addEventListener('submit',async event=>{
        event.preventDefault();
        if(input.disabled)return;
        const body=new URLSearchParams({challenge,pin:input.value});
        input.value='';
        paintPin();
        input.disabled=true;
        try{
          const res=await fetch('/office/unlock',{method:'POST',headers,body,signal:AbortSignal.timeout(10000)});
          const result=await res.json();
          if(res.ok&&result.ok)return await restore();
          if(res.status===401||res.status===409)form.hidden=true;
          status.textContent=result.error||(res.status===429?'কিছুক্ষণ পরে চেষ্টা করুন।':'একই অ্যাকাউন্টে লগইন করে ফিরে আসুন।');
        }catch{status.textContent='সংযোগ যাচাই করুন।';}
        finally{input.disabled=false;if(!form.hidden)input.focus();}
      });
      if(idle)await revoke();
      else{
        retry.hidden=false;
        status.textContent='সেশন শেষ হয়েছে বা অফিসার বদলেছে।';
      }
    }
    protectExpired=()=>lock(false);
    for(const type of ['pointerdown','keydown','input','touchstart','wheel','pointermove']){
      document.addEventListener(type,activity,{passive:true,capture:true});
    }
    const resumeIdle=()=>schedule();
    document.addEventListener('visibilitychange',resumeIdle);
    window.addEventListener('pageshow',resumeIdle);
    if(needsLogin)lock(false);
    else activity();
  }
}

// Brief Part B signature motion (motions 3, 7, 10, 11, 13). Presentation
// only: forms stay normal POST, the real submit button always remains, and
// nothing here touches ledger, allocation, auth or session behaviour.
// Reduced motion or a coarse pointer disables the pointer-driven effects.
function enhanceSignatureMotion() {
  const pad=document.querySelector('.switch-pin-pad');
  if(pad){
    const pins=[...pad.closest('form').querySelectorAll('input[type=password]')];
    let current=pins[0];
    for(const field of pins)field.addEventListener('focus',()=>current=field);
    pad.hidden=false;
    pad.addEventListener('click',event=>{
      const key=event.target.closest('[data-digit]');
      if(!key)return;
      const digit=key.dataset.digit;
      current.value=digit==='erase'?current.value.slice(0,-1):(current.value+digit).slice(0,4);
      if(current.value.length===4 && pins[1])current=pins[1];
      current.focus();
    });
  }
  const secret=document.querySelector('.pin-secret');
  if(secret){
    const erase=()=>secret.remove();
    window.addEventListener('pagehide',erase,{once:true});
    setTimeout(erase,30000);
  }
  for (const select of document.querySelectorAll('.video-member-directory select[name="officer"]')) {
    select.addEventListener('change',()=>select.form.requestSubmit());
  }
  for (const card of document.querySelectorAll('[data-nid-flip]')) {
    const button=card.querySelector('button');
    const front=card.querySelector('[data-nid-side="front"]');
    const back=card.querySelector('[data-nid-side="back"]');
    const status=card.querySelector('[role="status"]');
    back.hidden=false;
    back.inert=true;
    card.classList.add('flip-enabled');
    button.hidden=false;
    button.disabled=true;
    status.hidden=false;
    let ready=false;
    Promise.all([front,back].map(face=>face.querySelector('img').decode())).then(()=>{
      ready=true;
      button.disabled=false;
      status.hidden=true;
    }).catch(()=>{
      status.textContent='দুই পাশ লোড হয়নি। আবার পাতা খুলুন।';
    });
    const flip=()=>{
      if (!ready) return;
      const flipped=card.classList.toggle('is-flipped');
      button.setAttribute('aria-pressed',String(flipped));
      front.inert=flipped;
      back.inert=!flipped;
      button.textContent=flipped?'সামনের দিক দেখুন':'পেছনের দিক দেখুন';
    };
    button.addEventListener('click',flip);
    for (const face of [front,back]) face.addEventListener('click',event=>{
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      flip();
      (front.inert?back:front).focus({preventScroll:true});
    });
  }
  for (const form of document.querySelectorAll('[data-insurance-form]')) {
    const cash = form.querySelector('input[name="insurance_cash"]');
    const disburse = form.querySelector('[data-disburse-button]');
    const update = () => { disburse.disabled = !cash.checked; };
    cash.addEventListener('change', update);
    window.addEventListener('pageshow', update);
    update();
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fine = matchMedia('(pointer: fine)').matches;
  const springBack = el => {
    el.style.transition = 'transform 460ms cubic-bezier(.2,1.45,.3,1)';
    el.style.transform = '';
    setTimeout(() => { el.style.transition = ''; }, 480);
  };

  // Motion 3 — magnetic login button: within 60px of the button it drifts
  // up to 6px toward the cursor, its label a little further. Mouse only;
  // touch and keyboard unaffected. (Portal circle skipped: the root view
  // transition is deliberately animation:none app-wide, and a clip-path
  // circle on root cannot be scoped to login alone without breaking the
  // tab pill morphs — see report limits.)
  if (!reduced && fine) {
    for (const btn of document.querySelectorAll('[data-motion="magnetic"]')) {
      const label = btn.querySelector('span');
      let raf = 0;
      document.addEventListener('pointermove', event => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const r = btn.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const edgeX = Math.max(r.left - event.clientX, 0, event.clientX - r.right);
          const edgeY = Math.max(r.top - event.clientY, 0, event.clientY - r.bottom);
          if (Math.hypot(edgeX, edgeY) > 60) {
            if (btn.style.transform) { springBack(btn); if (label) springBack(label); }
            return;
          }
          const dx = Math.max(-6, Math.min(6, (event.clientX - cx) / r.width * 16));
          const dy = Math.max(-6, Math.min(6, (event.clientY - cy) / r.height * 16));
          btn.style.transition = 'transform 120ms ease-out';
          btn.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
          if (label) label.style.transform = 'translate(' + dx * 0.6 + 'px,' + dy * 0.6 + 'px)';
        });
      }, {passive:true});
    }
  }

  // Motion 7 — 3D tilt (max 4 degrees) with the motion 6 cursor light.
  // Guide M2: desktop only, wider than 1024px.
  if (!reduced && fine && matchMedia('(min-width: 1025px)').matches) {
    for (const card of document.querySelectorAll('[data-motion~="tilt"]')) {
      card.addEventListener('pointermove', event => {
        const r = card.getBoundingClientRect();
        const px = (event.clientX - r.left) / r.width;
        const py = (event.clientY - r.top) / r.height;
        card.style.setProperty('--mx', (px * 100) + '%');
        card.style.setProperty('--my', (py * 100) + '%');
        card.style.transition = 'transform 120ms ease-out';
        card.style.transform = 'perspective(720px) rotateX(' + ((0.5 - py) * 8).toFixed(2) +
          'deg) rotateY(' + ((px - 0.5) * 8).toFixed(2) + 'deg)';
      });
      card.addEventListener('pointerleave', () => springBack(card));
    }
  }

  // Motion 11 — row to profile FLIP. The link navigates normally; we only
  // remember where the row identity was, and the profile identity block
  // animates from that rectangle to its natural place. No JS, no storage
  // or a different member simply means a plain page load.
  for (const link of document.querySelectorAll('a[data-motion="flip-profile"]')) {
    link.addEventListener('click', () => {
      if (reduced) return;
      try {
        const source = link.closest('tr')?.querySelector('.directory-person') || link;
        const r = source.getBoundingClientRect();
        const id = new URL(link.href, location.href).searchParams.get('id');
        sessionStorage.setItem('vn-flip', JSON.stringify(
          {id, x:r.left, y:r.top, w:r.width, h:r.height, t:Date.now()}));
      } catch {}
    });
  }
  for (const row of document.querySelectorAll('tr[data-profile-href]')) {
    row.addEventListener('click', event => {
      if (!matchMedia('(hover: hover) and (pointer: fine)').matches || event.defaultPrevented ||
          event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
          event.target.closest('a,button,input,select,textarea,summary,details,label') ||
          window.getSelection()?.toString()) return;
      row.querySelector('a[data-motion="flip-profile"]')?.click();
    });
  }
  const flipTarget = document.querySelector('[data-motion="flip-target"]');
  if (flipTarget && !reduced) {
    try {
      const saved = JSON.parse(sessionStorage.getItem('vn-flip') || 'null');
      sessionStorage.removeItem('vn-flip');
      const id = new URLSearchParams(location.search).get('id');
      if (saved && saved.id === id && Date.now() - saved.t < 10000) {
        const r = flipTarget.getBoundingClientRect();
        const dx = saved.x - r.left;
        const dy = saved.y - r.top;
        const scale = Math.max(0.35, Math.min(1, saved.w / Math.max(1, r.width)));
        flipTarget.style.transformOrigin = 'left top';
        flipTarget.animate([
          {transform:'translate(' + dx + 'px,' + dy + 'px) scale(' + scale + ')', opacity:0.55},
          {transform:'none', opacity:1},
        ], {duration:460, easing:'cubic-bezier(.2,.9,.25,1)'});
      }
    } catch {}
  }

  // flyTo helper (guide M0/M6): clone flies to a target selector, then
  // removes itself. Presentation only; never blocks navigation or submit.
  window.__vnFlyTo = (source, targetSelector) => {
    if (reduced || !source) return false;
    const target = document.querySelector(targetSelector);
    if (!target) return false;
    const a = source.getBoundingClientRect(), b = target.getBoundingClientRect();
    const clone = source.cloneNode(true);
    clone.setAttribute('aria-hidden','true');
    clone.style.cssText = 'position:fixed;z-index:60;pointer-events:none;margin:0;left:'+a.left+'px;top:'+a.top+'px;width:'+a.width+'px;height:'+a.height+'px;transition:transform 600ms cubic-bezier(.2,0,0,1),opacity 600ms';
    document.body.append(clone);
    requestAnimationFrame(() => {
      clone.style.transform = 'translate('+(b.left-a.left)+'px,'+(b.top-a.top)+'px) scale('+(b.width/Math.max(1,a.width))+')';
      clone.style.opacity = '0.25';
    });
    setTimeout(() => clone.remove(), 650);
    return true;
  };
  for (const el of document.querySelectorAll('[data-motion="fly-to"]')) {
    el.addEventListener('click', () => window.__vnFlyTo(el, el.dataset.flyTarget));
  }


  // M9 loading indicator: any submit marks its button busy (spinner CSS);
  // submission itself is never delayed or changed.
  document.addEventListener('submit', event => {
    const btn = event.submitter;
    if (btn) { btn.classList.add('is-busy'); btn.setAttribute('aria-busy','true'); }
    event.target.setAttribute?.('aria-busy','true');
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    for (const btn of document.querySelectorAll('.is-busy')) {
      btn.classList.remove('is-busy'); btn.removeAttribute('aria-busy');
    }
  });

  // M8 swipe-to-collect sheet. The money form is never cloned or moved:
  // the sheet shows the member summary and one big button to the real
  // collection page, where the server form and allocation rules live.
  const collectRows = [...document.querySelectorAll('tr[data-collect-href]')];
  if (collectRows.length) {
    const sheet = document.createElement('dialog');
    sheet.className = 'collect-sheet';
    sheet.setAttribute('aria-labelledby', 'collect-sheet-name');
    sheet.innerHTML = '<div class="collect-sheet-handle" aria-hidden="true"></div>' +
      '<button type="button" class="collect-sheet-close" aria-label="বন্ধ করুন">×</button>' +
      '<h2 id="collect-sheet-name"></h2><p class="collect-sheet-number"></p>' +
      '<p class="collect-sheet-summary"></p>' +
      '<a class="collect-sheet-go" href="#">আদায় পেজে যান</a>' +
      '<a class="collect-sheet-profile" href="#">সদস্যের প্রোফাইল</a>';
    document.body.append(sheet);
    const goLink = sheet.querySelector('.collect-sheet-go');
    const profileLink = sheet.querySelector('.collect-sheet-profile');
    let lastFocus = null;
    const closeSheet = () => { if (sheet.open) sheet.close(); };
    sheet.querySelector('.collect-sheet-close').addEventListener('click', closeSheet);
    sheet.addEventListener('click', event => { if (event.target === sheet) closeSheet(); });
    sheet.addEventListener('close', () => {
      sheet.style.transform = '';
      lastFocus?.focus?.({preventScroll:true});
    });
    // Drag the sheet down by its handle/header to dismiss.
    let sheetDrag = null;
    sheet.addEventListener('pointerdown', event => {
      if (event.target.closest('a,button')) return;
      sheetDrag = {y:event.clientY, dy:0};
      sheet.setPointerCapture?.(event.pointerId);
    });
    sheet.addEventListener('pointermove', event => {
      if (!sheetDrag) return;
      sheetDrag.dy = Math.max(0, event.clientY - sheetDrag.y);
      if (!reduced) sheet.style.transform = 'translateY(' + sheetDrag.dy + 'px)';
    });
    const sheetRelease = () => {
      if (!sheetDrag) return;
      const dy = sheetDrag.dy; sheetDrag = null;
      if (dy > 90) closeSheet();
      else {
        sheet.style.transition = reduced ? '' : 'transform 420ms cubic-bezier(.2,1.45,.3,1)';
        sheet.style.transform = '';
        setTimeout(() => { sheet.style.transition = ''; }, 440);
      }
    };
    sheet.addEventListener('pointerup', sheetRelease);
    sheet.addEventListener('pointercancel', sheetRelease);
    const openSheet = row => {
      lastFocus = document.activeElement;
      sheet.querySelector('#collect-sheet-name').textContent = row.dataset.memberName || '';
      sheet.querySelector('.collect-sheet-number').textContent =
        'সদস্য নম্বর: ' + (row.dataset.memberNumber || '');
      sheet.querySelector('.collect-sheet-summary').textContent = row.dataset.memberSummary || '';
      goLink.href = row.dataset.collectHref;
      profileLink.href = row.dataset.profileHref || '#';
      if (!sheet.open) sheet.showModal();
      goLink.focus({preventScroll:true});
    };
    const compactEntry = matchMedia('(max-width:720px)');
    const syncMemberEntries = () => {
      for (const row of collectRows) {
        const direct = row.querySelector('.member-row-actions .directory-actions');
        if (direct && row.querySelector('.collect-sheet-open')) direct.style.display = compactEntry.matches ? 'none' : '';
      }
    };
    compactEntry.addEventListener('change',syncMemberEntries);
    for (const row of collectRows) {
      // Keyboard / tap alternative next to the existing entry link.
      const cell = row.querySelector('td:last-child');
      if (cell) {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'collect-sheet-open';
        open.textContent = 'আদায় শিট';
        open.setAttribute('aria-label', (row.dataset.memberName || 'সদস্য') + ' — আদায় শিট খুলুন');
        open.addEventListener('click', () => openSheet(row));
        cell.append(open);
      }
      let drag = null;
      let reveal = null;
      const endReveal = () => { reveal?.remove(); reveal = null; };
      row.addEventListener('pointerdown', event => {
        // Links may start a swipe (a real drag suppresses their click);
        // form controls never do.
        if (event.target.closest('button,input,select,textarea,label,summary,details')) return;
        drag = {x:event.clientX, y:event.clientY, dx:0, active:false, id:event.pointerId};
      });
      row.addEventListener('pointermove', event => {
        if (!drag || event.pointerId !== drag.id) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!drag.active) {
          if (dx < 12 || Math.abs(dx) < Math.abs(dy)) return;
          drag.active = true;
          row.setPointerCapture?.(event.pointerId);
          reveal = document.createElement('div');
          reveal.className = 'swipe-reveal';
          reveal.setAttribute('aria-hidden', 'true');
          reveal.textContent = 'আদায়';
          document.body.append(reveal);
        }
        drag.dx = Math.max(0, Math.min(140, dx));
        if (!reduced) {
          row.style.transform = 'translateX(' + drag.dx + 'px)';
          const rect = row.getBoundingClientRect();
          reveal.style.left = rect.left + 'px';
          reveal.style.top = rect.top + 'px';
          reveal.style.height = rect.height + 'px';
          reveal.style.width = drag.dx + 'px';
          reveal.classList.toggle('is-ready', drag.dx >= 72);
        }
      });
      const release = event => {
        if (!drag || event.pointerId !== drag.id) return;
        const wasDrag = drag.active;
        const dx = drag.dx;
        drag = null;
        endReveal();
        row.style.transition = reduced ? '' : 'transform 420ms cubic-bezier(.2,1.45,.3,1)';
        row.style.transform = '';
        setTimeout(() => { row.style.transition = ''; }, 440);
        if (wasDrag) {
          row.dataset.swiped = '1';
          setTimeout(() => delete row.dataset.swiped, 350);
        }
        if (wasDrag && dx >= 72) openSheet(row);
      };
      row.addEventListener('pointerup', release);
      row.addEventListener('pointercancel', release);
      // Plain tap on the row (mobile) opens the same sheet.
      row.addEventListener('click', event => {
        if (row.dataset.swiped) { event.preventDefault(); event.stopPropagation(); return; }
        if (event.target.closest('a,button,input,select,textarea,label,summary,details')) return;
        if (!matchMedia('(max-width: 720px)').matches) return;
        openSheet(row);
      });
    }
    syncMemberEntries();
  }

  // Motion 13 — drag to confirm. Built only with JS; the real submit
  // button stays visible and usable, and the knob itself is a button:
  // Enter/Space confirms, ArrowRight/ArrowLeft move it step by step.
  if (!reduced) {
    for (const submit of document.querySelectorAll('button[data-motion="drag-confirm"]')) {
      const form = submit.form;
      if (!form || form.querySelector('.drag-confirm')) continue;
      const track = document.createElement('div');
      track.className = 'drag-confirm';
      track.innerHTML = '<span class="drag-confirm-fill" aria-hidden="true"></span>' +
        '<span class="drag-confirm-label" aria-hidden="true">টেনে জমা নিশ্চিত করুন ›››</span>';
      const knob = document.createElement('button');
      knob.type = 'button';
      knob.className = 'drag-confirm-knob';
      knob.textContent = '৳';
      knob.setAttribute('aria-label', 'টেনে জমা নিশ্চিত করুন। কীবোর্ডে ডান তীর চেপে এগিয়ে নিন, অথবা Enter চাপুন');
      track.append(knob);
      submit.before(track);
      let ratio = 0;
      let done = false;
      let dragging = null;
      let suppressClick = false;
      const fill = track.querySelector('.drag-confirm-fill');
      const render = () => {
        const travel = Math.max(0, track.clientWidth - knob.offsetWidth - 8);
        knob.style.transform = 'translateX(' + (ratio * travel) + 'px)';
        fill.style.transform = 'scaleX(' + ratio + ')';
      };
      const settle = () => {
        knob.style.transition = 'transform 420ms cubic-bezier(.2,1.45,.3,1)';
        fill.style.transition = 'transform 420ms cubic-bezier(.2,1.45,.3,1)';
        render();
        setTimeout(() => { knob.style.transition = ''; fill.style.transition = ''; }, 440);
      };
      const confirm = () => {
        if (done) return;
        if (!form.reportValidity()) { ratio = 0; settle(); return; }
        done = true;
        ratio = 1;
        settle();
        knob.disabled = true;
        submit.setAttribute('aria-disabled', 'true');
        form.requestSubmit(submit);
      };
      knob.addEventListener('pointerdown', event => {
        if (done || !event.isPrimary || event.button !== 0) return;
        suppressClick = false;
        dragging = {x:event.clientX, ratio};
        knob.setPointerCapture(event.pointerId);
      });
      knob.addEventListener('pointermove', event => {
        if (!dragging || done) return;
        const travel = Math.max(1, track.clientWidth - knob.offsetWidth - 8);
        ratio = Math.max(0, Math.min(1, dragging.ratio + (event.clientX - dragging.x) / travel));
        if (Math.abs(event.clientX - dragging.x) > 4) suppressClick = true;
        render();
      });
      const release = () => {
        if (!dragging) return;
        dragging = null;
        if (ratio >= 0.85) confirm();
        else { ratio = 0; settle(); }
      };
      knob.addEventListener('pointerup', release);
      const cancel = () => {
        if (!dragging) return;
        dragging = null;
        suppressClick = true;
        ratio = 0;
        settle();
      };
      knob.addEventListener('pointercancel', cancel);
      knob.addEventListener('lostpointercapture', cancel);
      knob.addEventListener('click', event => {
        if (event.detail !== 0 && suppressClick) { suppressClick = false; return; }
        confirm();
      });
      knob.addEventListener('keydown', event => {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          ratio = Math.min(1, ratio + 0.25);
          render();
          if (ratio >= 0.85) confirm();
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          ratio = Math.max(0, ratio - 0.25);
          render();
        }
      });
      render();
    }
  }
}

const signatureMotionScript = inlineFunctionScript(enhanceSignatureMotion);
const signatureMotionHash = createHash('sha256').update(signatureMotionScript).digest('base64');

const officeSessionScript = inlineFunctionScript(protectOfficeForms);
const officeSessionHash = createHash('sha256').update(officeSessionScript).digest('base64');

function renderWorkspace(title, active, role, content, {dashboard = false, deskSession = '', directory = null, adminSection = '', navActive = '', qrSubtitle = ''} = {}) {
  const headerDate = new Intl.DateTimeFormat('bn-BD', {day:'numeric',month:'long',year:'numeric',timeZone:'Asia/Dhaka'}).format(new Date());
  const printable = ['reports', 'cashbook', 'audit'].includes(active);
  const motion = !printable && !['arrears','annual'].includes(active);
  const memberSearch = directory?.memberSearch;
  const searchFields = memberSearch ? Object.entries(memberSearch).filter(([key,value])=>key!=='q'&&value)
    .map(([key,value])=>'<input type="hidden" name="'+escapeHtml(key)+'" value="'+escapeHtml(value)+'">').join('') : '';
  const reportActions = printable ? '<div class="report-actions"><button id="print-page" type="button">প্রিন্ট / PDF</button></div>' : '';
  const currentNav = navActive || adminSection || active;
  const links = simpleNavigation(role, currentNav);
  const showOfficerSwitch = canSwitchOfficerRole(role);
  const pageClasses = [
    dashboard?'office-dashboard':'', directory?'directory-page':'', directory?.admin?'admin-master':'',
    directory?.permissions?'permissions-page':'', qrSubtitle?'qr-workspace':'', 'aurora-shell', 'screenshot-shell', motion?'motion-workspace':'',
  ].filter(Boolean).join(' ');
  const alertItems = role==='credit_officer'?
    [['alert-pending','/reports/daily?pending=1','রসিদ পোস্ট বাকি'],['alert-arrears','/members?loan=overdue','বকেয়া কিস্তি']]:
    [['alert-new-members','/members?today=1','আজকের নতুন সদস্য নিবন্ধন'],['alert-loans','/loans?pending=1','চলমান ঋণ অনুমোদন'],['alert-arrears','/reports/loan-arrears','বকেয়া কিস্তি']];
  const alertMenu='<details class="topbar-alert-menu"><summary class="topbar-bell" aria-label="আজকের বাকি কাজ">🔔<span class="topbar-alert-count" hidden></span></summary><div class="topbar-alert-panel"><strong>আজকের বাকি কাজ</strong>'+alertItems.filter(([,href])=>workspaceLinkAllowed(role,href)).map(([key,href,label])=>'<a href="'+href+'" data-alert-key="'+key+'">'+label+'<span class="alert-count" hidden></span></a>').join('')+'<p class="alert-error" role="status" hidden>সংখ্যা পাওয়া যায়নি। আবার খুলে দেখুন।</p><p class="topbar-alert-empty" hidden>কোনো কাজ বাকি নেই।</p><form method="post" action="/logout"><button type="submit">লগ আউট</button></form></div></details>';
  return `<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  ${officeSessionMeta}
  <title>${title} | বিদ্যানিধি</title>
  ${fontPreload}
  ${favicon}
  ${installHead}
  <link rel="stylesheet" href="${workspaceStyleUrl}">
  ${active === 'annual' ? '<style>@view-transition{navigation:none}</style>' : ''}
  ${printable ? '<style>'+watermarkStyle+'</style>' : ''}
</head>
<body${pageClasses?' class="'+pageClasses+'"':''} data-shared-pc="" data-lock-email="" data-lock-idle-ms="900000">
  <a class="skip" href="#main-content">মূল অংশে যান</a>
  ${printable ? printWatermark : ''}
  <div class="workspace screenshot-workspace">
    <aside class="screenshot-sidebar">
      <a class="brand screenshot-brand" href="${role==='admin'?'/office/admin-dashboard':'/office'}"><img class="brand-mark" src="${logoPath}" alt="" width="44" height="44"><span><strong>বিদ্যানিধি</strong><small>সঞ্চয় ও ঋণদান সমবায় সমিতি</small></span></a>
      <nav class="nav desktop-navigation simple-navigation" aria-label="প্রধান মেনু">${links}</nav>
      <div class="sidebar-officer-card"><span class="sidebar-officer-avatar" data-officer-avatar aria-hidden="true">${officeRoles[role].slice(0,1)}</span><span><strong data-officer-name>${officeRoles[role]}</strong><small><span data-officer-role>${officeRoles[role]}</span>${showOfficerSwitch?' · অফিসার বদল: Alt+O':''}</small></span></div>
    </aside>
    ${mobileWorkspaceNavigation(role,currentNav)}
    <div class="screenshot-main">
      <header class="topbar screenshot-topbar">
        <div class="topbar-title"><h1>${title}</h1>${directory?.subtitle?'<small class="directory-subtitle">'+escapeHtml(directory.subtitle)+'</small>':qrSubtitle?'<small>'+escapeHtml(qrSubtitle)+'</small>':'<time>'+headerDate+'</time>'}</div>
        ${dashboard?'<a class="office-install-link" href="/install" aria-label="বিদ্যানিধি অ্যাপ ইনস্টল করুন">অ্যাপ ইনস্টল</a>':''}
        <form class="topbar-search" method="get" action="${memberSearch?'/members':'/office/search'}"><span aria-hidden="true">⌕</span>${searchFields}<input name="q" type="search" maxlength="100" ${memberSearch?'value="'+escapeHtml(memberSearch.q||'')+'"':'required'} aria-label="সদস্যের নাম, নম্বর বা মোবাইল খুঁজুন" placeholder="নাম, নম্বর বা মোবাইল খুঁজুন"><kbd>/</kbd></form>
        ${alertMenu}
        ${showOfficerSwitch?'<a class="topbar-officer-switch" href="/office#officer-switch"><span aria-hidden="true">⇄</span> অফিসার বদল</a>':''}
        <div class="session">${deskSession || '<span class="topbar-officer"><strong data-officer-name>'+officeRoles[role]+'</strong><small data-officer-role>'+officeRoles[role]+'</small></span><form method="post" action="/logout"><button type="submit">লগ আউট</button></form>'}</div>
      </header>
      <main id="main-content">${directory ? (directory.breadcrumb || '')+(directory.action?'<div class="directory-heading directory-action-row">'+directory.action+'</div>':'') : ''}${reportActions}<div class="${dashboard || directory ? 'surface dashboard-surface' : 'surface'}">${content}</div></main>
    </div>
  </div>
  ${printable ? '<script>' + printAction + '</script>' : ''}
  <script>${officeSessionScript}</script>
  ${motion ? '<script>' + signatureMotionScript + '</script>' : ''}
</body>
</html>`;
}

const adminDashboardPath = '/office/admin-dashboard';
const adminSettingsPath = adminDashboardPath+'?view=settings';

const needsSecondLoanApprovalSql = "l.decision='approved' AND l.legacy_reference IS NULL " +
  "AND vidyanidhi.requires_second_loan_approval(l.requested_bdt) " +
  "AND EXISTS(SELECT 1 FROM vidyanidhi.members m2 WHERE (m2.society_id,m2.id)=(l.society_id,l.member_id) AND m2.status='active') " +
  "AND NOT EXISTS(SELECT 1 FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.application_id)=(l.society_id,l.id)) " +
  "AND NOT EXISTS(SELECT 1 FROM vidyanidhi.loan_second_approvals s WHERE (s.society_id,s.application_id)=(l.society_id,l.id))";

function cashClosingPendingSql(day) {
  return 'SELECT count(*) FROM vidyanidhi.member_collections c WHERE c.society_id=actor.society_id ' +
    'AND c.recorded_at < ((' + day + " + 1)::timestamp AT TIME ZONE 'Asia/Dhaka') " +
    'AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(c.society_id,c.id) ' +
    'AND j.posted_at IS NOT NULL AND j.entry_day <= ' + day + ')';
}

async function adminDashboardData(session,date) {
  const day=sqlText(date)+'::date';
  return JSON.parse(await query([
    'WITH actor AS (SELECT id,society_id,display_name,photo_bytes IS NOT NULL AS has_photo FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
      " AND enabled AND NOT password_change_required AND role='admin' AND society_id="+singleSociety+'),',
    'staff AS (SELECT s.id,s.role,s.display_name,s.username,s.enabled,s.password_change_required,s.photo_bytes IS NOT NULL AS has_photo FROM actor JOIN vidyanidhi.staff_accounts s USING(society_id)),',
    "member_totals AS (SELECT count(*) AS total,count(*) FILTER(WHERE m.status='active') AS active,",
    "count(*) FILTER(WHERE m.status='active' AND "+memberIncompleteSql+") AS incomplete FROM actor JOIN vidyanidhi.members m USING(society_id)),",
    'assignments AS (SELECT ma.officer_id,count(*) AS members FROM actor JOIN vidyanidhi.member_assignments ma USING(society_id) JOIN vidyanidhi.members m ON (m.society_id,m.id)=(ma.society_id,ma.member_id)',
    "WHERE ma.released_at IS NULL AND m.status='active' GROUP BY ma.officer_id),",
    'week_receipts AS (SELECT ma.officer_id,ma.member_id,c.society_id,c.id,c.amount_bdt,c.entry_source,(c.recorded_at AT TIME ZONE \'Asia/Dhaka\')::date AS receipt_day',
    'FROM actor JOIN vidyanidhi.member_collections c USING(society_id) JOIN vidyanidhi.member_assignments ma ON (ma.society_id,ma.id)=(c.society_id,c.assignment_id)',
    "WHERE c.recorded_at>=(("+day+"-6)::timestamp AT TIME ZONE 'Asia/Dhaka') AND c.recorded_at<(("+day+"+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),",
    'daily AS (SELECT w.*,NOT EXISTS(SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(w.society_id,w.id) AND j.posted_at IS NOT NULL) AS pending FROM week_receipts w WHERE receipt_day='+day+'),',
    'week_totals AS (SELECT receipt_day,sum(amount_bdt) AS total FROM week_receipts GROUP BY receipt_day),',
    'trend AS (SELECT ('+day+'-n)::text AS day,coalesce(w.total,0) AS total FROM generate_series(0,6) n LEFT JOIN week_totals w ON w.receipt_day='+day+'-n),',
    'month_receipts AS (SELECT date_trunc(\'month\',(c.recorded_at AT TIME ZONE \'Asia/Dhaka\'))::date AS month,sum(c.amount_bdt) AS total',
    'FROM actor JOIN vidyanidhi.member_collections c USING(society_id) JOIN vidyanidhi.member_assignments ma ON (ma.society_id,ma.id)=(c.society_id,c.assignment_id)',
    "WHERE c.recorded_at>=((date_trunc('month',"+day+")-interval '5 months')::timestamp AT TIME ZONE 'Asia/Dhaka') AND c.recorded_at<(("+day+"+1)::timestamp AT TIME ZONE 'Asia/Dhaka') GROUP BY 1),",
    "monthly AS (SELECT (date_trunc('month',"+day+")-((5-n)||' months')::interval)::date::text AS month,coalesce(m.total,0) AS total FROM generate_series(0,5) n LEFT JOIN month_receipts m ON m.month=(date_trunc('month',"+day+")-((5-n)||' months')::interval)::date),",
    'by_officer AS (SELECT officer_id,sum(amount_bdt) AS total,count(*) FILTER(WHERE pending) AS pending FROM daily GROUP BY officer_id),',
    "officers AS (SELECT s.id::text AS id,s.role,s.display_name,s.has_photo,s.enabled,coalesce(a.members,0) AS members,coalesce(d.total,0) AS total,coalesce(d.pending,0) AS pending",
    "FROM staff s LEFT JOIN assignments a ON a.officer_id=s.id LEFT JOIN by_officer d ON d.officer_id=s.id WHERE s.role IN ('manager','credit_officer') AND (s.enabled OR d.officer_id IS NOT NULL)),",
    'balances AS (SELECT l.account_code,sum(CASE WHEN l.side=\'debit\' THEN l.amount_bdt ELSE -l.amount_bdt END) AS amount',
    'FROM actor JOIN vidyanidhi.journal_entries j USING(society_id) JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)',
    "WHERE j.posted_at IS NOT NULL AND j.entry_day<="+day+" AND l.account_code IN ('cash_on_hand','bank_balance','member_savings_payable','emergency_fund_payable') GROUP BY l.account_code),",
    'loan_balances AS (SELECT count(*) AS active_loans,coalesce(sum(greatest(due.expected-paid.total,0)),0) AS overdue,coalesce(sum(greatest(due.full_schedule-paid.total,0)),0) AS outstanding',
    'FROM actor JOIN vidyanidhi.disbursed_loans d USING(society_id)',
    'CROSS JOIN LATERAL (SELECT coalesce(sum(i.principal_bdt+i.profit_bdt) FILTER(WHERE i.due_on<'+day+'),0) AS expected,',
    'coalesce(sum(i.principal_bdt+i.profit_bdt),0) AS full_schedule FROM vidyanidhi.loan_installments i WHERE (i.society_id,i.application_id)=(d.society_id,d.application_id)) due',
    "CROSS JOIN LATERAL (SELECT coalesce(sum(p.amount_bdt),0) AS total FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment') paid WHERE d.settled_at IS NULL)",
    "SELECT json_build_object('display_name',actor.display_name,'has_photo',actor.has_photo,",
    "'staff',(SELECT count(*) FROM staff WHERE enabled AND NOT password_change_required),'managers',(SELECT count(*) FROM staff WHERE enabled AND NOT password_change_required AND role='manager'),'credit_officers',(SELECT count(*) FROM staff WHERE enabled AND NOT password_change_required AND role='credit_officer'),",
    "'members',(SELECT total FROM member_totals),'active_members',(SELECT active FROM member_totals),",
    "'setup',json_build_object('unnamed',(SELECT count(*) FROM staff WHERE enabled AND role IN ('manager','credit_officer') AND btrim(coalesce(display_name,''))=''),",
    "'unassigned',(SELECT active FROM member_totals)-(SELECT coalesce(sum(members),0) FROM assignments),'incomplete',(SELECT incomplete FROM member_totals),",
    "'opening_posted',EXISTS(SELECT 1 FROM vidyanidhi.office_opening_postings p WHERE p.society_id=actor.society_id),",
    "'dps_policy',EXISTS(SELECT 1 FROM vidyanidhi.term_deposit_policies p WHERE p.society_id=actor.society_id AND p.kind='dps'),",
    "'fdr_policy',EXISTS(SELECT 1 FROM vidyanidhi.term_deposit_policies p WHERE p.society_id=actor.society_id AND p.kind='fdr'),",
     "'temporary_officers',(SELECT count(*) FROM staff WHERE enabled AND role IN ('manager','credit_officer') AND password_change_required),",
     "'assigned_unready',(SELECT count(*) FROM actor JOIN vidyanidhi.member_assignments ma USING(society_id) JOIN vidyanidhi.members m ON (m.society_id,m.id)=(ma.society_id,ma.member_id) JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(ma.society_id,ma.officer_id) WHERE ma.released_at IS NULL AND m.status='active' AND (NOT o.enabled OR o.password_change_required)),",
     "'holidays',(SELECT count(*) FROM vidyanidhi.calendar_days c WHERE c.society_id=actor.society_id AND c.closed AND c.day>=date_trunc('year',"+day+")::date)),",
    "'total',(SELECT coalesce(sum(amount_bdt),0) FROM daily),'members_collected',(SELECT count(DISTINCT member_id) FROM daily),",
    "'trend',(SELECT json_agg(trend ORDER BY day) FROM trend),",
    "'monthly',(SELECT json_agg(monthly ORDER BY month) FROM monthly),",
    "'total_savings',(SELECT -amount FROM balances WHERE account_code='member_savings_payable'),",
    "'active_loans',(SELECT active_loans FROM loan_balances),",
    "'mobile',(SELECT coalesce(sum(amount_bdt),0) FROM daily WHERE entry_source='mobile'),'desktop',(SELECT coalesce(sum(amount_bdt),0) FROM daily WHERE entry_source='desktop'),",
    "'unknown',(SELECT coalesce(sum(amount_bdt),0) FROM daily WHERE entry_source IS NULL),",
    "'cash',(SELECT amount FROM balances WHERE account_code='cash_on_hand'),'bank',(SELECT amount FROM balances WHERE account_code='bank_balance'),",
    "'overdue',(SELECT overdue FROM loan_balances),'outstanding',(SELECT outstanding FROM loan_balances),",
    "'officers',(SELECT coalesce(json_agg(o ORDER BY o.total DESC,o.role,o.id),'[]'::json) FROM officers o),",
     "'shared_pc',(SELECT s.shared_pc_mode FROM vidyanidhi.societies s WHERE s.id=actor.society_id),",
    "'loan_pending',(SELECT count(*) FROM vidyanidhi.loan_applications l WHERE l.society_id=actor.society_id AND l.decision IS NULL),",
    "'second_pending',(SELECT count(*) FROM vidyanidhi.loan_applications l WHERE l.society_id=actor.society_id AND " + needsSecondLoanApprovalSql + '),',
    "'settlement_pending',(SELECT count(*) FROM vidyanidhi.term_deposit_settlement_proposals p WHERE p.society_id=actor.society_id AND p.status='pending'),",
    "'expense_pending',(SELECT count(*) FROM vidyanidhi.expense_vouchers e WHERE e.society_id=actor.society_id AND e.status='pending'),",
    "'member_changes',(SELECT count(*) FROM vidyanidhi.audit_events e WHERE e.society_id=actor.society_id AND e.event_type IN ('member_status_changed','member_deleted')",
    "AND e.event_at>=("+day+"::timestamp AT TIME ZONE 'Asia/Dhaka') AND e.event_at<(("+day+"+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),",
    "'today_disbursed',(SELECT coalesce(sum(principal_bdt),0) FROM vidyanidhi.disbursed_loans d WHERE d.society_id=actor.society_id AND d.disbursed_on="+day+"),",
    "'today_disbursed_count',(SELECT count(*) FROM vidyanidhi.disbursed_loans d WHERE d.society_id=actor.society_id AND d.disbursed_on="+day+"),",
    "'insurance_fund',(SELECT -amount FROM balances WHERE account_code='emergency_fund_payable'),",
    "'approvals',(SELECT coalesce(json_agg(a ORDER BY a.at),'[]'::json) FROM (",
      "SELECT 'loan' AS kind,l.id::text AS id,m.full_name AS title,l.requested_bdt::text AS amount,",
      "coalesce(nullif(btrim(sub.display_name),''),sub.username) AS by_name,l.submitted_at AS at,'/loans/review?id='||l.id AS href",
      "FROM vidyanidhi.loan_applications l JOIN vidyanidhi.members m ON (m.society_id,m.id)=(l.society_id,l.member_id)",
      "JOIN vidyanidhi.staff_accounts sub ON (sub.society_id,sub.id)=(l.society_id,l.submitted_by)",
      "WHERE l.society_id=actor.society_id AND l.decision IS NULL",
      "UNION ALL SELECT 'settlement',p.id::text,p.reference,(p.principal+p.profit)::text,",
      "coalesce(nullif(btrim(sub.display_name),''),sub.username),p.proposed_at,'/reports/term-deposits/settlements'",
      "FROM vidyanidhi.term_deposit_settlement_proposals p",
      "JOIN vidyanidhi.staff_accounts sub ON (sub.society_id,sub.id)=(p.society_id,p.proposed_by)",
      "WHERE p.society_id=actor.society_id AND p.status='pending'",
      "UNION ALL SELECT 'expense',e.id::text,'ভাউচার EXP-'||lpad(e.id::text,6,'0')||' · '||e.note,e.amount::text,",
      "coalesce(nullif(btrim(sub.display_name),''),sub.username),e.requested_at,'/reports/expenses'",
      "FROM vidyanidhi.expense_vouchers e",
      "JOIN vidyanidhi.staff_accounts sub ON (sub.society_id,sub.id)=(e.society_id,e.requested_by)",
      "WHERE e.society_id=actor.society_id AND e.status='pending' ORDER BY at LIMIT 10) a),",
    "'live_staff',(SELECT coalesce(json_agg(ls ORDER BY ls.role_order,ls.name),'[]'::json) FROM (",
      "SELECT s.id::text,coalesce(nullif(btrim(s.display_name),''),'নাম দেওয়া হয়নি') AS name,s.role,s.has_photo,",
      "CASE s.role WHEN 'admin' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END AS role_order,",
      "EXISTS(SELECT 1 FROM vidyanidhi.staff_sessions ss WHERE (ss.society_id,ss.staff_id)=(actor.society_id,s.id) AND ss.expires_at>clock_timestamp()) AS has_session,",
      "(SELECT h.source FROM vidyanidhi.staff_login_history h WHERE (h.society_id,h.staff_id)=(actor.society_id,s.id) ORDER BY h.signed_in_at DESC,h.id DESC LIMIT 1) AS last_source,",
      "(SELECT h.signed_in_at FROM vidyanidhi.staff_login_history h WHERE (h.society_id,h.staff_id)=(actor.society_id,s.id) ORDER BY h.signed_in_at DESC,h.id DESC LIMIT 1) AS last_login_at,",
      "(SELECT e.event_type FROM vidyanidhi.audit_events e WHERE (e.society_id,e.actor_id)=(actor.society_id,s.id) ORDER BY e.event_at DESC,e.id DESC LIMIT 1) AS last_event,",
      "(SELECT e.event_at FROM vidyanidhi.audit_events e WHERE (e.society_id,e.actor_id)=(actor.society_id,s.id) ORDER BY e.event_at DESC,e.id DESC LIMIT 1) AS last_event_at,",
      "(SELECT coalesce(sum(c.amount_bdt),0) FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments ma ON (ma.society_id,ma.id)=(c.society_id,c.assignment_id)",
      "WHERE c.society_id=actor.society_id AND coalesce(c.recorded_by,ma.officer_id)=s.id",
      "AND (c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date="+day+") AS today_total,",
      "(SELECT coalesce(json_agg(ev ORDER BY ev.at DESC),'[]'::json) FROM (SELECT e.event_type AS kind,e.event_at AS at,e.target",
      "FROM vidyanidhi.audit_events e WHERE (e.society_id,e.actor_id)=(actor.society_id,s.id) ORDER BY e.event_at DESC,e.id DESC LIMIT 8) ev) AS timeline",
      "FROM staff s WHERE s.enabled AND NOT s.password_change_required) ls),",
    "'closing_pending',(" + cashClosingPendingSql(day) + "),",
    "'closed',EXISTS(SELECT 1 FROM vidyanidhi.cash_closings c WHERE c.society_id=actor.society_id AND c.business_day>="+day+")) FROM actor;"
  ].join(' '),reportQueryOptions) || 'null');
}

function setupSequence(setup={}, data={}) {
  const bn=new Intl.NumberFormat('bn-BD');
  const steps=[
    {title:'অফিসারের নাম',done:Number(setup.unnamed)===0 && Number(setup.temporary_officers||0)===0 && Number(data.managers)+Number(data.credit_officers)>0,
      detail:Number(setup.temporary_officers||0)>0?bn.format(setup.temporary_officers)+' জন অফিসারের অস্থায়ী পাসওয়ার্ড বদল বাকি':Number(setup.unnamed)>0?bn.format(setup.unnamed)+' জন অফিসারের নাম বাকি':'অফিসার যোগ করুন',href:officerPermissionsPath},
    {title:'সদস্য বরাদ্দ',done:Number(setup.unassigned)===0 && Number(setup.assigned_unready||0)===0 && Number(data.active_members)>0,
      detail:Number(setup.assigned_unready||0)>0?bn.format(setup.assigned_unready)+' জন সদস্য এমন অফিসারের কাছে আছেন যিনি এখনো সক্রিয় নন বা পাসওয়ার্ড বদল বাকি':Number(setup.unassigned)>0?bn.format(setup.unassigned)+' জন সদস্য বরাদ্দের অপেক্ষায়':'সক্রিয় সদস্য যোগ করুন',
      href:Number(data.active_members)>0?quickAssignmentPath:'/members'},
    {title:'সদস্যের প্রোফাইল',done:Number(setup.incomplete)===0,
      detail:bn.format(setup.incomplete||0)+' জন সদস্যের তথ্য বাকি',href:'/members?incomplete=1'},
    {title:'প্রারম্ভিক হিসাব',done:Boolean(setup.opening_posted),
      detail:'প্রারম্ভিক স্থিতি যাচাই ও পোস্ট করুন। মোট স্থিতি → সদস্য মিল → খসড়া → পোস্ট। না মিললে পোস্ট হবে না।',href:'/reports/opening-balances'},
    {title:'ডিপিএস/এফডিআর নীতিমালা',done:Boolean(setup.dps_policy&&setup.fdr_policy),
      detail:!setup.dps_policy?'ডিপিএস নীতিমালা সংরক্ষণ করুন':'এফডিআর নীতিমালা সংরক্ষণ করুন',
      href:'/reports/term-deposits/policy?kind='+(!setup.dps_policy?'dps':'fdr')},
    {title:'বন্ধের দিন',done:Number(setup.holidays)>0,
      detail:'চলতি বছরের ছুটির দিন ক্যালেন্ডারে দিন',href:'/office/calendar'},
  ];
  return {steps,done:steps.filter(step=>step.done).length,total:steps.length,
    next:steps.find(step=>!step.done)||null};
}

// Honest day-over-day note: no percentage when yesterday had no collection.
function collectionChangeNote(today, yesterday) {
  const now = Number(today) || 0;
  const before = Number(yesterday) || 0;
  if (!before) return now ? 'গতকাল আদায় ছিল না' : 'গতকালও আদায় ছিল না';
  if (now === before) return 'গতকালের সমান';
  const pct = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:1}).format(Math.abs(now-before)/before*100);
  return 'গতকালের চেয়ে ' + (now > before ? '+' : '−') + pct + '%';
}
function monthlyChart(monthly) {
  const rows = Array.isArray(monthly) ? monthly : [];
  if (!rows.some(row => Number(row.total) > 0)) return null;
  const monthName = new Intl.DateTimeFormat('bn-BD',{month:'short',timeZone:'UTC'});
  return {points: rows.map(row => Number(row.total) || 0),
    labels: rows.map(row => monthName.format(new Date(row.month + 'T00:00:00Z')))};
}

function dashboardInsight(points, tasks, chartTitle='মাসিক আদায়', labels=[], role='admin') {
  const nums=points.map(v=>Number(v)||0); const actualPeak=Math.max(0,...nums); const peak=Math.max(1,actualPeak);
  const xAt=i=>Math.round(16+i*(nums.length>1?528/(nums.length-1):528)); const coords=nums.map((v,i)=>xAt(i)+','+Math.round(150-(v/peak)*130)).join(' ');
  const bn=new Intl.NumberFormat('bn-BD');
  const seen=new Set(); const unique=tasks.filter(t=>{const k=t.href+'|'+t.title; if(seen.has(k))return false; seen.add(k); return true;});
  const chartBody = actualPeak>0
    ? '<svg viewBox="0 0 560 170" role="img" aria-label="'+escapeHtml(chartTitle)+' চার্ট"><polyline class="insight-line" points="'+coords+'"/>'+
      nums.map((v,i)=>'<circle class="insight-dot" tabindex="0" data-label="'+(labels[i]?escapeHtml(labels[i])+' · ':'')+'আদায় ৳'+bn.format(v)+'" cx="'+xAt(i)+'" cy="'+Math.round(150-(v/peak)*130)+'" r="6"><title>'+(labels[i]?escapeHtml(labels[i])+' · ':'')+'আদায় ৳'+bn.format(v)+'</title></circle>').join('')+
      // Golden tracer rides the same server polyline for 900ms (SMIL);
      // reduced-motion hides it in CSS, the line and dots stay readable.
      '<circle class="insight-tracer" r="7" aria-hidden="true"><animateMotion dur="0.9s" fill="freeze" path="M'+coords.replaceAll(' ',' L')+'"/></circle></svg>'+
      '<p class="insight-tooltip" role="status">বিন্দুতে ছোঁয়ালে অঙ্ক দেখুন · সর্বোচ্চ ৳'+bn.format(actualPeak)+'</p>'
    : workspaceLinkAllowed(role,'/reports/opening-balances')
      ? emptyState('♧','এখনো আদায়ের তথ্য নেই। প্রারম্ভিক জের বসালে হিসাবের ছবি এখানে ফুটবে।','/reports/opening-balances','প্রারম্ভিক জের যোগ করুন')
      : emptyState('♧','এখনো আদায়ের তথ্য নেই।');
  return '<section class="dashboard-insight"><div class="insight-chart"><h2>'+escapeHtml(chartTitle)+'</h2>'+chartBody+'</div>'+
    '<div class="insight-tasks"><h2>আজকের কাজ</h2>'+(unique.length?'<div class="insight-task-cards">'+unique.slice(0,5).map(t=>'<a class="insight-task-card" href="'+t.href+'"><span class="insight-task-check" aria-hidden="true">○</span><span><strong>'+escapeHtml(t.title)+'</strong><small>'+escapeHtml(t.detail||'')+'</small></span><span aria-hidden="true">→</span></a>').join('')+'</div>':emptyState('✓','আজকের জরুরি কাজ বাকি নেই।'))+'</div></section>';
}
// Proportional officer-collection bar: width is this officer's share of
// the best officer today; the taka figure beside it stays the real number.
function officerBar(amount, peak) {
  const width = Number(peak) > 0 ? Math.round(Number(amount) / Number(peak) * 100) : 0;
  return '<span class="officer-bar-track" aria-hidden="true"><span class="officer-bar" style="--bar:' +
    width + '%"></span></span>';
}
function adminMasterPage(date, data, accountId) {
  const avatar=(id,hasPhoto,name)=>hasPhoto?'<img class="desk-avatar" src="/admin/officer/photo?id='+escapeHtml(id)+'" alt="">':
    '<span class="desk-avatar" aria-hidden="true">'+escapeHtml(new Intl.Segmenter('bn').segment(name)[Symbol.iterator]().next().value?.segment || '●')+'</span>';
  const number=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:1});
  const currency=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const taka=amount=>amount==null?'তথ্য নেই':'৳'+currency.format(Number(amount));
  const percent=(amount,total)=>Number(total)>0?number.format(Number(amount)/Number(total)*100)+'%':'—';
  const icon=(glyph,style='')=>'<span class="admin-icon '+style+'" aria-hidden="true">'+glyph+'</span>';
  const cashbook='/reports/cashbook?day='+date;
  const closingLink=cashbook+'#daily-cash-closing';
  const closingPending=Number(data.closing_pending);
  const yesterday = data.trend?.length > 1 ? data.trend[data.trend.length-2].total : null;
  const cards=[
    ['↗','green','আজকের আদায়',taka(data.total),collectionChangeNote(data.total,yesterday)+' · '+number.format(data.members_collected)+' জন সদস্য','/reports/daily'],
    ['▤','','আজ বিতরণ',taka(data.today_disbursed ?? 0),number.format(Number(data.today_disbursed_count||0))+'টি ঋণ বিতরণ হয়েছে','/loans'],
    ['!','gold','বকেয়া কিস্তি (আজকের আগে)',taka(data.overdue),'চলমান ঋণ '+number.format(Number(data.active_loans||0))+'টি · অবশিষ্ট '+taka(data.outstanding),'/reports/loan-arrears'],
    ['৳','green','নগদ স্থিতি',taka(data.cash),'ব্যাংক: '+taka(data.bank),cashbook],
    ['🛡','gold','ঝুঁকি/বীমা তহবিল',taka(data.insurance_fund ?? 0),'বিপদ ও মৃত্যুজনিত খরচের জন্য','/loans'],
  ];
  if(data.feeReceipts)cards.push(['৳','green','আজ ভর্তি ফি',taka(data.feeReceipts.total),bnNum(data.feeReceipts.rows.length)+'টি রসিদ','/reports/daily?day='+date]);
  const kpis='<dl class="admin-kpis">'+cards.map(([glyph,style,label,value,note,href])=>'<div class="admin-card" data-motion="tilt">'+icon(glyph,style)+
    '<dt><a href="'+href+'">'+label+'</a></dt><dd>'+value+'</dd><small>'+(value==='খাতায় তথ্য নেই'?'<a href="/reports/opening-balances">প্রারম্ভিক জের যোগ করুন</a>':note)+'</small></div>').join('')+'</dl>';
  const officerPeak=Math.max(0,...data.officers.map(row=>Number(row.total)||0));
  const performance=data.officers.map(row=>{
    const name=staffLabel(row,row.role==='credit_officer'?'CO':'ম্যানেজার');
    const label=row.display_name?(row.role==='credit_officer'?'CO ':'ম্যানেজার ')+name:name;
    return '<tr><th scope="row"><a href="/admin/officer?id='+escapeHtml(row.id)+'">'+escapeHtml(label)+'</a>'+
      (!row.enabled?'<small>নিষ্ক্রিয় অফিসার</small>':'')+'</th><td>'+number.format(row.members)+' জন</td>'+
      '<td>'+taka(row.total)+officerBar(row.total,officerPeak)+
      (Number(row.pending)?'<small>'+number.format(row.pending)+'টি পোস্ট বাকি</small>':'')+'</td></tr>';
  }).join('');
  const channels=[['▯','','মোবাইল ব্রাউজার আদায়',data.mobile],['▣','green','ডেস্কটপ এন্ট্রি',data.desktop],...(Number(data.unknown)>0?[['?','gold','মাধ্যম নথিভুক্ত নেই',data.unknown]]:[])];
  const operatorName=data.display_name || 'অ্যাডমিন';
  const deskSession='<a href="'+adminDashboardPath+'" aria-label="ড্যাশবোর্ড রিফ্রেশ করুন">⟳</a>'+
    '<form method="post" action="/logout"><button>লগ আউট</button></form>'+
    '<a class="desk-identity" href="/admin/officer?id='+escapeHtml(accountId)+'">'+avatar(accountId,data.has_photo,operatorName)+
    '<span><strong>'+escapeHtml(operatorName)+'</strong><small>অ্যাডমিন</small></span></a>';
  const setup=data.setup;
  const sequence=setup?setupSequence(setup,data):{steps:[],done:0,total:0};
  const checklist=sequence.steps.map(step=>[step.title,step.done,step.detail,step.href]);
  const setupActions=checklist.filter(([,done])=>!done).map(([label,,message,href])=>({title:label,detail:message,href,badge:'সেটআপ'}));
  const pendingActions=[
    ...(Number(data.second_pending)>0?[{title:'বড় ঋণের অনুমোদন',detail:number.format(data.second_pending)+'টি আবেদন অপেক্ষায়',href:'/loans/second',badge:'অনুমোদন'}]:[]),
    ...(Number(data.loan_pending)>0?[{title:'ঋণ পর্যালোচনা',detail:number.format(data.loan_pending)+'টি আবেদন অপেক্ষায়',href:'/loans?pending=1',badge:'ঋণ'}]:[]),
    ...(Number(data.settlement_pending)>0?[{title:'নিষ্পত্তি অনুমোদন',detail:number.format(data.settlement_pending)+'টি ডিপিএস/এফডিআর প্রস্তাব দ্বিতীয় অনুমোদনের অপেক্ষায়',href:'/reports/term-deposits/settlements',badge:'অনুমোদন'}]:[]),
    ...(Number(data.expense_pending)>0?[{title:'খরচ অনুমোদন',detail:number.format(data.expense_pending)+'টি খরচ ভাউচার (৳৫,০০০-এর বেশি) দ্বিতীয় অনুমোদনের অপেক্ষায়',href:'/reports/expenses',badge:'অনুমোদন'}]:[]),
    ...(!data.closed?[{title:'আজকের ক্যাশ সমাপনী',detail:closingPending?number.format(closingPending)+'টি রসিদ পোস্ট বাকি':'দিনের হিসাব বন্ধ করা বাকি',href:closingLink,badge:'সমাপনী'}]:[]),
    ...(Number(data.member_changes)>0?[{title:'সদস্যের অবস্থা পরিবর্তন দেখুন',detail:number.format(data.member_changes)+'টি পরিবর্তন হয়েছে',href:'/reports/audit?kind=member&amp;day='+date,badge:'অডিট'}]:[]),
  ];
  const actions=[...setupActions,...pendingActions];
  const hero=actions[0] || {title:'আজ সব ঠিক আছে',detail:'জরুরি কোনো কাজ বাকি নেই। আজকের আদায় দেখে নিন।',href:'/reports/daily',badge:'শান্ত দিন'};
  const heroPanel=moduleFocusPanel({eyebrow:'অ্যাডমিন',title:hero.title,detail:hero.detail,href:hero.href,action:actions.length?'কাজটি করুন':'আজকের রসিদ দেখুন'});
  const nextActions=actions.slice(1,5);
  const nextPanel=sequence.total&&sequence.done<sequence.total?'<section class="admin-card dashboard-next" aria-label="সেটআপ অগ্রগতি"><h2>সেটআপ অগ্রগতি</h2><p>'+number.format(sequence.done)+' / '+number.format(sequence.total)+' ধাপ সম্পূর্ণ। </p><details><summary>অফিস সেটআপ · সব ধাপ দেখুন</summary><ol>'+checklist.map(([label,done,message,href])=>'<li><a href="'+escapeHtml(href)+'">'+escapeHtml(label)+'</a> — '+(done?'সম্পন্ন':escapeHtml(message))+'</li>').join('')+'</ol></details></section>':'';
  const shortcuts='<nav class="admin-secondary" aria-label="অ্যাডমিনের দ্রুত কাজ"><a href="'+officerPermissionsPath+'?add=1#new-officer">＋ নতুন অফিসার</a>'+
    '<a href="'+officerPermissionsPath+'">'+number.format(Number(data.managers||0)+Number(data.credit_officers||0))+' জন প্রস্তুত অফিসার (পাসওয়ার্ড বদলানো)</a><a href="/members">'+number.format(data.active_members)+' জন সক্রিয় সদস্য</a>'+
    '<a href="/reports/audit?download=csv">↓ অডিট CSV</a></nav>';
  const details='<details class="dashboard-more"><summary>আরও তথ্য দেখুন</summary><div class="dashboard-more-body">'+shortcuts+
    '<div class="admin-columns"><section class="admin-card"><h2>অফিসারভিত্তিক আদায়</h2>'+
    (performance?'<div class="table-scroll"><table class="admin-officer-table"><thead><tr><th scope="col">অফিসার</th><th scope="col">বরাদ্দ সদস্য</th><th scope="col">আজকের আদায়</th></tr></thead><tbody>'+performance+'</tbody></table></div>':emptyState('♧','অফিসারের তথ্য নেই।','/office/admin/officers-permissions','অফিসার যোগ করুন'))+'</section>'+
    '<section class="admin-card"><h2>আদায়ের মাধ্যম</h2><p class="member-meta">'+channels.map(([, ,label,amount])=>label+' '+taka(amount)+' ('+percent(amount,data.total)+')').join(' · ')+'</p></section></div></div></details>';
  const approvalRows = (data.approvals || []).map(item =>
    '<li><a href="' + escapeHtml(item.href) + '">' + ({loan:'ঋণ আবেদন',settlement:'নিষ্পত্তি প্রস্তাব',expense:'খরচ ভাউচার'}[item.kind] || 'অনুমোদন') +
    ' · ' + escapeHtml(item.title) + '</a> · ' + taka(item.amount) +
    '<small>পাঠিয়েছেন ' + escapeHtml(item.by_name) + ' · ' + escapeHtml(bnDateTime(item.at)) + '</small></li>').join('');
  const approvalsPanel = '<section class="admin-card" aria-label="অনুমোদনের অপেক্ষায়"><h2>অনুমোদনের অপেক্ষায়</h2>' +
    (approvalRows ? '<ul class="items approval-list">' + approvalRows + '</ul>'
      : emptyState('✓','অনুমোদনের অপেক্ষায় কিছু নেই।')) +
    '<p class="insurance-claim-availability"><strong>বীমা দাবি</strong><small>দাবির নিয়ম চূড়ান্ত হয়নি</small></p></section>';
  const eventLabel = kind => auditLabels[kind] || kind || 'কাজ নেই';
  const liveStaff = (data.live_staff || []).map(person => {
    const state = person.has_session ? ['active','এখন সক্রিয়']
      : person.last_event === 'staff_locked' ? ['locked','লক']
      : ['out','লগআউট / মেয়াদ শেষ'];
    const source = person.last_source === 'mobile' ? 'মোবাইল'
      : person.last_source === 'desktop' ? 'ডেস্কটপ' : 'জানা নেই';
    const timeline = (person.timeline || []).map(ev =>
      '<li><strong>'+escapeHtml(eventLabel(ev.kind))+'</strong><small>'+escapeHtml(bnDateTime(ev.at))+'</small></li>').join('');
    const timelineId = 'staff-timeline-'+escapeHtml(person.id);
    const timelinePanel = timeline
      ? '<button class="staff-timeline-open" type="button" popovertarget="'+timelineId+'">টাইমলাইন দেখুন</button>'+
        '<section id="'+timelineId+'" class="staff-timeline" popover="auto" aria-labelledby="'+timelineId+'-title">'+
        '<button class="staff-timeline-close" type="button" popovertarget="'+timelineId+'" popovertargetaction="hide" aria-label="টাইমলাইন বন্ধ করুন">×</button>'+
        '<h3 id="'+timelineId+'-title">'+escapeHtml(person.name)+'</h3><p>'+escapeHtml(officeRoles[person.role] || person.role)+'</p>'+
        '<ol>'+timeline+'</ol><p class="member-meta">অবস্থান নেওয়া হয় না। এখানে নথিভুক্ত কাজের সময় দেখানো হয়েছে।</p></section>'
      : '';
    return '<article class="live-staff-card">' + avatar(person.id, person.has_photo, person.name) +
      '<div><strong>' + escapeHtml(person.name) + '</strong><small>' + escapeHtml(officeRoles[person.role] || person.role) + '</small>' +
      '<span class="live-state"><span class="vn-dot vn-dot--' + state[0] + '" aria-hidden="true"></span>' + state[1] + ' · শেষ লগইন: ' + source + '</span>' +
      '<small>শেষ কাজ: ' + (person.last_event ? escapeHtml(eventLabel(person.last_event)) + ' · ' + escapeHtml(bnDateTime(person.last_event_at)) : 'নথিভুক্ত নেই') + '</small>' +
      '<small>আজকের আদায়: ' + taka(person.today_total) + '</small>' +
      timelinePanel +
      '</div></article>';
  }).join('');
  const livePanel = '<section class="admin-card" aria-label="লাইভ স্টাফ"><h2>লাইভ স্টাফ</h2>' +
    '<p class="member-meta">অবস্থা সেশন ও শেষ নথিভুক্ত কাজ থেকে অনুমান করা; অবস্থান (GPS) নেওয়া হয় না।</p>' +
    (liveStaff ? '<div class="live-staff-grid">' + liveStaff + '</div>' : emptyState('♧','সক্রিয় স্টাফ নেই।')) + '</section>';
  const sharedWarning = data.shared_pc
    ? '<p class="member-meta" role="note">শেয়ার্ড পিসি মোড চালু আছে। অ্যাডমিন নিজের ডিভাইস থেকে ঢুকলে হিসাব সবচেয়ে নিরাপদ থাকে।</p>' : '';
  return renderWorkspace('আজকের কাজ',
    'admin-dashboard','admin','<div class="admin-overview dashboard-guchano">'+sharedWarning+kpis+heroPanel+'<div class="admin-monitoring">'+approvalsPanel+livePanel+'</div>'+(()=>{const chart=monthlyChart(data.monthly);return chart?dashboardInsight(chart.points,nextActions,'মাসিক আদায় (গত ৬ মাস)',chart.labels):dashboardInsight(data.trend.map(r=>r.total),nextActions,'গত ৭ দিনের আদায়');})()+nextPanel+details+'</div>',
    {directory:{action:'',admin:true},deskSession});
}
function moduleFocusPanel({eyebrow,title,detail,href,action,numbers=[]}) {
  const nums=numbers.length?'<dl class="module-three" aria-label="তিনটি প্রধান সংখ্যা">'+numbers.slice(0,3).map(([label,value,note])=>
    '<div><dt>'+escapeHtml(label)+'</dt><dd>'+escapeHtml(value)+'</dd>'+(note?'<small>'+escapeHtml(note)+'</small>':'')+'</div>').join('')+'</dl>':'';
  return '<section class="module-focus" aria-label="এখনকার প্রধান কাজ"><div><small>'+escapeHtml(eyebrow)+' · এখনকার প্রধান কাজ</small>'+
    '<h2>'+escapeHtml(title)+'</h2><p>'+escapeHtml(detail)+'</p></div>'+
    (href?'<a href="'+href+'">'+escapeHtml(action)+' <span aria-hidden="true">→</span></a>':'')+'</section>'+nums;
}
function loanModuleFocus({pending=0,approved=0,role=''}) {
  if (Number(pending)>0) return {title:'ঋণ সিদ্ধান্ত বাকি',detail:role==='credit_officer'?'জমা দেওয়া আবেদনের সিদ্ধান্তের অবস্থা দেখুন।':'আবেদন যাচাই করে অনুমোদন বা বাতিল করুন।',href:'/loans?pending=1',action:'সিদ্ধান্ত দেখুন'};
  if (role!=='credit_officer' && workspaceLinkAllowed(role,'/reports/loan-arrears')) return {title:'বকেয়া ঋণে নজর দিন',detail:'সিদ্ধান্ত বাকি নেই। এখন বকেয়া কিস্তি দেখুন।',href:'/reports/loan-arrears',action:'বকেয়া দেখুন'};
  if (role==='credit_officer' && workspaceLinkAllowed(role,'/loans/new')) return {title:'নতুন আবেদন নিন',detail:'সিদ্ধান্ত বাকি নেই। সদস্যের আবেদন শুরু করুন।',href:'/loans/new',action:'আবেদন শুরু করুন'};
  return {title:'ঋণ তালিকা দেখুন',detail:'সিদ্ধান্ত বাকি নেই।',href:'/loans',action:'তালিকা দেখুন'};
}
function depositModuleFocus({kind='dps',policyMissing=false,unposted=0,maturing=0,total=0}) {
  const label=kind==='fdr'?'এফডিআর':'ডিপিএস';
  if (policyMissing) return {title:label+' নীতিমালা সংরক্ষণ করুন',detail:'নীতিমালা না থাকলে নতুন চুক্তি খোলা যাবে না।',href:'/reports/term-deposits/policy?kind='+kind,action:'নীতিমালা দেখুন'};
  if (Number(unposted)>0) return {title:'এফডিআর জমা পোস্ট বাকি',detail:'চুক্তি আছে, কিন্তু নগদ মূল জমা খাতায় যায়নি।',href:'#deposit-register',action:'চুক্তি দেখুন'};
  if (Number(maturing)>0) return {title:'মেয়াদ কাছে এসেছে',detail:'নবায়ন বা নিষ্পত্তির সিদ্ধান্ত নিন।',href:'#deposit-register',action:'চুক্তি দেখুন'};
  if (!Number(total)) return {title:'প্রথম '+label+' চুক্তি যোগ করুন',detail:'সদস্য নম্বর ও চুক্তির তথ্য দিয়ে শুরু করুন।',href:'#deposit-register',action:'তালিকা দেখুন'};
  return {title:'সব ঠিক আছে',detail:'জরুরি মেয়াদ বা পোস্ট বাকি নেই।',href:'#deposit-register',action:'চুক্তি দেখুন'};
}
function expenseModuleFocus({pending=0,total=0}) {
  if (Number(pending)>0) return {title:'পরিশোধ বাকি আছে',detail:'নির্ধারিত কিস্তি নগদে পরিশোধ হলে পোস্ট করুন।',href:'#payable-register',action:'বাকি দেখুন'};
  if (Number(total)>0) return {title:'এই মাসের দায় পরিশোধিত',detail:'বাকি কিস্তি নেই।',href:'#payable-register',action:'তালিকা দেখুন'};
  return {title:'এই মাসে কিস্তি যোগ হয়নি',detail:'দায় থাকলে কিস্তি তালিকায় যোগ করুন।',href:'#payable-register',action:'তালিকা দেখুন'};
}
function closingModuleFocus({todayClosed=false,monthClosed=false,yearClosed=false,closedMonths=0}) {
  if (!todayClosed) return {title:'আজকের নগদ মেলান',detail:'হাতে গোনা নগদ ক্যাশবুকের সঙ্গে মিলিয়ে দিন বন্ধ করুন।',href:'/reports/cashbook',action:'ক্যাশবুক খুলুন'};
  if (!monthClosed) return {title:'মাসের সমাপনী দেখুন',detail:'দৈনিক সমাপনী ঠিক থাকলে মাস চূড়ান্ত করুন।',href:'#closing-periods',action:'সমাপনী দেখুন'};
  if (!yearClosed) return {title:'অর্থবছরের সমাপনী বাকি',detail:'১২ মাস বন্ধ হলেই বছর চূড়ান্ত হবে।',href:'#closing-periods',action:'সমাপনী দেখুন'};
  return {title:'সব সমাপনী হয়েছে',detail:'দিন, মাস ও অর্থবছর বন্ধ আছে।',href:'/reports/annual',action:'অডিট দেখুন'};
}

function officeSettingsControls(settings, action, extraClass, limitValue=settings.loan_application_limit ?? '') {
  const toggle=(kind,label,on)=>permissionToggle(action,'office','',kind,label,on,on?'চালু':'বন্ধ');
  return '<section class="'+extraClass+'" id="office-configuration"><h2>অফিসের কনফিগারেশন</h2>'+
    '<div class="settings-line"><div>১টি পিসি মাল্টি-অফিসার মোড<small>কর্মকর্তা বদলের শর্টকাট এবং অনুমতিপ্রাপ্ত ম্যানেজার বা অ্যাডমিনের অন্য অফিসারের হয়ে আদায় এন্ট্রি।</small></div>'+
    toggle('shared_pc','মাল্টি-অফিসার মোড',settings.shared_pc_mode)+'</div>'+
    '<div class="settings-line"><div>ছবি ও NID সিঙ্ক<small>PC থেকে QR স্ক্যান করে অথবা ফোনে সরাসরি ক্যামেরা দিয়ে ছবি তুলুন। দুই পদ্ধতিতেই এই সুইচ ও অফিসারের ছবি সিঙ্কের অনুমতি চালু থাকতে হবে।</small></div>'+
    toggle('photo_sync','ছবি ও NID সিঙ্ক',settings.mobile_photo_sync)+'</div>'+
    '<div class="settings-line"><label for="loan-cap">নতুন ঋণ আবেদনের সর্বোচ্চ সীমা (৳)</label>'+
    '<form class="settings-cap" action="'+action+'" method="post"><input type="hidden" name="permission_scope" value="office"><input type="hidden" name="permission_kind" value="loan_limit">'+
    '<input id="loan-cap" name="limit" inputmode="decimal" autocomplete="off" maxlength="15" value="'+escapeHtml(limitValue)+'" placeholder="সীমা নেই">'+
    '<button>সীমা সংরক্ষণ</button></form></div><small>সীমা সরাতে ঘর খালি করে সংরক্ষণ করুন। এই সীমা নতুন আবেদনে প্রযোজ্য।</small></section>';
}

async function saveOfficeSettings(session, fields) {
  if (fields.get('permission_scope')!=='office') return 400;
  const kind=fields.get('permission_kind');
  const switches={shared_pc:'shared_pc_mode',photo_sync:'mobile_photo_sync'};
  const allowed=fields.get('allowed');
  let setting, auditTarget;
  if (Object.hasOwn(switches,kind) && ['0','1'].includes(allowed)) {
    setting=switches[kind]+'='+(allowed==='1');
    auditTarget='office:'+kind+':'+allowed;
  } else if (kind==='loan_limit' && fields.has('limit')) {
    const input=fields.get('limit').trim();
    const amount=input?normalizedAmount(input):'NULL';
    if (amount) { setting='loan_application_limit='+amount; auditTarget='office:loan_limit:'+(input?amount:'none'); }
  }
  if (!setting) return 400;
  const saved=await query('WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
    " AND role='admin' AND enabled AND NOT password_change_required AND society_id="+singleSociety+' FOR SHARE), '+
    'updated AS (UPDATE vidyanidhi.societies s SET '+setting+' FROM actor WHERE s.id=actor.society_id RETURNING s.id), '+
    "audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT id,"+session.accountId+",'permission_changed',"+'sqlText(auditTarget) FROM updated RETURNING id) SELECT id FROM updated;');
  return saved?200:403;
}

async function adminSettings(request,response,url,session) {
  let status=200, message='', limitValue;
  if(request.method==='POST') {
    if (!isFormPost(request)) return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    const fields=await readForm(request);
    if(!fields) return send(response,413,render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
    if(fields.has('admission_fee')){
      const amount=fields.get('admission_fee');
      if(!/^\d{1,6}(\.\d{1,2})?$/.test(amount??'')||Number(amount)<=0)return send(response,400,render('<p>সঠিক ভর্তি ফি দিন।</p>'));
      const problem=await verifyControlPin(request,session,fields);
      if(problem)return send(response,403,render('<p>'+escapeHtml(problem)+'</p>'));
      await query('UPDATE vidyanidhi.societies SET admission_fee_bdt='+amount+' WHERE id='+singleSociety);
      return redirect(response,adminSettingsPath+'&saved=1');
    }
    status=await saveOfficeSettings(session,fields);
    if(status===200) return redirect(response,adminSettingsPath+'&saved=1#office-configuration');
    message=status===400?'সঠিক সুইচ বাছুন অথবা শূন্যের বেশি একটি ঋণসীমা দিন।':'সেটিংস সংরক্ষণের অনুমতি যাচাই করা যায়নি।';
    limitValue=fields.get('limit')?.slice(0,15);
  }
  const raw=await query("SELECT json_build_object('display_name',a.display_name,'has_photo',a.photo_bytes IS NOT NULL,"+
    "'shared_pc_mode',s.shared_pc_mode,'mobile_photo_sync',s.mobile_photo_sync,'loan_application_limit',s.loan_application_limit::text,'admission_fee',s.admission_fee_bdt::text) "+
    'FROM vidyanidhi.staff_accounts a JOIN vidyanidhi.societies s ON s.id=a.society_id WHERE a.id='+session.accountId+
    " AND a.role='admin' AND a.enabled AND NOT a.password_change_required AND a.society_id="+singleSociety+';');
  if(!raw)return send(response,403,render('<p>সেটিংস দেখার অনুমতি যাচাই করা যায়নি।</p>'));
  const settings=JSON.parse(raw);
  const deskSession='<a class="desk-identity" href="/admin/officer?id='+session.accountId+'">'+
    (settings.has_photo?'<img src="/admin/officer/photo?id='+session.accountId+'" alt="">':'<span class="desk-avatar" aria-hidden="true">অ</span>')+
    '<span><strong>'+escapeHtml(settings.display_name || 'অ্যাডমিন')+'</strong><small>অ্যাডমিন</small></span></a>'+
    '<form method="post" action="/logout"><button>লগ আউট</button></form>';
  return send(response,status,renderWorkspace('সেটিংস ও কনফিগারেশন','admin-settings','admin',
    (message?'<p role="alert">'+message+'</p>':url.searchParams.get('saved')==='1'?'<p role="status">সেটিংস সংরক্ষণ হয়েছে।</p>':'')+
    officeSettingsControls(settings,adminSettingsPath,'admin-card admin-configuration',limitValue)+ '<section class="admin-card"><h2>নতুন সদস্যের ভর্তি ফি</h2><form method="post" action="'+adminSettingsPath+'"><label>টাকা<input name="admission_fee" required type="number" min=".01" max="999999.99" step=".01" value="'+escapeHtml(settings.admission_fee||'50')+'"></label>'+pinField('অ্যাডমিন PIN')+'<button>সংরক্ষণ করুন</button></form></section>'+
    '<section class="admin-card" id="security" aria-labelledby="security-title"><h2 id="security-title">নিরাপত্তা</h2>'+
    '<p>প্রোফাইল রিসেটের আগে পূর্বরূপ দেখুন। নিশ্চিত করতে অ্যাডমিন PIN লাগবে।</p>'+
    '<div class="factory-reset-actions"><a href="'+factoryResetPath+'?kind=members">সদস্য Factory Reset</a>'+
    '<a href="'+factoryResetPath+'?kind=officers">অফিসার Factory Reset</a></div></section>',
    {directory:{action:'',admin:true},deskSession}));
}

async function adminMaster(request,response,url) {
  const session=activeSession(request);
  if(!session)return redirect(response,'/login');
  const access=await officerAccess(session);
  if(!access)return redirect(response,'/login');
  if(session.temporary || access.temporary)return redirect(response,'/password/change');
  if(access.role!=='admin')return send(response,403,render('<p>অ্যাডমিন ড্যাশবোর্ড শুধু অ্যাডমিনের জন্য।</p><a href="/office">অফিস ডেস্কে ফিরুন</a>'));
  if(url.searchParams.get('view')==='settings')return await adminSettings(request,response,url,session);
  const date=localReportDate.format(new Date());
  const dashboard=await adminDashboardData(session,date);
  if(!dashboard)return send(response,403,render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
  dashboard.feeReceipts=await admissionReceipts(date);
  return send(response,200,adminMasterPage(date,dashboard,session.accountId));
}

// Shared-PC switching preserves the current session until authentication succeeds.
function canSwitchOfficerRole(role) {
  return role==='manager' || role==='credit_officer';
}

function officerSwitchPanel(roster, accountId, sharedPc) {
  const head = '<section class="officer-switch" id="officer-switch" aria-label="অফিসার বদল"><h2>এক পিসিতে অফিসার বদল</h2>';
  if (!sharedPc) return head + '<p>অ্যাডমিন কর্মকর্তা বদলের শর্টকাট বন্ধ রেখেছেন। চালু করতে অ্যাডমিনকে ১টি পিসি মোড চালু করতে বলুন।</p></section>';
  const cards = (roster || []).filter(person=>canSwitchOfficerRole(person.role)).map(person => {
    const name = person.name || person.display_name || person.email || 'অফিসার';
    const current = String(person.id) === String(accountId);
    const initial = new Intl.Segmenter('bn').segment(name)[Symbol.iterator]().next().value?.segment || '●';
    const avatar = person.has_photo
      ? '<img class="officer-avatar officer-avatar-photo" src="/admin/officer/photo?id=' + escapeHtml(person.id) + '" alt="">'
      : '<span class="officer-avatar" data-avatar-role="'+escapeHtml(person.role || '')+'" aria-hidden="true">' + escapeHtml(initial) + '</span>';
    const inner = (person.pin_locked?'<span class="pin-locked">🔒 PIN লক</span>':'') + avatar + '<strong>' + escapeHtml(name) + '</strong><small>' +
      escapeHtml(officeRoles[person.role] || 'কর্মকর্তা') + '</small><small class="officer-email">' +
      escapeHtml(person.email || '') + '</small>' +
      (current ? '<span class="officer-current-badge">এখন সক্রিয়</span>' : '');
    if (current) return permits('collection.entry')
      ? '<a class="officer-card is-current" data-officer-switch data-switch-id="' + escapeHtml(person.id) +
        '" href="/collection" aria-current="true" aria-label="' + escapeHtml(name) + ' · এখন সক্রিয়">' + inner + '</a>'
      : '<span class="officer-card is-current" aria-current="true" aria-label="' + escapeHtml(name) + ' · এখন সক্রিয়">' + inner + '</span>';
    return '<form class="officer-switch-form" method="post" action="/logout?next_email=' +
      encodeURIComponent(person.email || '') + '"><button class="officer-card" data-officer-switch data-switch-id="' +
      escapeHtml(person.id) + '" aria-label="' + escapeHtml(name) + ' হিসেবে লগইন করুন">' + inner + '</button></form>';
  }).join('');
  return head + '<button type="button" class="officer-switch-close" data-switch-close aria-label="বন্ধ করুন" hidden>×</button>'+
    '<div class="desk-modes officer-carousel officer-roster">' + cards + '</div>'+
    '<div class="officer-switch-controls"><button type="button" data-switch-step aria-label="আগের অফিসার" hidden>‹</button>'+
    '<p>অফিসার বেছে PIN বা পাসওয়ার্ড দিন · <a href="/office/staff-pins">স্টাফ ও PIN</a></p><button type="button" data-switch-step aria-label="পরের অফিসার" hidden>›</button></div></section>';
}

function officeDashboard(role, date, summary, accountId, qrReady, sharedPc=true) {
  const money = new Intl.NumberFormat('bn-BD', {maximumFractionDigits: 2});
  const day = new Intl.DateTimeFormat('bn-BD', {dateStyle: 'long', timeZone: 'Asia/Dhaka'});
  const officer = role === 'credit_officer';
  const canOpen = href => workspaceLinkAllowed(role,href);
  const collectionLink = canOpen('/collection') ? '/collection' : '';
  const taka = value => value == null ? 'খাতায় তথ্য নেই' : '৳'+money.format(Number(value));
  const tasks = officer ? [['রসিদ পোস্ট বাকি — হিসাব মেলাতে দেখুন', summary.pending, '/reports/daily?pending=1']] : [
    ['আজকের নতুন সদস্য নিবন্ধন', summary.new_members, '/members?today=1'],
    ['চলমান ঋণ অনুমোদন', summary.loans, '/loans?pending=1'],
    ['নিষ্পত্তি অনুমোদন', summary.settlement_pending, '/reports/term-deposits/settlements'],
    ['খরচ অনুমোদন', summary.expense_pending, '/reports/expenses'],
    ['বকেয়া কিস্তি', summary.arrears_count, '/reports/loan-arrears'],
  ];
  const kpiIcon = (glyph, style='') => '<span class="admin-icon admin-icon-spaced '+style+'" aria-hidden="true">'+glyph+'</span>';
  const yesterday = summary.weekly?.length > 1 ? summary.weekly[summary.weekly.length-2].amount : null;
  const changeNote = collectionChangeNote(summary.total, yesterday);
  const remainingMembers=Math.max(0,Number(summary.active_members)-Number(summary.collected_members));
  const metrics = officer ? [
    [kpiIcon('↗','green'),'আজকের মোট আদায়',taka(summary.total),'/reports/daily',changeNote],
    [kpiIcon('♧',''),'বাকি',money.format(remainingMembers)+' জন','/collection',money.format(Number(summary.collected_members))+' জনের আদায় হয়েছে'],
    [kpiIcon('!','gold'),'বকেয়া',money.format(Number(summary.arrears_count||0))+' জন','/members?loan=overdue','বকেয়া ঋণের সদস্য'],
  ] : [
    [kpiIcon('৳','green'),'হাতে নগদ',taka(summary.cash),'/reports/cashbook','খাতার নগদ স্থিতি'],
    [kpiIcon('▤','green'),'ব্যাংকের স্থিতি',taka(summary.bank),'/reports/cashbook','খাতার ব্যাংক স্থিতি'],
    [kpiIcon('↗','green'),'আজকের মোট আদায়',taka(summary.total),'/reports/daily',changeNote+' · '+money.format(Number(summary.collected_members))+' জন সদস্য'],
  ];
  const officerPeak = Math.max(0, ...summary.officers.map(row => Number(row.total) || 0));
  const officers = summary.officers.map(row => '<li><span>'+escapeHtml(row.name)+'<small>'+officeRoles[row.role]+'</small>'+
    (role==='manager' ? officerBar(row.total, officerPeak) : '') +
    '</span><span><strong>'+taka(row.total)+'</strong><small>'+money.format(Number(row.members))+' জন</small></span></li>').join('');
  const recent = summary.recent.map(row => '<li><a href="/print/receipt?id='+escapeHtml(row.id)+'">'+escapeHtml(row.full_name)+'</a><span>সদস্য নম্বর: '+escapeHtml(row.member_number)+'</span><span>'+escapeHtml(row.officer)+'</span><strong>'+taka(row.amount)+'</strong><time>'+day.format(new Date(row.recorded_at))+'</time></li>').join('');
  const modes = ['manager','credit_officer'].map(target => {
    const label = officeRoles[target]+' এন্ট্রি';
    const indicator = '<span class="desk-mode-indicator" aria-hidden="true"></span>';
    if (role === target) return (collectionLink?'<a class="mode-active officer-card" href="/collection" aria-label="'+label+' · বর্তমান">':'<span class="mode-active officer-card" aria-label="'+label+' · বর্তমান">')+'<span class="officer-avatar" aria-hidden="true">'+escapeHtml(officeRoles[target].slice(0,1))+'</span>'+label+indicator+(collectionLink?'</a>':'</span>');
    return '<form method="post" action="/logout?next_role='+target+'"><button class="officer-card" aria-label="'+label+' · অন্য অ্যাকাউন্টে প্রবেশ করুন"><span class="officer-avatar" aria-hidden="true">'+escapeHtml(officeRoles[target].slice(0,1))+'</span>'+label+''+indicator+'</button></form>';
  }).join('');
  // No transfer is created while rendering: the raw QR key cannot be
  // recovered from its stored hash, so opening a QR is an explicit POST.
  const qr = qrReady ? '<div class="desk-qr-line"><p>ফোনে স্ক্যান করে NID-এর দুই পাশ পাঠান। সদস্যের প্রোফাইল থেকে ছবিও যোগ করা যায়।</p>'+photoQrButton('nid','','QR খুলুন')+'</div>' : '<p>মোবাইল থেকে NID পাঠাতে সদস্য নিবন্ধনের অনুমতি প্রয়োজন।</p>';
  const profile = '<a class="desk-identity" href="/admin/officer?id='+escapeHtml(accountId)+'">'+
    (summary.has_photo ? '<img src="/admin/officer/photo?id='+escapeHtml(accountId)+'" alt="">' : '<span class="desk-avatar" aria-hidden="true">●</span>')+
    '<span><strong>'+escapeHtml(summary.display_name || officeRoles[role])+'</strong><small>'+officeRoles[role]+'</small></span></a>';
  const deskSession = '<form method="post" action="/logout"><button>লগ আউট</button></form>'+profile;
  const hero = officer ?
    (Number(summary.pending)>0 ? {title:'রসিদ হিসাবভুক্তি দেখুন',detail:money.format(Number(summary.pending))+'টি রসিদ পোস্টের অপেক্ষায় আছে।',href:'/reports/daily?pending=1',action:'রসিদ দেখুন'} :
      remainingMembers>0 ? {title:'আদায় শুরু করুন',detail:money.format(remainingMembers)+' জন সদস্যের আদায় এখনো বাকি।',href:'/collection',action:'আদায়ে যান'} :
      {title:'আজকের আদায় শেষ',detail:'বরাদ্দের সব সদস্যের আদায় হয়েছে। রসিদ মিলিয়ে নিন।',href:'/reports/daily',action:'রসিদ দেখুন'}) :
    (Number(summary.unassigned)>0 && canOpen('/members/quick-assignment') ? {title:'সদস্য বরাদ্দ বাকি',detail:money.format(Number(summary.unassigned))+' জন সদস্য এখনো অফিসারের অধীনে যাননি। সেটআপ শেষ না হলে আদায় আটকে থাকবে।',href:'/members/quick-assignment',action:'বরাদ্দ দেখুন'} :
      summary.opening_posted===false && canOpen('/reports/opening-balances') ? {title:'প্রারম্ভিক হিসাব বাকি',detail:'শিকড়ের স্থিতি পোস্ট না হলে হিসাব সম্পূর্ণ হবে না।',href:'/reports/opening-balances',action:'প্রারম্ভিক হিসাব দেখুন'} :
      Number(summary.incomplete)>0 ? {title:'অসম্পূর্ণ প্রোফাইল',detail:money.format(Number(summary.incomplete))+' জন সদস্যের তথ্য বাকি।',href:'/members?incomplete=1',action:'প্রোফাইল দেখুন'} :
      Number(summary.loans)>0 ? {title:'ঋণ অনুমোদন দেখুন',detail:money.format(Number(summary.loans))+'টি আবেদন সিদ্ধান্তের অপেক্ষায় আছে।',href:'/loans?pending=1',action:'ঋণ দেখুন'} :
      Number(summary.settlement_pending)>0 ? {title:'নিষ্পত্তি অনুমোদন দেখুন',detail:money.format(Number(summary.settlement_pending))+'টি ডিপিএস/এফডিআর প্রস্তাব দ্বিতীয় অনুমোদনের অপেক্ষায় আছে।',href:'/reports/term-deposits/settlements',action:'প্রস্তাব দেখুন'} :
      Number(summary.expense_pending)>0 && canOpen('/reports/expenses') ? {title:'খরচ অনুমোদন দেখুন',detail:money.format(Number(summary.expense_pending))+'টি খরচ ভাউচার দ্বিতীয় অনুমোদনের অপেক্ষায় আছে।',href:'/reports/expenses',action:'ভাউচার দেখুন'} :
      Number(summary.arrears_count)>0 && canOpen('/reports/loan-arrears') ? {title:'বকেয়া কিস্তিতে নজর দিন',detail:money.format(Number(summary.arrears_count))+'টি বকেয়া কিস্তি আছে।',href:'/reports/loan-arrears',action:'বকেয়া দেখুন'} :
      Number(summary.new_members)>0 ? {title:'নতুন সদস্য দেখুন',detail:'আজ '+money.format(Number(summary.new_members))+' জন নতুন সদস্য নিবন্ধিত হয়েছেন।',href:'/members?today=1',action:'সদস্য দেখুন'} :
      {title:'আজ সব ঠিক আছে',detail:'জরুরি কোনো কাজ বাকি নেই। আজকের আদায় দেখে নিন।',href:'/reports/daily',action:'আজকের রসিদ দেখুন'});
  const heroPanel=moduleFocusPanel({eyebrow:officer?'আমার আদায়':'দৈনিক কার্যক্রম',title:hero.title,detail:hero.detail,href:canOpen(hero.href)?hero.href:'',action:hero.action});
  const nextTasks=tasks.filter(([,count,href])=>Number(count)>0 && href!==hero.href && canOpen(href));
  const officeWeek = summary.weekly || [];
  const weekPeak = Math.max(1, ...officeWeek.map(row => Number(row.amount) || 0));
  const weekday = new Intl.DateTimeFormat('bn-BD',{weekday:'short',timeZone:'Asia/Dhaka'});
  const labels = officeWeek.map(row => {
    const amount = Number(row.amount) || 0;
    const hint = bnDay(row.day) + ' · ' + taka(amount) +
      (row.receipts == null ? '' : ' · ' + bnNum(row.receipts) + 'টি রসিদ');
    return '<li><a href="/reports/daily?day=' + escapeHtml(row.day) + '"' +
      (row.day === date ? ' aria-current="date"' : '') +
      ' aria-label="' + escapeHtml(hint) + '">' +
      '<span class="office-week-tip" aria-hidden="true">' + escapeHtml(hint) + '</span>' +
      '<span class="office-week-value">' + taka(amount) + '</span>' +
      '<span class="office-week-track" aria-hidden="true"><i style="--bar:' +
      Math.max(0, amount / weekPeak * 100) + '%"></i></span><time datetime="' + escapeHtml(row.day) + '">' +
      weekday.format(new Date(row.day + 'T00:00:00Z')) + '</time></a></li>';
  }).join('');
  const recentPanel='<section class="desk-recent"><h2>সর্বশেষ ৫টি আদায়</h2>'+
    (recent?'<ul>'+recent+'</ul>':emptyState('♧','এখনও কোনো আদায় নেই।',collectionLink,'আদায় নিন'))+'</section>';
  const officerSummary = '<section class="desk-queue office-week-officers"><h2>অফিসারভিত্তিক আদায়</h2>' +
    (officers ? '<ul class="desk-officers">' + officers + '</ul>' : emptyState('♧','আজ কোনো আদায় নেই।',collectionLink,'আদায় নিন')) +
    (!officer && summary.recent.length ? '<div class="office-week-receipts"><h3>সর্বশেষ রসিদ</h3><ul>'+
      summary.recent.slice(0,3).map(row=>'<li><a href="/print/receipt?id='+escapeHtml(row.id)+'">'+
        escapeHtml(row.full_name)+'</a><strong>'+taka(row.amount)+'</strong></li>').join('')+'</ul></div>':'') + '</section>';
  const overview = '<div class="office-week-layout"><section class="insight-chart office-week-chart"><h2>গত সাত দিনের আদায়</h2>' +
    (labels ? '<ul class="office-week-bars">' + labels + '</ul>' : '<p>আদায়ের তথ্য নেই।</p>') +
    '</section>' + officerSummary + '</div>';
  const chart = monthlyChart(summary.monthly);
  const insight = dashboardInsight(chart?.points || officeWeek.map(row=>row.amount),
    nextTasks.map(([label,count,href])=>({title:label,detail:money.format(Number(count))+'টি',href})),
    chart ? 'মাসিক আদায় (গত ৬ মাস)' : 'গত ৭ দিনের আদায়', chart?.labels, role);
  const details='<details class="dashboard-more"><summary>আরও তথ্য দেখুন</summary><div class="dashboard-more-body">'+
    (officer ? officerSummary : heroPanel + insight) +
    (officer ? recentPanel : '') +
    '<div class="desk-sync-row"><section class="desk-mobile-sync"><h2>মোবাইল QR সিঙ্ক</h2>'+qr+'</section></div></div></details>';
  return renderWorkspace(officer ? 'আজকের কাজ' : 'দৈনিক কার্যক্রম', 'office', role,
    '<dl class="dashboard-kpis dashboard-three'+(officer?' officer-dashboard-kpis':'')+'" aria-label="আজকের তিনটি প্রধান সংখ্যা">'+metrics.map(([iconHtml,label,value,href,note])=>'<div data-motion="tilt">'+iconHtml+'<dt>'+(canOpen(href)?'<a href="'+href+'">'+label+'</a>':label)+'</dt><dd><span'+(value==='খাতায় তথ্য নেই'?' class="metric-unavailable"':'')+'>'+value+'</span><small>'+note+'</small></dd></div>').join('')+'</dl>'+
    (officer ? heroPanel+insight : overview) +
    (summary.roster?.length ? officerSwitchPanel(summary.roster,accountId,sharedPc)
      : '<section class="officer-switch" id="officer-switch" aria-label="অফিসার বদল"><h2>অফিসার বদলুন</h2>'+(sharedPc?'<div class="desk-modes officer-carousel">'+modes+'</div><p>কার্ডে চাপ দিন অথবা Alt+O চাপুন। অন্য অফিসারে গেলে ইমেইল ও পাসওয়ার্ড দিয়ে লগইন করতে হবে।</p>':'<p>অ্যাডমিন কর্মকর্তা বদলের শর্টকাট বন্ধ রেখেছেন। চালু করতে অ্যাডমিনকে ১টি পিসি মোড চালু করতে বলুন।</p>')+'</section>')+details,
    {dashboard: true, deskSession});
}
async function officeSearch(request,response,url){
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  const term=(url.searchParams.get('q')??'').replace(/\u0000/g,'').trim().normalize('NFC').slice(0,100);
  const form='<form method="get" action="/office/search" class="member-list-search"><label for="office-search">সদস্যের নাম, নম্বর বা রসিদ নম্বর</label><input type="search" name="q" id="office-search" required maxlength="100" value="'+escapeHtml(term)+'"><button>খুঁজুন</button></form>';
  const page=body=>send(response,200,renderWorkspace('সদস্য ও রসিদ খুঁজুন','office',access.role,form+body));
  if(!term)return page('<p>সদস্যের নাম, নম্বর বা রসিদ নম্বর লিখে খুঁজুন।</p>');
  const receipt=latinDigits(term).replace(/^#/, '');
  const memberTerm=sqlText(term), digitTerm=sqlText(latinDigits(term));
  const rows=JSON.parse(await query([
    'WITH actor AS (SELECT id,society_id,role FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+' AND society_id='+singleSociety+' AND enabled AND NOT password_change_required),',
    'members AS (SELECT m.id::text,m.full_name,m.member_number FROM actor JOIN vidyanidhi.members m USING (society_id)',
    "WHERE (actor.role IN ('admin','manager') OR EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id,a.officer_id)=(m.society_id,m.id,actor.id) AND a.released_at IS NULL))",
    'AND (strpos(lower(normalize(m.full_name)),lower('+memberTerm+'))>0 OR strpos(translate(lower(m.member_number),\'০১২৩৪৫৬৭৮৯\',\'0123456789\'),lower('+digitTerm+'))>0) ORDER BY m.full_name,m.id LIMIT 30),',
    'receipts AS (SELECT c.id::text,m.full_name,c.amount_bdt::text AS amount FROM actor JOIN vidyanidhi.member_collections c USING (society_id)',
    'JOIN vidyanidhi.member_assignments a ON (a.society_id,a.id)=(c.society_id,c.assignment_id) JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id)',
    "WHERE (actor.role IN ('admin','manager') OR a.officer_id=actor.id) AND "+(validRecordId(receipt)?'c.id='+receipt:'false')+')',
    "SELECT json_build_object('members',(SELECT coalesce(json_agg(members),'[]') FROM members),'receipts',(SELECT coalesce(json_agg(receipts),'[]') FROM receipts));",
  ].join(' ')));
  const list=(title,items,renderRow)=>items.length?'<section class="profile-panel"><h2>'+title+'</h2><ul class="items">'+items.map(renderRow).join('')+'</ul></section>':'';
  return page(list('সদস্য',rows.members,m=>'<li><a href="/members/profile?id='+escapeHtml(m.id)+'">'+escapeHtml(m.full_name)+'</a> · '+escapeHtml(m.member_number)+'</li>')+
    list('রসিদ',rows.receipts,r=>'<li><a href="/print/receipt?id='+escapeHtml(r.id)+'">রসিদ '+bnNum(r.id)+'</a> · '+escapeHtml(r.full_name)+' · '+bnTaka(r.amount)+'</li>')+
    (!rows.members.length&&!rows.receipts.length?emptyState('♧','কোনো ফল পাওয়া যায়নি।','/members','সদস্য তালিকা দেখুন'):''));
}

async function officeSummary(session, date) {
  return JSON.parse(await query([
    'WITH actor AS (SELECT id, society_id, role, display_name, photo_bytes IS NOT NULL AS has_photo FROM vidyanidhi.staff_accounts',
    'WHERE id = ' + session.accountId + ' AND enabled AND NOT password_change_required AND society_id = ' + singleSociety + '),',
    'balances AS (SELECT l.account_code,sum(CASE WHEN l.side=\'debit\' THEN l.amount_bdt ELSE -l.amount_bdt END)::text AS balance '+
    'FROM actor JOIN vidyanidhi.journal_entries j USING (society_id) JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id) '+
    "WHERE actor.role IN ('admin','manager') AND j.posted_at IS NOT NULL AND j.entry_day<='"+date+"'::date AND l.account_code IN ('cash_on_hand','bank_balance') GROUP BY l.account_code),",
    'arrears AS (SELECT count(*) FILTER (WHERE due.amount>paid.amount) AS overdue_count FROM actor JOIN vidyanidhi.disbursed_loans d USING (society_id) '+
    'CROSS JOIN LATERAL (SELECT coalesce(sum(i.principal_bdt+i.profit_bdt),0) AS amount FROM vidyanidhi.loan_installments i WHERE (i.society_id,i.application_id)=(d.society_id,d.application_id) '+
    "AND i.due_on<'"+date+"'::date) due CROSS JOIN LATERAL (SELECT coalesce(sum(p.amount_bdt),0) AS amount FROM vidyanidhi.loan_receipt_postings p "+
    "WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment') paid WHERE (actor.role IN ('admin','manager') OR EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id,a.officer_id)=(d.society_id,d.member_id,actor.id) AND a.released_at IS NULL)) AND d.settled_at IS NULL)",
    ', daily_collections AS (SELECT (c.recorded_at AT TIME ZONE \'Asia/Dhaka\')::date AS day, sum(c.amount_bdt) AS amount,count(*) AS receipts',
    'FROM actor JOIN vidyanidhi.member_assignments a USING (society_id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id)',
    "WHERE (actor.role IN ('admin','manager') OR (actor.role='credit_officer' AND a.officer_id=actor.id))",
    "AND c.recorded_at >= (('" + date + "'::date - 6)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    "AND c.recorded_at < (('" + date + "'::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka') GROUP BY 1)",
    ", monthly_collections AS (SELECT date_trunc('month',(c.recorded_at AT TIME ZONE 'Asia/Dhaka'))::date AS month, sum(c.amount_bdt) AS amount",
    'FROM actor JOIN vidyanidhi.member_assignments a USING (society_id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id)',
    "WHERE (actor.role IN ('admin','manager') OR (actor.role='credit_officer' AND a.officer_id=actor.id))",
    "AND c.recorded_at >= ((date_trunc('month','" + date + "'::date)-interval '5 months')::timestamp AT TIME ZONE 'Asia/Dhaka')",
    "AND c.recorded_at < (('" + date + "'::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka') GROUP BY 1)",
    ", active_loans AS (SELECT count(*) AS loan_count,coalesce(sum(greatest(sched.amount-paid.amount,0)),0) AS outstanding",
    'FROM actor JOIN vidyanidhi.disbursed_loans d USING (society_id)',
    'CROSS JOIN LATERAL (SELECT coalesce(sum(i.principal_bdt+i.profit_bdt),0) AS amount FROM vidyanidhi.loan_installments i WHERE (i.society_id,i.application_id)=(d.society_id,d.application_id)) sched',
    "CROSS JOIN LATERAL (SELECT coalesce(sum(p.amount_bdt),0) AS amount FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment') paid",
    "WHERE d.settled_at IS NULL AND (actor.role IN ('admin','manager') OR EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id,a.officer_id)=(d.society_id,d.member_id,actor.id) AND a.released_at IS NULL)))",
    "SELECT json_build_object('cash',(SELECT balance FROM balances WHERE account_code='cash_on_hand'),'bank',(SELECT balance FROM balances WHERE account_code='bank_balance'),'arrears_count',(SELECT overdue_count FROM arrears),",
    "'display_name',(SELECT display_name FROM actor),'has_photo',(SELECT has_photo FROM actor),",
    "'new_members',(SELECT count(*) FROM actor JOIN vidyanidhi.members m USING(society_id) WHERE actor.role IN ('admin','manager') AND m.status='active' AND (m.created_at AT TIME ZONE 'Asia/Dhaka')::date='"+date+"'::date),",
    "'active_members',(SELECT count(*)::text FROM actor JOIN vidyanidhi.members m USING(society_id) WHERE m.status='active' AND (actor.role IN ('admin','manager') OR EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id,a.officer_id)=(m.society_id,m.id,actor.id) AND a.released_at IS NULL))),",
    "'collected_members',(SELECT count(DISTINCT a.member_id)::text FROM actor JOIN vidyanidhi.member_assignments a USING(society_id) JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id) WHERE (actor.role IN ('admin','manager') OR a.officer_id=actor.id) AND c.recorded_at >= ('"+date+"'::date::timestamp AT TIME ZONE 'Asia/Dhaka') AND c.recorded_at < ((('"+date+"'::date+1)::timestamp) AT TIME ZONE 'Asia/Dhaka')),",
    "'officers',(SELECT coalesce(json_agg(o ORDER BY o.total::numeric DESC,o.name),'[]'::json) FROM (SELECT coalesce(s.display_name,s.username) AS name,s.role,sum(c.amount_bdt)::text AS total,count(DISTINCT a.member_id)::text AS members FROM actor JOIN vidyanidhi.member_assignments a USING(society_id) JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id) JOIN vidyanidhi.staff_accounts s ON (s.society_id,s.id)=(a.society_id,a.officer_id) WHERE (actor.role IN ('admin','manager') OR a.officer_id=actor.id) AND c.recorded_at >= ('"+date+"'::date::timestamp AT TIME ZONE 'Asia/Dhaka') AND c.recorded_at < ((('"+date+"'::date+1)::timestamp) AT TIME ZONE 'Asia/Dhaka') GROUP BY s.id) o),",
    "'total', coalesce((SELECT amount::text FROM daily_collections WHERE day='" + date + "'::date), '0.00'),",
    "'weekly', (SELECT json_agg(json_build_object('day', days.day, 'amount', coalesce(d.amount,0),'receipts',coalesce(d.receipts,0)) ORDER BY days.day)",
    "FROM (SELECT '" + date + "'::date - i AS day FROM generate_series(0,6) AS offsets(i)) days LEFT JOIN daily_collections d ON d.day=days.day),",
    "'monthly', (SELECT json_agg(json_build_object('month', months.month::text, 'total', coalesce(mc.amount,0)) ORDER BY months.month)",
    "FROM (SELECT (date_trunc('month','" + date + "'::date)-((5-i)||' months')::interval)::date AS month FROM generate_series(0,5) AS offsets(i)) months LEFT JOIN monthly_collections mc ON mc.month=months.month),",
    "'savings_total', (SELECT round(coalesce(sum(s.opening_bdt+coalesce((SELECT sum(l.amount_bdt) FROM vidyanidhi.savings_receipt_postings p JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(p.society_id,p.journal_id) AND j.posted_at IS NOT NULL JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id) AND l.side='credit' AND l.account_code='member_savings_payable' WHERE (p.society_id,p.savings_account_id)=(s.society_id,s.id)),0)-coalesce((SELECT sum(w.amount_bdt) FROM vidyanidhi.savings_withdrawals w WHERE (w.society_id,w.account_id)=(s.society_id,s.id)),0)),0),2)::text FROM actor JOIN vidyanidhi.savings_accounts s USING (society_id) WHERE actor.role IN ('admin','manager') OR EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id,a.officer_id)=(s.society_id,s.member_id,actor.id) AND a.released_at IS NULL)),",
    "'active_loans', (SELECT loan_count FROM active_loans), 'outstanding', (SELECT outstanding FROM active_loans),",
    "'recent',(SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC,r.id DESC),'[]'::json) FROM (SELECT c.id::text AS id,m.full_name,m.member_number,coalesce(s.display_name,s.username) AS officer,c.amount_bdt::text AS amount,to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka','HH24:MI') AS time,c.recorded_at FROM actor JOIN vidyanidhi.member_assignments a USING(society_id) JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id) JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id) JOIN vidyanidhi.staff_accounts s ON (s.society_id,s.id)=(a.society_id,a.officer_id) WHERE actor.role IN ('admin','manager') OR a.officer_id=actor.id ORDER BY c.recorded_at DESC,c.id DESC LIMIT 5) r),",
    "'roster',(SELECT coalesce(json_agg(r ORDER BY r.role_order,r.name),'[]'::json) FROM (SELECT s.id::text,coalesce(nullif(btrim(s.display_name),''),s.username) AS name,s.username AS email,s.role,s.pin_locked_until>now() AS pin_locked,s.photo_bytes IS NOT NULL AS has_photo,CASE s.role WHEN 'manager' THEN 1 ELSE 2 END AS role_order FROM actor JOIN vidyanidhi.staff_accounts s USING(society_id) WHERE s.enabled AND NOT s.password_change_required AND s.role IN ('manager','credit_officer')) r),",
    "'pending', (SELECT count(*) FROM actor pending_actor JOIN vidyanidhi.member_assignments pa USING (society_id)",
    'JOIN vidyanidhi.member_collections pc ON (pc.society_id,pc.assignment_id)=(pa.society_id,pa.id)',
    "WHERE (pending_actor.role IN ('admin','manager') OR pa.officer_id=pending_actor.id) AND NOT EXISTS",
    '(SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(pc.society_id,pc.id) AND j.posted_at IS NOT NULL)),',
    "'loans', (SELECT count(*) FROM actor JOIN vidyanidhi.loan_applications l USING (society_id)",
    "WHERE actor.role IN ('admin','manager') AND l.decision IS NULL),",
    "'settlement_pending', (SELECT count(*) FROM actor JOIN vidyanidhi.term_deposit_settlement_proposals p USING (society_id)",
    "WHERE actor.role IN ('admin','manager') AND p.status='pending'),",
    "'expense_pending', (SELECT count(*) FROM actor JOIN vidyanidhi.expense_vouchers e USING (society_id)",
    "WHERE actor.role IN ('admin','manager') AND e.status='pending'),",
    "'unassigned',(SELECT count(*) FROM actor JOIN vidyanidhi.members m USING(society_id) WHERE actor.role IN ('admin','manager') AND m.status='active' AND NOT EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id)=(m.society_id,m.id) AND a.released_at IS NULL)),",
    "'opening_posted',EXISTS(SELECT 1 FROM vidyanidhi.office_opening_postings p WHERE p.society_id=(SELECT society_id FROM actor)),",
    "'incomplete', (SELECT count(*) FROM actor JOIN vidyanidhi.members m USING (society_id)",
    "WHERE actor.role = 'admin' AND m.status='active' AND " + memberIncompleteSql + "));",
  ].join(' ')));
}

async function alertCounts(request,response) {
  const session=activeSession(request);
  if(!session||session.temporary)return send(response,401,JSON.stringify({error:'expired'}),'application/json; charset=utf-8');
  const access=await officerAccess(session);
  if(!access)return send(response,401,JSON.stringify({error:'expired'}),'application/json; charset=utf-8');
  const summary=await officeSummary(session,localReportDate.format(new Date()));
  const counts={
    'alert-new-members':Number(summary.new_members||0),
    'alert-pending':Number(summary.pending||0),
    'alert-loans':Number(summary.loans||0),
    'alert-settlement':Number(summary.settlement_pending||0),
    'alert-expense':Number(summary.expense_pending||0),
    'alert-arrears':Number(summary.arrears_count||0),
    'alert-assignment':Number(summary.unassigned||0),
    'alert-opening':summary.opening_posted?0:1,
    'alert-incomplete':Number(summary.incomplete||0),
  };
  return send(response,200,JSON.stringify(counts),'application/json; charset=utf-8');
}

function officeReturnPath(value) {
  if (!value || value.length>1500 || !/^\/(?:office|members|collection|reports|loans|admin|print)(?:\/|\?|$)/.test(value) ||
      /[\\\u0000-\u0020\u007f]/.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|7f)/i.test(value.split('?')[0])) return '';
  const parsed = new URL(value,'https://office.invalid');
  if (!/^\/(?:office|members|collection|reports|loans|admin|print)(?:\/|$)/.test(parsed.pathname)) return '';
  return parsed.pathname+parsed.search;
}

function loginPath(role = '', next = '', email = '') {
  const params=new URLSearchParams();
  if (role) params.set('role',role);
  if (next) params.set('next',next);
  if (email) params.set('email',email);
  return '/login'+(params.size?'?'+params:'');
}

function switchLoginPath(role, next, email = '') {
  const path=loginPath(role,next,email);
  return path+(path.includes('?')?'&':'?')+'switch=1';
}

const officerSwitchDenied = 'এক পিসিতে শুধু ম্যানেজার ও ক্রেডিট অফিসার বদলাতে পারবেন।';

async function canStartOfficerSwitch(session, email = '') {
  if (!session || session.temporary) return false;
  const access=await officerAccess(session);
  if (!access?.sharedPc || access.temporary || !canSwitchOfficerRole(access.role)) return false;
  if (!email) return true;
  const role=await query('SELECT role FROM vidyanidhi.staff_accounts WHERE enabled AND NOT password_change_required AND society_id='+
    singleSociety+' AND username='+sqlText(email)+';');
  return canSwitchOfficerRole(role);
}

function togglePasswordVisibility() {
  if(location.hash==='#signed-out' && location.pathname==='/login'){
    history.replaceState(null,'',location.pathname+location.search);
    const end=document.createElement('dialog');
    end.className='logout-finale';
    end.setAttribute('aria-label','লগ আউট হয়েছে');
    end.innerHTML='<strong>বি</strong><b>বিদ্যানিধি</b><span>সমিতির প্রতিটি টাকার নির্ভুল হিসাব</span><button type="button">লগইন করুন</button>';
    document.body.append(end);
    end.showModal();
    const finish=()=>{end.close();end.remove();};
    const timer=setTimeout(finish,7500);
    end.addEventListener('close',()=>{clearTimeout(timer);end.remove();},{once:true});
    end.querySelector('button').addEventListener('click',finish);
    window.addEventListener('pagehide',finish,{once:true});
  }
  const form=document.querySelector('form[method="post"]');
  let sending=false;
  form?.addEventListener('submit',event=>{
    if(sending){event.preventDefault();return;}
    sending=true;
    const btn=form.querySelector('button[type="submit"]');
    form.setAttribute('aria-busy','true');
    if(btn){btn.classList.add('is-busy');btn.setAttribute('aria-busy','true');btn.disabled=true;}
  });
  window.addEventListener('pageshow',event=>{
    if(!event.persisted)return;
    sending=false;
    form?.removeAttribute('aria-busy');
    const btn=form?.querySelector('button[type="submit"]');
    if(btn){btn.classList.remove('is-busy');btn.removeAttribute('aria-busy');btn.disabled=false;}
  });
  const input=document.getElementById('password');
  const btn=document.querySelector('.password-toggle');
  if(!input||!btn)return;
  btn.addEventListener('click',()=>{
    const show=input.type==='password';
    input.type=show?'text':'password';
    btn.textContent=show?'লুকান':'দেখান';
    btn.setAttribute('aria-pressed',String(show));
    input.focus();
  });
}
const authScript=inlineFunctionScript(togglePasswordVisibility);
const authScriptHash=createHash('sha256').update(authScript).digest('base64');

function loginPage(error = '', targetRole = '', next = '', email = '', switching = false) {
  return renderAuth('<h2 id="auth-heading">'+(switching?'অফিসার বদলুন':'স্বাগতম')+'</h2><p>'+
    (switching?'নির্বাচিত অফিসারের পাসওয়ার্ড দিন।':'আপনার অ্যাকাউন্টে প্রবেশ করুন')+'</p>' +
    (targetRole ? '<p>'+officeRoles[targetRole]+' হিসেবে সাইন ইন করুন।</p>' : '') +
    '<form method="post" action="'+escapeHtml(switching?switchLoginPath(targetRole,next):loginPath(targetRole,next))+'">' +
    '<label for="email">অফিসের ইমেইল</label><input id="email" name="email" type="email" autocomplete="username" maxlength="254" required value="'+escapeHtml(email)+'">' +
    '<label for="password">পাসওয়ার্ড</label><div class="password-field"><input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required'+
    (error?' aria-invalid="true" aria-describedby="password-error"':'')+'>' +
    '<button type="button" class="password-toggle" aria-controls="password" aria-pressed="false">দেখান</button></div>' +
    (error ? '<p class="field-error" id="password-error" role="alert">' + error + '</p>' : '') +
    '<p class="password-hint">৫-৬ অঙ্কের পাসওয়ার্ড হলেও চলবে।</p><label class="remember-row"><input type="checkbox" name="remember" checked> এই পিসিতে মনে রাখুন</label><button type="submit" data-motion="magnetic"><span>লগইন করুন</span></button><p class="lock-note">🔒 এনক্রিপ্ট করা সংযোগ · বারবার ভুল হলে সাময়িক লক</p></form>' +
    (switching?'<p><a href="/office#officer-switch">বাতিল করে অফিসে ফিরুন</a></p>':
      '<p class="auth-install-link"><a href="/install">বিদ্যানিধি অ্যাপ ইনস্টল করুন</a></p>')+
    '<div class="forgot-password"><strong>পাসওয়ার্ড ভুলে গেছেন?</strong><p>নিরাপত্তার জন্য পাসওয়ার্ড ইমেইলে পাঠানো হয় না। অ্যাডমিনকে বলুন — তিনি অফিসার প্যানেল থেকে নতুন অস্থায়ী পাসওয়ার্ড দেবেন, প্রথম লগইনে বদলে নিতে হবে।</p></div><script>'+authScript+'</script><script>'+signatureMotionScript+'</script>');
}

const installAppScript = `(() => {
  const button = document.querySelector('#install-app');
  const help = document.querySelector('#install-help');
  const installed = document.querySelector('#install-done');
  let promptEvent;
  function showInstalled() {
    button.hidden = true;
    help.hidden = true;
    installed.hidden = false;
  }
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) {
    showInstalled();
    return;
  }
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    promptEvent = event;
    button.hidden = false;
  });
  window.addEventListener('appinstalled', showInstalled);
  button.addEventListener('click', async () => {
    if (!promptEvent) return;
    const request = promptEvent;
    promptEvent = undefined;
    button.hidden = true;
    try {
      await request.prompt();
    } catch {
      help.open = true;
    }
  });
})();`;
const installAppHash = createHash('sha256').update(installAppScript).digest('base64');

function installAppPage() {
  return renderAuth('<h2 id="auth-heading">বিদ্যানিধি অ্যাপ ইনস্টল করুন</h2>'+
    '<p>হোম স্ক্রিনের বিদ্যানিধি আইকন থেকে সরাসরি অফিস খুলুন।</p>'+
    '<button id="install-app" class="install-app-button" type="button" hidden>অ্যাপ ইনস্টল করুন</button>'+
    '<p id="install-done" role="status" hidden>বিদ্যানিধি অ্যাপ ইনস্টল হয়েছে।</p>'+
    '<details id="install-help" open><summary>ব্রাউজার থেকে ইনস্টল করুন</summary><dl>'+
    '<dt>Android</dt><dd>Chrome-এর ⋮ মেনু থেকে “Add to Home screen” অথবা “Install app” বাছুন।</dd>'+
    '<dt>iPhone ও iPad</dt><dd>Safari-তে Share চাপুন। “Add to Home Screen” বেছে “Open as Web App” চালু করে Add চাপুন।</dd>'+
    '<dt>কম্পিউটার</dt><dd>Chrome বা Edge-এর ঠিকানার পাশের ইনস্টল আইকন বা ব্রাউজার মেনুর Install অপশন ব্যবহার করুন।</dd>'+
    '</dl></details><p><a href="/office">অফিস খুলুন</a></p><script>'+installAppScript+'</script>');
}

function workspaceSecurityPolicy() {
  return "default-src 'none'; manifest-src 'self'; connect-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; script-src 'sha256-" + printActionHash + "' 'sha256-" + phonePhotoHash + "' 'sha256-" + openingImportHash + "' 'sha256-" + allocationPreviewHash + "' 'sha256-" + loanApplicationPreviewHash + "' 'sha256-" + qrPollHash + "' 'sha256-" + cashbookScaleHash + "' 'sha256-" + quickAssignmentHash + "' 'sha256-" + mobileNavigationHash + "' 'sha256-" + officeSessionHash + "' 'sha256-" + authScriptHash + "' 'sha256-" + signatureMotionHash + "' 'sha256-" + installAppHash + "'";
}

// Sent on every response (pages, redirects, assets, CSV/TSV, healthz): the
// router sets them up front and send/redirect/print repeat them so no path
// can forget.
const securityHeaders = {
  'Strict-Transport-Security':'max-age=31536000; includeSubDomains',
  'X-Frame-Options':'DENY',
  'Referrer-Policy':'same-origin',
  'Permissions-Policy':'camera=(self), microphone=(), geolocation=(), payment=()',
};

function send(response, status, body, contentType = 'text/html; charset=utf-8') {
  const session = response.officeSession;
  if (session && contentType.startsWith('text/html')) {
    body = body.replace(officeSessionMeta, '<meta name="office-session" content="' +
      session.accountId + ':' + Math.max(0, session.expiresAt - Date.now()) + ':' + hashOfficeToken(session.tokenHash).slice(0,24) + '">');
    const identity = response.officeIdentity;
    if (identity && typeof body === 'string') {
      const initial = new Intl.Segmenter('bn').segment(identity.name)[Symbol.iterator]().next().value?.segment || '●';
      body = body
        .replace(/(<[^>]*data-officer-name[^>]*>)[^<]*(<)/g, '$1' + escapeHtml(identity.name) + '$2')
        .replace(/(<[^>]*data-officer-role[^>]*>)[^<]*(<)/g, '$1' + escapeHtml(officeRoles[identity.role] || '') + '$2')
        .replace(/(<[^>]*data-officer-avatar[^>]*>)[^<]*(<)/g, '$1' + escapeHtml(initial) + '$2')
        .replace('data-shared-pc=""', 'data-shared-pc="' + (identity.sharedPc ? '1' : '0') + '"')
        .replace('data-lock-email=""', 'data-lock-email="' + escapeHtml(identity.email) + '"');
      if (identity.draftKey && /data-collection-total|id="amount"|class="member-registration"/.test(body)) {
        body=body.replace('</head>','<meta name="office-draft-key" content="'+identity.draftKey+'"></head>');
      }
    }
  }
  response.writeHead(status, {
    ...securityHeaders,
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': workspaceSecurityPolicy(),
    'X-Content-Type-Options': 'nosniff',
  }).end(body);
}

function redirect(response, location) {
  if (location === '/login' && response.officeReturn) location=loginPath('',response.officeReturn);
  response.writeHead(303, { ...securityHeaders, Location: location, 'Cache-Control': 'no-store' }).end();
}

function sameOrigin(request) {
  try {
    const origin = new URL(request.headers.origin);
    return (origin.protocol === 'https:' || origin.protocol === 'http:') && origin.host === request.headers.host;
  } catch {
    return false;
  }
}

function passwordPage(error = '') {
  return renderAuth('<h2 id="auth-heading">নতুন পাসওয়ার্ড সেট করুন</h2>' +
    '<p>প্রথমবার অফিস ডেস্কে প্রবেশের আগে অস্থায়ী পাসওয়ার্ড বদলান।</p>' +
    (error ? '<p role="alert">' + error + '</p>' : '') +
    '<form method="post" action="/password/change">' +
    '<label for="current">অস্থায়ী পাসওয়ার্ড</label><input id="current" name="current" type="password" autocomplete="current-password" maxlength="256" required>' +
    '<label for="new">নতুন পাসওয়ার্ড</label><input id="new" name="new" type="password" autocomplete="new-password" minlength="'+minimumPasswordLength+'" maxlength="256" required aria-describedby="password-rule">' +
    '<p id="password-rule">৫-৬ অঙ্কের সংখ্যা বা তার বেশি অক্ষরের পাসওয়ার্ড দিন।</p>' +
    '<label for="confirm">নতুন পাসওয়ার্ড আবার লিখুন</label><input id="confirm" name="confirm" type="password" autocomplete="new-password" maxlength="256" required>' +
    '<button type="submit">পাসওয়ার্ড বদলান</button></form>');
}

function isFormPost(request) {
  return sameOrigin(request) && request.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded';
}

// Auth forms are tiny; a body that takes longer than this is a slow-drip
// client, not a person typing. Callers that hold a checksInProgress slot
// pass this deadline and read the body BEFORE taking the slot, so two
// slow POSTs can no longer lock every login out.
const formReadDeadlineMs = 5000;
const formSlowMessage = 'সংযোগ ধীর হওয়ায় তথ্য পৌঁছায়নি। আবার চেষ্টা করুন।';

async function readForm(request, limit = 4096, deadlineMs = 0) {
  let body = '';
  let tooLarge = false;
  const iterator = request.setEncoding('utf8')[Symbol.asyncIterator]();
  const deadline = deadlineMs ? Date.now() + deadlineMs : 0;
  for (;;) {
    const next = iterator.next();
    next.catch(() => {});
    let result;
    try {
      if (deadline) {
        let timer;
        result = await Promise.race([
          next,
          new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); }),
        ]);
        clearTimeout(timer);
        if (result === null) {
          // Stop reading; the caller answers 408 and Node closes the socket
          // after the response because the body was never fully consumed.
          request.formTimedOut = true;
          return null;
        }
      } else {
        result = await next;
      }
    } catch {
      // Client went away mid-body; there is nobody to answer, and this must
      // not surface as a server error. Callers treat null as unreadable.
      return null;
    }
    if (result.done) break;
    const chunk = result.value;
    if (!tooLarge && body.length + chunk.length <= limit) body += chunk;
    else tooLarge = true;
  }
  return tooLarge ? null : new URLSearchParams(body);
}

async function changeTemporaryPassword(request, response) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  if (!session.temporary) return redirect(response, '/office');
  const accountFilter = ' WHERE enabled AND password_change_required AND id = ' +
    session.accountId + ' AND society_id = ' + singleSociety;
  const currentHash = await query('SELECT password_hash FROM vidyanidhi.staff_accounts' + accountFilter + ';');
  if (!currentHash) {
    await revokeOfficeSession(request);
    return redirect(response, '/login');
  }
  if (request.method === 'GET') return send(response, 200, passwordPage());
  if (!isFormPost(request)) return send(response, 403, passwordPage(databaseUnavailable));
  if ((session.changeAttempts ?? 0) >= 5) {
    return send(response, 429, passwordPage('অনেকবার চেষ্টা করা হয়েছে। প্রয়োজন হলে আবার লগইন করুন।'));
  }
  // Body first, slot second (see login): slow bodies hold no global slot.
  const fields = await readForm(request, 4096, formReadDeadlineMs);
  if (!fields) {
    return request.formTimedOut
      ? send(response, 408, passwordPage(formSlowMessage))
      : send(response, 413, passwordPage('পাসওয়ার্ডটি অনেক বড়।'));
  }
  if ((session.changeAttempts ?? 0) >= 5) {
    return send(response, 429, passwordPage('অনেকবার চেষ্টা করা হয়েছে। প্রয়োজন হলে আবার লগইন করুন।'));
  }
  session.changeAttempts = (session.changeAttempts ?? 0) + 1;
  if (!(await acquireCheckSlot())) {
    return send(response, 429, passwordPage('অনেকবার চেষ্টা করা হয়েছে। প্রয়োজন হলে আবার লগইন করুন।'));
  }
  try {
    const current = fields.get('current');
    const next = fields.get('new');
    if (!current || Buffer.byteLength(current) > maximumPasswordBytes || !validNewPassword(next) ||
        next !== fields.get('confirm') || next === current) {
      return send(response, 400, passwordPage('নতুন, আলাদা পাসওয়ার্ড দিন এবং একইভাবে আবার লিখুন।'));
    }
    if (!(await verifyPassword(current, currentHash))) {
      return send(response, 401, passwordPage('অস্থায়ী পাসওয়ার্ডটি সঠিক নয়।'));
    }

    const nextHash = await hashPassword(next);
    // Both hashes are constrained to the scrypt format before interpolation.
    const changed = await query("WITH changed AS (UPDATE vidyanidhi.staff_accounts SET password_hash = '" + nextHash +
      "', password_change_required = false" + accountFilter + " AND password_hash = '" + currentHash + "' RETURNING society_id,id)," +
      " revoked AS (DELETE FROM vidyanidhi.staff_sessions ss USING changed WHERE (ss.society_id,ss.staff_id)=(changed.society_id,changed.id)) SELECT id FROM changed;");
    if (!changed) return send(response, 409, passwordPage('অ্যাকাউন্টটি বদলেছে। আবার লগইন করুন।'));
    for (const [hash, state] of sessionState) {
      if (state.accountId === session.accountId) sessionState.delete(hash);
    }
    response.setHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
    return redirect(response, loginPath('',session.returnPath));
  } finally {
    releaseCheckSlot();
  }
}


const pinField = (label,name='pin') => '<label>'+label+'<input type="password" name="'+name+'" inputmode="numeric" pattern="[0-9০-৯]{4}" minlength="4" maxlength="4" autocomplete="off" required></label>';
function readPin(fields,name='pin'){
  const value=(fields.get(name)||'').replace(/[০-৯]/g,d=>String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
  return /^[0-9]{4}$/.test(value)?value:'';
}
const enabledPinAccount = "society_id="+singleSociety+" AND enabled AND NOT password_change_required";
const pinScope = enabledPinAccount+" AND role IN ('manager','credit_officer')";
const approvalScope = enabledPinAccount+" AND role IN ('admin','manager')";
const pinLocked = '১৫ মিনিটের জন্য PIN লক হয়েছে। অ্যাডমিনকে জানান।';
async function checkStaffPin(request,id,pin,stored,passwordHash,newPin='',scope=pinScope){
  if(!stored || !pin) return {error:'চার অঙ্কের PIN চালু আছে কি না দেখুন।'};
  const temp=stored.startsWith('temp:');
  const guard=' WHERE '+scope+' AND id='+id+' AND password_hash='+sqlText(passwordHash)+' AND pin_hash='+sqlText(stored)+
    ' AND (pin_locked_until IS NULL OR pin_locked_until<=now())';
  if(!await verifyPassword(pin,temp?stored.split(':')[2]:stored)){
    const n=await query(`WITH failed AS (
      UPDATE vidyanidhi.staff_accounts SET
        pin_failed_attempts=CASE WHEN pin_locked_until IS NOT NULL THEN 1 ELSE pin_failed_attempts+1 END,
        pin_locked_until=CASE WHEN pin_locked_until IS NULL AND pin_failed_attempts>=4 THEN now()+interval '15 minutes' END
        ${guard} RETURNING id,society_id,pin_failed_attempts,coalesce(nullif(trim(display_name),''),username) AS name
    ), logged AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      SELECT society_id,id,'pin_login_failed',json_build_object('action',CASE WHEN pin_failed_attempts>=5 THEN 'lock' ELSE 'failed' END,
        'name',name,'device','${collectionDevice(request)}')::text FROM failed)
    SELECT pin_failed_attempts FROM failed`);
    return {error:!n||Number(n)>=5?pinLocked:'PIN ভুল। আরও '+bnNum(5-Number(n))+' বার চেষ্টা করতে পারবেন।'};
  }
  if(temp && Date.now()>=Number(stored.split(':')[1]))return {error:'অস্থায়ী PIN-এর মেয়াদ শেষ। আবার রিসেট করুন।'};
  if(temp && (!newPin||newPin===pin))return {error:'অস্থায়ী PIN-এর সঙ্গে আলাদা নতুন PIN দিন।',temporary:true};
  const fresh=temp?await hashPassword(newPin):stored;
  const changed=await query('UPDATE vidyanidhi.staff_accounts SET pin_failed_attempts=0,pin_locked_until=NULL,pin_hash='+sqlText(fresh)+guard+' RETURNING id');
  return changed?{hash:fresh}:{error:'PIN লক বা পরিবর্তন হয়েছে। আবার খুলুন।'};
}
function pinSwitchPage(email,error='',temporary=false){
  return renderAuth('<h2 id="auth-heading">অফিসার বদল</h2><p>'+escapeHtml(email)+'</p>'+
    (error?'<p class="pin-error" role="alert">'+escapeHtml(error)+'</p>':'')+
    '<form method="post" action="/login?switch=1" class="pin-form"><input type="hidden" name="email" value="'+escapeHtml(email)+'">'+
    pinField(temporary?'অস্থায়ী PIN':'আপনার PIN')+(temporary?pinField('নতুন PIN','new_pin'):'')+
    '<div class="switch-pin-pad" hidden>'+['1','2','3','4','5','6','7','8','9','erase','0'].map(k=>'<button type="button" data-digit="'+k+'">'+(k==='erase'?'⌫':bnNum(k))+'</button>').join('')+'</div>'+
    '<button type="submit">নিশ্চিত করুন</button></form><script>'+signatureMotionScript+'</script><p><a href="/office#officer-switch">বাতিল করে অফিসে ফিরুন</a></p>'+
    '<a href="'+escapeHtml(switchLoginPath('','',email))+'&amp;password=1">পাসওয়ার্ড ব্যবহার করুন</a>');
}
const staffPinLimiter=createLoginLimiter();
async function staffPins(request,response,session){
  if(!session||session.temporary)return redirect(response,'/office');
  const access=await officerAccess(session);
  if(!access||access.temporary||(!access.sharedPc&&access.role==='credit_officer'))return redirect(response,'/office');
  const ownScope=access.role==='credit_officer'?pinScope:approvalScope;
  const me=session.accountId;
  const own=JSON.parse(await query('SELECT json_build_object(\'role\',role,\'password\',password_hash,\'pin\',pin_hash,\'locked\',pin_locked_until>now()) FROM vidyanidhi.staff_accounts WHERE '+ownScope+' AND id='+me));
  const scope=pinScope;
  const page=(status,body)=>send(response,status,renderWorkspace('স্টাফ ও PIN','staff',own.role,
    '<section class="staff-pins"><h2>স্টাফ ও PIN</h2>'+body+(access.role==='credit_officer'?'<p><a href="/office#officer-switch">অফিসার বদল</a></p>':workspaceLinkAllowed(access.role,'/reports/expenses')?'<p><a href="/reports/expenses">খরচ ও অনুমোদন</a></p>':'')+'</section>'));
  const fail=(message,status=403)=>page(status,'<p role="alert">'+escapeHtml(message)+'</p><a href="/office/staff-pins">ফিরে যান</a>');
  if(request.method==='GET'){
    const rows=own.role==='admin'?JSON.parse(await query(`SELECT coalesce(json_agg(json_build_object('id',id::text,'name',coalesce(nullif(display_name,''),username),'minutes',greatest(0,ceil(extract(epoch from (pin_locked_until-now()))/60)),'active',pin_hash IS NOT NULL) ORDER BY id),'[]') FROM vidyanidhi.staff_accounts WHERE ${scope}`)):[];
    const password='<label>আপনার পাসওয়ার্ড<input type="password" name="password" autocomplete="current-password" required></label>';
    return page(200,'<details '+(!own.pin?'open':'')+'><summary>নিজের PIN '+(own.pin?'পরিবর্তন':'চালু')+' করুন</summary><form method="post">'+password+(own.pin?pinField('বর্তমান PIN'):'')+pinField('নতুন PIN','new_pin')+'<button>সংরক্ষণ করুন</button></form></details>'+
      rows.map(r=>'<article><strong>'+escapeHtml(r.name)+'</strong> · '+(r.minutes?'🔒 লক · '+bnNum(r.minutes)+' মিনিট বাকি':r.active?'চালু':'PIN নেই')+
      (own.pin?'<details><summary>লক খুলুন / PIN রিসেট</summary><form method="post"><input type="hidden" name="target" value="'+r.id+'">'+pinField('আপনার PIN')+password+
      (r.minutes?'<button name="action" value="unlock">লক খুলুন</button>':'')+'<button name="action" value="reset">PIN রিসেট</button></form></details>':'')+'</article>').join(''));
  }
  if(!isFormPost(request))return fail('অনুরোধ গ্রহণ করা যায়নি।');
  const fields=await readForm(request,4096,formReadDeadlineMs);
  if(!fields)return fail('আবার চেষ্টা করুন।');
  const target=fields.get('target'), source=loginClient(request);
  if(target&&(!validRecordId(target)||own.role!=='admin'||!own.pin||own.locked))return fail('অনুমতি নেই বা PIN লক আছে।');
  if(staffPinLimiter.source(source)||staffPinLimiter.account(source,String(me))||!await acquireCheckSlot())return fail('পরে চেষ্টা করুন।',429);
  try{
    if(!await verifyPassword(fields.get('password')||'',own.password))return fail('পাসওয়ার্ড সঠিক নয়।');
    let secret='', update, guard=' WHERE '+ownScope+' AND id='+me+' AND password_hash='+sqlText(own.password);
    if(target){
      const checked=await checkStaffPin(request,me,readPin(fields),own.pin,own.password,'',ownScope);
      if(checked.error)return fail(checked.error);
      guard=' WHERE '+scope+' AND id='+target+' AND EXISTS(SELECT 1 FROM vidyanidhi.staff_accounts'+guard+" AND role='admin' AND pin_hash="+sqlText(checked.hash)+' AND pin_locked_until IS NULL)';
      if(fields.get('action')==='reset'){
        secret=String(randomInt(1000,10000));
        update='pin_hash='+sqlText('temp:'+(Date.now()+900000)+':'+await hashPassword(secret))+',';
      }else if(fields.get('action')==='unlock'){
        guard+=' AND pin_locked_until>now()';
        update='';
      }else return fail('কাজ বাছুন।');
    }else{
      const next=readPin(fields,'new_pin');
      if(!next)return fail('চার অঙ্কের PIN দিন।');
      if(own.pin){
        if(own.locked)return fail(pinLocked);
        const checked=await checkStaffPin(request,me,readPin(fields),own.pin,own.password,next,ownScope);
        if(checked.error)return fail(checked.error);
        guard+=' AND pin_hash='+sqlText(checked.hash)+' AND pin_locked_until IS NULL';
      }else guard+=' AND pin_hash IS NULL';
      update='pin_hash='+sqlText(await hashPassword(next))+',';
    }
    const saved=await query(`WITH changed AS (UPDATE vidyanidhi.staff_accounts SET ${update}pin_failed_attempts=0,pin_locked_until=NULL ${guard}
      RETURNING id,society_id,coalesce(nullif(trim(display_name),''),username) AS name)
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      SELECT c.society_id,a.id,'${target?'pin_reset':'pin_set'}',
        json_build_object('action','${secret?'reset':target?'unlock':'set'}','id',c.id::text,'name',c.name,
          'actor',coalesce(nullif(trim(a.display_name),''),a.username),'role',a.role,'device','${collectionDevice(request)}')::text
      FROM changed c JOIN vidyanidhi.staff_accounts a ON a.society_id=c.society_id AND a.id=${me} RETURNING actor_id`);
    if(!saved)return fail('অনুমতি বা স্টাফের অবস্থা বদলেছে।');
    staffPinLimiter.clearAccount(source,String(me));
    if(secret)return page(200,'<p>অস্থায়ী PIN ৩০ সেকেন্ড দেখা যাবে। ১৫ মিনিটের মধ্যে বদলাতে হবে।</p><output class="pin-secret">'+secret+'</output><p><a href="/office/staff-pins">বন্ধ করুন</a></p>');
    return redirect(response,'/office/staff-pins');
  }finally{releaseCheckSlot();}
}

async function login(request, response, targetRole = '', next = '', switching = false) {
  const page = (error, email = '') => loginPage(error,targetRole,next,email,switching);
  if (!isFormPost(request)) {
    return send(response, 403, page('লগইন পাতাটি আবার খুলে চেষ্টা করুন।'));
  }
  const source = loginClient(request);
  let submittedEmail = '';
  const limited = seconds => {
    response.setHeader('Retry-After', String(seconds));
    return send(response, 429, page('অনেকবার চেষ্টা করা হয়েছে। একটু পরে আবার চেষ্টা করুন।',submittedEmail));
  };
  const sourceWait=loginLimiter.source(source);
  if (sourceWait) return limited(sourceWait);
  // Read the body before taking a global check slot: a slow-drip POST must
  // not hold one of the two slots while its body trickles in.
  const fields = await readForm(request, 4096, formReadDeadlineMs);
  if (!fields) {
    return request.formTimedOut
      ? send(response, 408, page(formSlowMessage))
      : send(response, 413, page('লগইনের তথ্য অনেক বড়। আবার চেষ্টা করুন।'));
  }
  const email = fields.get('email')?.trim().toLowerCase();
  if (validEmail(email)) submittedEmail = email;
  const password = fields.get('password');
  const usingPin=switching && fields.has('pin');
  if (!validEmail(email) || (!usingPin && (!password || Buffer.byteLength(password) > maximumPasswordBytes))) return send(response, 400, page(loginError,submittedEmail));
  if (!(await acquireCheckSlot())) return limited(2);
  try {
    // PIN attempts share the source limit but use the persistent account lock.
    const accountWait=usingPin?0:loginLimiter.account(source,email);
    if (accountWait) return limited(accountWait);

    // The email has been restricted to SQL-literal-safe alphabets above.
    let accountRow;
    try {
      accountRow=await query("SELECT id, password_hash, password_change_required, role, pin_hash, pin_locked_until>now() FROM vidyanidhi.staff_accounts WHERE enabled AND society_id = " + singleSociety + " AND username = '" + email + "'" + (targetRole ? ' AND role='+sqlText(targetRole) : '') + ";");
    } catch {
      return send(response,503,page(databaseUnavailable,submittedEmail));
    }
    const [accountId, hash, changeRequired, accountRole, stored,locked] = accountRow.split('|');
    let pinGuard='';
    if(usingPin){
      await loadOfficeSession(request,response);
      if(changeRequired!=='f'||!canSwitchOfficerRole(accountRole)||!await canStartOfficerSwitch(activeSession(request),email))
        return send(response,403,page(officerSwitchDenied,submittedEmail));
      if(locked==='t')return send(response,423,pinSwitchPage(email,pinLocked));
      const checked=await checkStaffPin(request,accountId,readPin(fields),stored,hash,readPin(fields,'new_pin'));
      if(checked.error)return send(response,checked.error===pinLocked?423:401,pinSwitchPage(email,checked.error,stored.startsWith('temp:')));
      pinGuard=' AND role='+sqlText(accountRole)+' AND pin_locked_until IS NULL AND pin_hash='+sqlText(checked.hash);
    }else
    if (!(await verifyPassword(password, hash))) {
      return send(response, 401, page(loginError,submittedEmail));
    }

    const token = randomBytes(32).toString('hex');
    const temporary = changeRequired === 't';
    const loginSeconds = temporary ? 1800 : sessionAgeSeconds;
    // One browser, one live session: a successful sign-in revokes whatever
    // token this browser was carrying before (officer switch on a shared PC).
    const previousToken = sessionToken(request);
    const previousHash = previousToken && previousToken !== token ? hashOfficeToken(previousToken) : '';
    let previousOfficer;
    if (switching) {
      await loadOfficeSession(request,response);
      previousOfficer=activeSession(request);
      if (temporary || !canSwitchOfficerRole(accountRole) || !(await canStartOfficerSwitch(previousOfficer))) {
        return send(response,403,page(officerSwitchDenied,submittedEmail));
      }
    }
    let signedIn='';
    try {
      signedIn=await query('WITH eligible AS (SELECT society_id,id FROM vidyanidhi.staff_accounts WHERE society_id='+singleSociety+
        ' AND enabled AND id='+accountId+' AND password_hash='+sqlText(hash)+' AND password_change_required='+temporary+pinGuard+' FOR SHARE),'+
        ' cleanup AS (DELETE FROM vidyanidhi.staff_sessions WHERE expires_at<=now()' +
        (previousHash ? ' OR (token_hash=' + sqlText(previousHash)+' AND EXISTS (SELECT 1 FROM eligible))' : '') + '),' +
        ' saved AS (INSERT INTO vidyanidhi.staff_sessions(token_hash,society_id,staff_id,expires_at,temporary,return_path) SELECT '+
        sqlText(hashOfficeToken(token))+',society_id,id,now()+make_interval(secs=>'+loginSeconds+'),'+temporary+','+sqlText(temporary?next:'')+' FROM eligible RETURNING staff_id) SELECT staff_id FROM saved;');
    } catch {
      return send(response,503,page(databaseUnavailable,submittedEmail));
    }
    // History/audit are best-effort and must never delay or break a valid sign-in redirect.
    if (signedIn) {
      query('INSERT INTO vidyanidhi.staff_login_history(society_id,staff_id,source) SELECT society_id,id,'+
        sqlText(collectionDevice(request))+' FROM vidyanidhi.staff_accounts WHERE id='+accountId+' AND society_id='+singleSociety+';').catch(()=>{});
      query('INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,id,'+
        sqlText('staff_signed_in')+','+sqlText(collectionDevice(request))+' FROM vidyanidhi.staff_accounts WHERE id='+accountId+' AND society_id='+singleSociety+';').catch(()=>{});
      if (previousOfficer && previousOfficer.accountId!==accountId) {
        query("INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT a.society_id,a.id,'officer_switch',"+
          "coalesce(nullif(btrim(a.display_name),''),a.username)||' → '||coalesce(nullif(btrim(b.display_name),''),b.username) "+
          'FROM vidyanidhi.staff_accounts a JOIN vidyanidhi.staff_accounts b USING(society_id) WHERE a.society_id='+singleSociety+
          ' AND a.id='+previousOfficer.accountId+' AND b.id='+accountId+';').catch(()=>{});
      }
    }
    if (!signedIn) return send(response,401,page(loginError,submittedEmail));
    if (previousHash) sessionState.delete(previousHash);
    if(!usingPin)loginLimiter.clearAccount(source,email);
    response.setHeader('Set-Cookie', cookieName + '=' + token + cookieFlags + '; Max-Age=' + loginSeconds);
    return redirect(response, temporary ? '/password/change' : next || (accountRole==='admin' ? '/office/admin-dashboard' : '/office'));
  } finally {
    releaseCheckSlot();
  }
}

setInterval(() => {
  for (const [hash, session] of sessionState) {
    if (session.expiresAt <= Date.now()) sessionState.delete(hash);
  }
}, 60000).unref();

function sessionToken(request) {
  return /(?:^|;\s*)__Host-vidyanidhi=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
}

const assignableRoles = { manager: 'ম্যানেজার', credit_officer: 'ক্রেডিট অফিসার' };

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function fieldError(id, message) {
  return message ? {
    attributes:' aria-invalid="true" aria-describedby="'+id+'-error"',
    text:'<p class="field-error" id="'+id+'-error" role="alert">'+escapeHtml(message)+'</p>',
  } : {attributes:'',text:''};
}

function emptyState(icon, text, actionHref = '', actionLabel = '') {
  return '<div class="empty-state"><span aria-hidden="true">'+icon+'</span><p>'+escapeHtml(text)+'</p>'+
    (actionHref?'<a href="'+escapeHtml(actionHref)+'">'+escapeHtml(actionLabel)+'</a>':'')+'</div>';
}

function activeSession(request) {
  return request.officeSession?.expiresAt > Date.now() ? request.officeSession : null;
}

function hashOfficeToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

async function loadOfficeSession(request, response) {
  const token=sessionToken(request);
  if (!token) return;
  const hash=hashOfficeToken(token);
  const eligible='ss.token_hash='+sqlText(hash)+' AND ss.expires_at>now() AND (a.society_id,a.id)=(ss.society_id,ss.staff_id)'+
    ' AND a.enabled AND a.password_change_required=ss.temporary';
  const fields="ss.staff_id::text,ss.temporary,round(extract(epoch from ss.expires_at)*1000)::bigint,ss.return_path";
  // The database deadline is fixed at authentication, including across restarts.
  const result=await query('SELECT '+fields+' FROM vidyanidhi.staff_sessions ss JOIN vidyanidhi.staff_accounts a ON '+eligible+';');
  if (!result) {
    sessionState.delete(hash);
    delete request.officeSession;
    return;
  }
  const [accountId,temporary,expires,...path] = result.split('|');
  const session=sessionState.get(hash) || {};
  // tokenHash identifies this exact staff session (not just the officer):
  // photo transfers are bound to it, so a restart with the same cookie
  // keeps the transfer while a fresh login does not inherit it.
  Object.assign(session,{accountId,tokenHash:hash,temporary:temporary==='t',expiresAt:Number(expires),returnPath:path.join('|')});
  sessionState.set(hash,session);
  request.officeSession=session;

}

async function revokeOfficeSession(request) {
  const token=sessionToken(request);
  if (!token) return;
  const hash=hashOfficeToken(token);
  await query('DELETE FROM vidyanidhi.staff_sessions WHERE token_hash='+sqlText(hash)+';');
  sessionState.delete(hash);
  delete request.officeSession;
}

// A revoked session cannot be used for requests. A short-lived challenge
// permits only PIN reauthentication of the same officer in the locked tab.
const idleChallenges=new Map();
async function unlockOffice(request,response){
  const reply=(status,data)=>send(response,status,JSON.stringify(data),'application/json; charset=utf-8');
  if(!isFormPost(request))return reply(403,{});
  const fields=await readForm(request,1024,formReadDeadlineMs);
  const key=fields?.get('challenge');
  const entry=idleChallenges.get(key);
  if(!entry||entry.until<=Date.now()||entry.id!==request.headers['x-office-account'])return reply(401,{});
  if(activeSession(request))return reply(409,{});
  if(entry.busy||loginLimiter.source(loginClient(request)))return reply(429,{});
  entry.busy=true;
  try{
    if(!await acquireCheckSlot())return reply(429,{});
    try{
      const where=pinScope+' AND id='+entry.id+" AND pin_hash LIKE 'scrypt$%' AND EXISTS(SELECT 1 FROM vidyanidhi.societies WHERE id="+singleSociety+" AND shared_pc_mode)";
      const row=await query('SELECT password_hash,pin_hash,pin_locked_until>now() FROM vidyanidhi.staff_accounts WHERE '+where);
      if(!row)return reply(401,{});
      const [passwordHash,stored,locked]=row.split('|');
      if(locked==='t')return reply(423,{error:pinLocked});
      const verified=await checkStaffPin(request,entry.id,readPin(fields),stored,passwordHash);
      if(verified.error)return reply(403,{error:verified.error});
      if(!idleChallenges.delete(key)||entry.until<=Date.now())return reply(401,{});
      const token=randomBytes(32).toString('hex');
      const saved=await query(`WITH saved AS (
        INSERT INTO vidyanidhi.staff_sessions(token_hash,society_id,staff_id,expires_at,temporary,return_path)
        SELECT ${sqlText(hashOfficeToken(token))},society_id,id,to_timestamp(${entry.until}/1000.0),false,''
        FROM vidyanidhi.staff_accounts WHERE ${where} AND pin_locked_until IS NULL
        AND password_hash=${sqlText(passwordHash)} AND pin_hash=${sqlText(stored)}
        RETURNING society_id,staff_id)
        INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        SELECT society_id,staff_id,'staff_signed_in',${sqlText(collectionDevice(request))} FROM saved RETURNING actor_id`);
      if(!saved)return reply(401,{});
      response.setHeader('Set-Cookie',cookieName+'='+token+cookieFlags+'; Max-Age='+Math.max(0,Math.floor((entry.until-Date.now())/1000)));
      return reply(200,{ok:true});
    }finally{releaseCheckSlot();}
  }finally{entry.busy=false;}
}

async function officeSessionStatus(request, response, url) {
  const json = (status, data) => send(response,status,JSON.stringify(data),'application/json; charset=utf-8');
  if (request.method !== 'POST' || !sameOrigin(request)) return json(403,{error:'origin'});
  const session = activeSession(request);
  if (!session || session.temporary) return json(401,{error:'expired'});
  if (request.headers['x-office-account'] !== session.accountId) return json(409,{error:'account'});
  const access = await officerAccess(session);
  if (!access || access.temporary || activeSession(request) !== session) return json(401,{error:'expired'});
  return json(200,{scope:hashOfficeToken(session.tokenHash).slice(0,24),remaining:Math.max(0,session.expiresAt-Date.now())});
}

async function officerAccess(session) {
  const record = await query('SELECT a.role,a.password_change_required,a.can_register_members,a.can_manage_assignments,a.can_collect_members,a.can_edit_members,a.can_delete_members,'+
    'a.allow_desktop_collection,a.allow_mobile_collection,a.allow_photo_sync AND s.mobile_photo_sync,s.shared_pc_mode,s.loan_application_limit FROM vidyanidhi.staff_accounts a'+
    ' JOIN vidyanidhi.societies s ON s.id=a.society_id WHERE a.enabled AND a.id='+session.accountId+' AND a.society_id='+singleSociety+';');
  const [role,changeRequired,registration,assignment,collection,editing,deletion,desktop,mobile,photo,sharedPc,loanLimit] = record.split('|');
  return role ? {role,canEdit:role==='admin',canDelete:role==='admin',
    temporary:changeRequired==='t',canRegister:role==='admin'||(permissionContext.getStore()?permits('member.create'):role==='manager'&&registration==='t'),
    canAssign:role==='admin'||(role==='manager'&&assignment==='t'),canCollect:(permits('collection.entry')&&(role==='credit_officer'||(role==='manager'&&collection==='t')))||(role==='admin'&&sharedPc==='t'),
    desktop:desktop==='t',mobile:mobile==='t'&&permits('collection.mobile'),photoSync:photo==='t',sharedPc:sharedPc==='t',loanLimit:loanLimit || null} : null;
}

// Who is signed in on this browser, for the sidebar/topbar name and the
// shared-PC idle lock. Cached briefly on the session object; a failed lookup
// only loses the decoration, never the page.
async function loadOfficerIdentity(request, response, session) {
  if (!session.identity || Date.now() - (session.identityAt || 0) > 60000) {
    try {
      const raw = await query("SELECT json_build_object('name',coalesce(nullif(btrim(a.display_name),''),a.username),'email',a.username,'role',a.role,'has_photo',a.photo_bytes IS NOT NULL,'shared_pc',s.shared_pc_mode,'draft_seed',a.password_hash) FROM vidyanidhi.staff_accounts a JOIN vidyanidhi.societies s ON s.id=a.society_id WHERE a.enabled AND NOT a.password_change_required AND a.id=" + session.accountId + ' AND a.society_id=' + singleSociety + ';');
      if (raw) {
        const parsed = JSON.parse(raw);
        session.identity = { name:parsed.name, email:parsed.email, role:parsed.role,
          hasPhoto:Boolean(parsed.has_photo), sharedPc:Boolean(parsed.shared_pc),
          // Only an authenticated collection page receives this derived key.
          // A password reset also invalidates the browser's sealed drafts.
          draftKey:createHmac('sha256',parsed.draft_seed).update('vidyanidhi:collection-draft:'+session.accountId).digest('base64') };
        session.identityAt = Date.now();
      }
    } catch { /* identity is decoration; handlers surface real DB errors */ }
  }
  if (session.identity) response.officeIdentity = session.identity;
}

function canCollectFrom(request,access) {
  return access.canCollect && access[collectionDevice(request)];
}

const officerPermissionsPath='/office/admin/officers-permissions';
const factoryResetPath='/office/admin/factory-reset';
const staffPermissionFields={desktop:'allow_desktop_collection',mobile:'allow_mobile_collection',photo:'allow_photo_sync',
  collection:'can_collect_members',register:'can_register_members',assign:'can_manage_assignments'};
const primaryStaffPermissions=['desktop','photo'];
const managerStaffPermissions=['assign'];

function permissionToggle(action,scope,id,kind,label,on,visibleLabel=label) {
  return '<form method="post" action="'+action+'">'+
    '<input type="hidden" name="permission_scope" value="'+scope+'"><input type="hidden" name="target" value="'+id+'">'+
    '<input type="hidden" name="permission_kind" value="'+kind+'"><input type="hidden" name="allowed" value="'+(on?'0':'1')+'">'+
    '<span class="permission-switch'+(on?' is-on':'')+'"><button type="submit" role="switch" aria-checked="'+Boolean(on)+'" aria-label="'+escapeHtml(label)+
    '"><span class="desk-mode-indicator" aria-hidden="true"></span>'+escapeHtml(visibleLabel)+'</button></span></form>';
}

function officerPanel({error='',created='',createdId='',password='',temporaryNotice=null,accounts=[],settings={},operator={},accountId='',edit='',manage='',aux='',add=false,draft={},permissionsSaved=false} = {}) {
  const managerOptions=accounts.filter(account=>account.role==='manager' && account.enabled);
  const selected=accounts.find(account=>account.id===edit);
  const managed=accounts.find(account=>account.id===manage);
  const collectionEnabled=account=>account.role==='credit_officer' || account.can_collect_members;
  const actions=account=>'<div class="officer-row-actions"><a class="permission-action" href="'+officerPermissionsPath+'?edit='+account.id+'#permission-editor">✎ অনুমতি</a></div>';
  const rows=accounts.map(account=>'<tr><td data-label="অফিসারের নাম"><a href="/admin/officer?id='+account.id+'"><strong>'+
    escapeHtml(staffLabel(account))+'</strong></a><small>'+escapeHtml(account.email)+'</small></td><td data-label="পদবি">'+officeRoles[account.role]+
    '</td><td data-label="অবস্থা"><span class="permission-status'+(account.enabled&&!account.password_change_required?'':' off')+'">'+
    (account.enabled?(account.password_change_required?'পাসওয়ার্ড বদল বাকি':'সক্রিয়'):'নিষ্ক্রিয়')+'</span></td><td data-label="কাজ">'+actions(account)+'</td></tr>').join('');
  const table='<div class="directory-frame"><div class="directory-table-wrap"><table class="directory-table permission-roster"><thead><tr>'+
    ['অফিসারের নাম','পদবি','অবস্থা','কাজ'].map(label=>'<th scope="col">'+label+'</th>').join('')+
    '</tr></thead><tbody>'+rows+'</tbody></table>'+(rows?'':'<p class="approval-empty">এখনও কর্মকর্তা যুক্ত হয়নি।</p>')+'</div></div>';
  const switchEditor=(kind,label,value)=>'<input type="hidden" name="previous_'+kind+'" value="'+(value?'1':'0')+'"><label class="permission-draft-switch"><span>'+escapeHtml(label)+'</span><input type="checkbox" name="permission_'+kind+'" value="1" role="switch" aria-label="'+escapeHtml(label)+'"'+(value?' checked':'')+'><span class="permission-draft-track" aria-hidden="true"></span></label>';
  const editor=selected?'<section class="permissions-editor" id="permission-editor"><div class="permission-panel-heading"><div><h2>'+escapeHtml(staffLabel(selected))+'</h2><p>'+officeRoles[selected.role]+'</p></div><a class="permission-close" href="'+officerPermissionsPath+'" aria-label="প্যানেল বন্ধ করুন">×</a></div>'+
    (permissionsSaved?'<p class="permission-saved" role="status">অনুমতি সংরক্ষিত হয়েছে।</p>':'')+
    '<form method="post" action="'+officerPermissionsPath+'" class="permission-batch-form"><input type="hidden" name="permission_batch" value="'+selected.id+'"><input type="hidden" name="permission_role" value="'+selected.role+'"><div class="permission-editor-tools">'+switchEditor('desktop','ডেস্কটপ এন্ট্রি',selected.allow_desktop_collection)+
    switchEditor('photo','ছবি পাঠানো (QR)',selected.allow_photo_sync)+
    (selected.role==='manager'?switchEditor('assign','সদস্য বরাদ্দ',selected.can_manage_assignments):'')+
    '<input type="hidden" name="version" value="'+Number(selected.permission_version||1)+'">'+
    Object.entries(permissionLabels).map(([key,label])=>switchEditor(key,label,(selected.grants||[]).includes(key))).join('')+
    '</div>'+pinField('অ্যাডমিন PIN')+'<button class="permission-save" type="submit">সংরক্ষণ করুন</button></form>'+



    ((!collectionEnabled(selected)&&(selected.allow_desktop_collection||selected.allow_mobile_collection))?
      '<p class="permission-note" role="status">ডেস্কটপ/মোবাইল এন্ট্রি চালু আছে, কিন্তু “বরাদ্দকৃত সদস্যের আদায়” মাস্টার সুইচ বন্ধ — মাস্টার চালু না হলে এন্ট্রি কার্যকর হবে না।</p>':'')+
    ((selected.allow_photo_sync&&!(settings.mobile_photo_sync&&(selected.can_register_members||selected.can_edit_members)))?
      '<p class="permission-note" role="status">মোবাইল QR ছবি সিঙ্ক চালু আছে, কিন্তু '+(settings.mobile_photo_sync?'সদস্য নিবন্ধন/সম্পাদনার অনুমতি বন্ধ':'অফিসের QR সিঙ্ক মাস্টার সুইচ বন্ধ')+' — সেটি চালু না হলে QR কার্যকর হবে না।</p>':'')+
    '</section>':'';
  const management=managed?'<section class="permissions-editor" id="permission-extra"><div class="permission-panel-heading"><div><h2>'+escapeHtml(staffLabel(managed))+'</h2><p>অ্যাকাউন্ট ব্যবস্থাপনা</p></div><a class="permission-close" href="'+officerPermissionsPath+'" aria-label="প্যানেল বন্ধ করুন">×</a></div>'+
    (managed.role==='credit_officer'?'<form method="post" action="'+officerPermissionsPath+'"><input type="hidden" name="scope_officer" value="'+managed.id+'">'+
      '<label>তত্ত্বাবধায়ক ম্যানেজার<select name="scope_manager"><option value="">বরাদ্দ নেই</option>'+
      managerOptions.map(manager=>'<option value="'+manager.id+'"'+(manager.id===managed.supervising_manager_id?' selected':'')+'>'+escapeHtml(staffLabel(manager))+'</option>').join('')+
      '</select></label><button>তত্ত্বাবধান সংরক্ষণ করুন</button></form>':'')+
    '<div class="officer-row-actions"><a class="permission-action" href="'+officerPermissionsPath+'?history='+managed.id+'#permission-extra">লগইন হিস্ট্রি</a>'+
    (managed.enabled&&settings.mobile_photo_sync&&managed.allow_photo_sync&&managed.allow_mobile_collection?'<a class="permission-action" href="'+officerPermissionsPath+'?device='+managed.id+'#permission-extra">মোবাইল লগইন QR</a>':'')+'</div>'+accountActions(managed)+'</section>':'';
  function accountActions(account) {
    const form=(action,confirmText,button)=>'<form method="post" action="'+officerPermissionsPath+'">'+
      '<input type="hidden" name="account_action" value="'+action+'"><input type="hidden" name="account_target" value="'+account.id+'">'+
      (action==='disable'?'<label>সদস্য স্থানান্তর<select name="replacement"><option value="">কোনো বরাদ্দ নেই</option>'+accounts.filter(o=>o.enabled&&!o.password_change_required&&o.id!==account.id).map(o=>'<option value="'+o.id+'">'+escapeHtml(staffLabel(o))+'</option>').join('')+'</select></label>'+pinField('অ্যাডমিন PIN'):'')+
      (action==='delete'?'<label>অফিসারের ইমেইল লিখে নিশ্চিত করুন<input type="email" name="confirm_email" required maxlength="254"></label>'+pinField('অ্যাডমিন PIN'):'')+
      '<label><input type="checkbox" name="confirm" value="yes" required> '+confirmText+'</label><button>'+button+'</button></form>';
    return '<section class="account-actions"><h3>অ্যাকাউন্ট ও পাসওয়ার্ড</h3>'+(account.enabled?
      '<p>পাসওয়ার্ড ভুলে গেলে নতুন অস্থায়ী পাসওয়ার্ড দিন — প্রথম লগইনে তিনি নিজের পাসওয়ার্ড বসাবেন।</p>'+
      form('reset_password','বুঝেছি — পুরোনো পাসওয়ার্ড আর চলবে না, তাঁকে আবার লগইন করতে হবে','নতুন অস্থায়ী পাসওয়ার্ড দিন')+
      form('disable','বুঝেছি — তিনি আর লগইন করতে পারবেন না','অ্যাকাউন্ট নিষ্ক্রিয় করুন'):
      '<p>অ্যাকাউন্ট নিষ্ক্রিয় আছে — তিনি লগইন করতে পারছেন না। পাসওয়ার্ড রিসেটের আগে সক্রিয় করুন।</p>'+
      form('enable','বুঝেছি — তিনি আবার লগইন করতে পারবেন','অ্যাকাউন্ট সক্রিয় করুন')+
      form('delete','স্থায়ীভাবে মুছে ফেলার বিষয়টি নিশ্চিত করছি','অফিসার অ্যাকাউন্ট মুছুন'))+'</section>';
  }
  const emailFeedback=fieldError('office-email',draft.errors?.email);
  const nameFeedback=fieldError('officer-name',draft.errors?.name);
  const form=add?'<section class="permissions-editor officer-create" id="new-officer"><h2>নতুন অফিসার যুক্ত করুন</h2>'+
    '<form method="post" action="'+officerPermissionsPath+'"><label for="officer-name">পূর্ণ নাম</label>'+
    '<input id="officer-name" name="display_name" maxlength="100" value="'+escapeHtml(draft.name??'')+'" required'+nameFeedback.attributes+'>'+nameFeedback.text+
    '<label for="office-email">অফিসারের ইমেইল</label>'+
    '<input id="office-email" name="email" type="email" maxlength="254" value="'+escapeHtml(draft.email??'')+'" required'+emailFeedback.attributes+'>'+emailFeedback.text+'<label for="role">পদবি</label>'+
    '<select id="role" name="role" required><option value="">পদবি বেছে নিন</option>'+Object.entries(assignableRoles).map(([key,label])=>
    '<option value="'+key+'"'+(key===draft.role?' selected':'')+'>'+label+'</option>').join('')+'</select>'+
    '<div class="onboard-actions"><button>অ্যাকাউন্ট তৈরি করুন</button><a class="permission-action" href="'+officerPermissionsPath+'">ফিরুন</a></div></form></section>':'';
  const notice=temporaryNotice || (created?{kind:'created',id:createdId,email:created,password}:null);
  const confirmation=notice?'<section class="permissions-editor officer-create" id="temporary-password-panel"><h2>'+
    (notice.kind==='created'?'অফিসার যুক্ত হয়েছে':'পাসওয়ার্ড রিসেট হয়েছে')+'</h2><p role="status">'+escapeHtml(notice.email)+'</p>'+
    '<label for="temporary-password">অস্থায়ী পাসওয়ার্ড</label><input id="temporary-password" value="'+escapeHtml(notice.password)+
    '" readonly autocomplete="off" spellcheck="false"><p>নিরাপদভাবে অফিসারকে দিন। প্রথমবার সাইন ইন করে তিনি এটি বদলাবেন। পেজ রিফ্রেশ হলেও এই পাসওয়ার্ড ১০ মিনিট পর্যন্ত এখানেই দেখা যাবে; দেখা শেষ হলে মুছে ফেলুন।</p>'+
    '<div class="onboard-actions">'+(notice.kind==='created'?'<a class="permission-action" href="'+officerPermissionsPath+'?device='+notice.id+'#permission-extra">মোবাইল লগইন QR</a>':'')+
    '<a class="permission-action" href="'+officerPermissionsPath+'?edit='+notice.id+'#permission-editor">পারমিশন সেট করুন</a>'+
    '<form method="post" action="'+officerPermissionsPath+'"><input type="hidden" name="account_action" value="clear_temporary">'+
    '<button>দেখেছি — এখন মুছে ফেলুন</button></form></div>'+
    (notice.kind==='created'?'<p>প্রথমবার পাসওয়ার্ড বদলানোর পর কর্মকর্তার নামে সদস্য বরাদ্দ করা যাবে।</p>':'')+'</section>':'';
  const deskSession=accountId?'<a class="desk-identity" href="/admin/officer?id='+accountId+'">'+
    (operator.has_photo?'<img src="/admin/officer/photo?id='+accountId+'" alt="">':'<span class="desk-avatar" aria-hidden="true">অ</span>')+
    '<span><strong>'+escapeHtml(operator.display_name || 'অ্যাডমিন')+'</strong><small>অ্যাডমিন</small></span></a>'+
    '<form method="post" action="/logout"><button>লগ আউট</button></form>':'';
  return renderWorkspace('অফিসার ও পারমিশন','officers','admin',
    '<p class="permission-note">অফিসারের পদবি, অ্যাক্সেস পারমিশন, মোবাইল সিঙ্ক ও ১টি পিসি মোড নিয়ন্ত্রণ</p>'+
    (error?'<p role="alert">'+escapeHtml(error)+'</p>':'')+
    ((confirmation||form||aux||editor||management)?'<div class="permissions-roster-layout">'+table+
      '<div class="permissions-side-panel">'+confirmation+form+aux+editor+management+'</div></div>':table),
    {directory:{action:created||add?'':'<a class="directory-primary" href="'+officerPermissionsPath+'?add=1#new-officer">＋ নতুন অফিসার যুক্ত করুন</a>',admin:true,permissions:true},deskSession});
}

async function officerBulkMembers(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (access.role!=='admin') return send(response,403,render('<p>শুধু অ্যাডমিন দলগতভাবে সদস্য বণ্টন করতে পারবেন।</p>'));
  const id=url.searchParams.get('id');
  if (!validRecordId(id)) return send(response,404,render('<p>কর্মকর্তা পাওয়া যায়নি।</p>'));
  if (request.method==='GET') return redirect(response,quickAssignmentPath+'?officer='+id);
  const route='/admin/officer/members?id='+id;
  const profile='/admin/officer?id='+id;
  const email=await query('SELECT username FROM vidyanidhi.staff_accounts WHERE society_id='+singleSociety+' AND id='+id+
    " AND enabled AND NOT password_change_required AND role IN ('manager','credit_officer');");
  if (!email) return send(response,404,render('<p>সক্রিয় কর্মকর্তা পাওয়া যায়নি।</p>'));
  const page=(status,body)=>send(response,status,renderWorkspace('অধীনে সদস্য যোগ করুন','officers','admin',
    '<p><a href="'+profile+'">কর্মকর্তার প্রোফাইল</a></p><h2>'+escapeHtml(email)+'</h2>'+body));
  if (!isFormPost(request)) return page(403,'<p>অনুমোদন যাচাই করা যায়নি।</p>');
  const fields=await readForm(request,12000);
  if (!fields) return page(413,'<p>ফরমের তথ্য অনেক বড়।</p>');
  const ids=[...new Set(fields.getAll('member'))];
  if (!ids.length || ids.length>100 || !ids.every(validRecordId)) return page(400,'<p role="alert">১ থেকে ১০০ জন সদস্য বাছুন।</p><p><a href="'+route+'">আবার বাছুন</a></p>');
  const roster=JSON.parse(await query(
    "SELECT coalesce(json_agg(r),'[]') FROM (SELECT m.full_name,m.member_number,o.username AS officer "+
    'FROM vidyanidhi.members m LEFT JOIN vidyanidhi.member_assignments a ON (a.society_id,a.member_id)=(m.society_id,m.id) AND a.released_at IS NULL '+
    'LEFT JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(a.society_id,a.officer_id) WHERE m.society_id='+singleSociety+" AND m.status='active' "+
    'AND m.id IN ('+ids.join(',')+') ORDER BY m.full_name,m.id) r;'));
  const label=row=>escapeHtml(row.full_name)+' · '+escapeHtml(row.member_number)+(row.officer?' · বর্তমান কর্মকর্তা '+escapeHtml(row.officer):'');
  if (roster.length!==ids.length) return page(409,'<p role="alert">সদস্য তালিকা বদলেছে। আবার বাছুন।</p>');
  if (fields.get('action')==='confirm') {
    const result=await saveAssignment(session,ids,id);
    if (result==='saved') return redirect(response,profile);
    return page(409,'<p role="alert">বণ্টন সংরক্ষিত হয়নি। কর্মকর্তা ও সদস্যদের অবস্থা যাচাই করুন।</p>');
  }
  return page(200,'<h3>নির্বাচন যাচাই করুন · '+new Intl.NumberFormat('bn-BD').format(ids.length)+' জন</h3><ul class="items">'+
      roster.map(row=>'<li>'+label(row)+'</li>').join('')+'</ul><form method="post" action="'+route+'">'+
      ids.map(member=>'<input type="hidden" name="member" value="'+member+'">').join('')+
      '<button name="action" value="confirm">নির্বাচিত সদস্যদের অধীনে দিন</button></form><p><a href="'+route+'">আবার বাছুন</a></p>');
}

const quickAssignmentPath='/members/quick-assignment';
// A manager can distribute their own registrations and the members already
// assigned to them or to their supervised credit officers.
function managerAssignmentScope(member, actor) {
  return '(EXISTS (SELECT 1 FROM vidyanidhi.member_assignments ma JOIN vidyanidhi.staff_accounts co ON (co.society_id,co.id)=(ma.society_id,ma.officer_id) WHERE (ma.society_id,ma.member_id)=('+member+'.society_id,'+member+'.id) AND ma.released_at IS NULL AND (co.id='+actor+" OR (co.role='credit_officer' AND co.supervising_manager_id="+actor+'))) OR ('+member+'.registered_by IS NOT DISTINCT FROM '+actor+' AND NOT EXISTS (SELECT 1 FROM vidyanidhi.member_assignments ma WHERE (ma.society_id,ma.member_id)=('+member+'.society_id,'+member+'.id) AND ma.released_at IS NULL)))';
}
function loanAssignmentScope(member, actor) {
  return 'EXISTS (SELECT 1 FROM vidyanidhi.member_assignments la JOIN vidyanidhi.staff_accounts lo ON (lo.society_id,lo.id)=(la.society_id,la.officer_id) WHERE (la.society_id,la.member_id)=('+member+'.society_id,'+member+'.id) AND la.released_at IS NULL AND (la.officer_id='+actor+".id OR ("+actor+".role='manager' AND lo.role='credit_officer' AND lo.supervising_manager_id="+actor+'.id)))';
}
const quickAssignmentLimit=100;
const quickAssignmentPageSize=25;

function quickAssignmentFilters(url) {
  return {
    area:memberContactText(url.searchParams.get('area'),80) ?? '',
    q:(url.searchParams.get('q') ?? '').replace(/\u0000/g,'').trim().normalize('NFC').slice(0,100),
    page:/^[1-9][0-9]{0,5}$/.test(url.searchParams.get('page') ?? '')?Number(url.searchParams.get('page')):1,
    officer:validRecordId(url.searchParams.get('officer'))?url.searchParams.get('officer'):'',
  };
}

function quickAssignmentLink(filters) {
  const params=new URLSearchParams(Object.entries(filters).filter(([,value])=>value && value!==1));
  return quickAssignmentPath+(params.size?'?'+params:'');
}

async function quickAssignmentRoster(session,filters) {
  const term=sqlText(filters.q.toLowerCase().replace(/[০-৯]/g,digit=>String('০১২৩৪৫৬৭৮৯'.indexOf(digit))));
  return JSON.parse(await query([
    'WITH actor AS (SELECT society_id,id,role FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+" AND (role='admin' OR (role='manager' AND can_manage_assignments)) AND enabled AND NOT password_change_required AND society_id="+singleSociety+'),',
    'filtered AS (SELECT m.id,m.full_name,m.member_number,m.area,m.society_id FROM actor JOIN vidyanidhi.members m USING(society_id)',
    "WHERE m.status='active' AND (actor.role='admin' OR "+managerAssignmentScope('m','actor.id')+')',
    filters.area?'AND normalize(m.area)='+sqlText(filters.area):'',
    'AND (strpos(lower(normalize(m.full_name)),'+term+')>0 OR strpos(translate(lower(m.member_number),\'০১২৩৪৫৬৭৮৯\',\'0123456789\'),'+term+')>0)),',
    'total AS (SELECT count(*) AS n FROM filtered),',
    'page_info AS (SELECT n,least('+filters.page+',greatest(1,(n+'+(quickAssignmentPageSize-1)+')/'+quickAssignmentPageSize+')) AS page FROM total),',
    'listed AS (SELECT m.* FROM filtered m ORDER BY m.full_name,m.id LIMIT '+quickAssignmentPageSize+' OFFSET (SELECT (page-1)*'+quickAssignmentPageSize+' FROM page_info)),',
    'rows AS (SELECT m.id::text,m.full_name,m.member_number,m.area,a.id::text AS assignment_id,a.officer_id::text,o.display_name,o.role',
    'FROM listed m LEFT JOIN vidyanidhi.member_assignments a ON (a.society_id,a.member_id)=(m.society_id,m.id) AND a.released_at IS NULL',
    'LEFT JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(a.society_id,a.officer_id))',
    "SELECT json_build_object('total',n,'page',page,'rows',(SELECT coalesce(json_agg(rows ORDER BY full_name,id::bigint),'[]'::json) FROM rows)) FROM page_info;",
  ].join(' ')));
}

function quickAssignmentRows(result,filters) {
  const number=new Intl.NumberFormat('bn-BD');
  const rows=result.rows.map(row=>{
    const key=row.id+':'+(row.assignment_id??'0');
    const officer=row.officer_id?staffLabel({id:row.officer_id,display_name:row.display_name,role:row.role}):'বরাদ্দ হয়নি';
    const same=row.officer_id===filters.officer;
    return '<div class="assignment-line assignment-row'+(same?' is-disabled':'')+'" data-officer="'+(row.officer_id??'')+'"><label class="assignment-person">'+
      '<input type="checkbox" name="member" value="'+key+'"'+(same?' disabled':'')+'><span><strong>'+escapeHtml(row.full_name)+'</strong>'+
      '<small>'+escapeHtml(row.member_number)+'</small></span></label>'+
      '<span class="assignment-area">'+escapeHtml(row.area||'এলাকা দেওয়া হয়নি')+'</span>'+
      '<span class="assignment-current">'+escapeHtml(officer)+'</span>'+
      '<button type="submit" name="single" value="'+key+'"'+(same?' disabled':'')+' aria-label="'+escapeHtml(row.full_name)+' · বরাদ্দ">'+
      (same?'বরাদ্দ আছে':row.officer_id?'পরিবর্তন':'বরাদ্দ দিন')+'</button></div>';
  }).join('');
  const last=Math.max(1,Math.ceil(result.total/quickAssignmentPageSize));
  const link=(page,label)=>'<a data-page="'+page+'" href="'+escapeHtml(quickAssignmentLink({...filters,page}))+'">'+label+'</a>';
  return {
    page:result.page,
    rows:rows||'<p class="assignment-note">সদস্য পাওয়া যায়নি।</p>',
    paging:(result.page>1?link(result.page-1,'আগের'):'')+
      '<span>'+number.format(result.page)+' / '+number.format(last)+'</span>'+
      (result.page<last?link(result.page+1,'পরের'):''),
    total:number.format(result.total)+' জন সদস্য',
  };
}

async function quickAssignment(request,response,url) {
  const session=activeSession(request);
  if(!session)return redirect(response,'/login');
  const access=await officerAccess(session);
  if(!access)return redirect(response,'/login');
  if(session.temporary||access.temporary)return redirect(response,'/password/change');
  if(!access.canAssign)return send(response,403,render('<p>দ্রুত দলগত বরাদ্দের অনুমতি প্রয়োজন।</p>'));
  const filters=quickAssignmentFilters(url);
  if(request.method==='POST') {
    if(!isFormPost(request))return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    const fields=await readForm(request,16000);
    if(!fields)return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    const sendResult=(notice)=>redirect(response,quickAssignmentLink({...filters,notice}));
    if(session.quickAssignmentBusy)return sendResult('busy');
    session.quickAssignmentBusy=true;
    try {
      if(fields.has('undo')) {
        const undo=session.quickAssignmentUndo;
        if(!undo || fields.get('undo')!==undo.token)return sendResult('changed');
        const result=await saveAssignment(session,null,null,undo.changes);
        delete session.quickAssignmentUndo;
        return sendResult(result.startsWith('[')?'restored':result);
      }
      const officer=fields.get('officer');
      if(!validRecordId(officer))return sendResult('invalid_officer');
      filters.officer=officer;
      const values=fields.has('single')?[fields.get('single')]:fields.getAll('member');
      const changes=new Map();
      for(const value of values) {
        const [member,expected,extra]=value.split(':');
        if(extra!==undefined || !validRecordId(member) || (expected!=='0'&&!validRecordId(expected)))return sendResult('selection');
        if(changes.has(member) && changes.get(member).expected!==(expected==='0'?null:expected))return sendResult('selection');
        changes.set(member,{member,officer,expected:expected==='0'?null:expected});
      }
      if(!changes.size || changes.size>quickAssignmentLimit)return sendResult('selection');
      const result=await saveAssignment(session,null,null,[...changes.values()]);
      if(!result.startsWith('['))return sendResult(result);
      const saved=JSON.parse(result);
      if(saved.length)session.quickAssignmentUndo={token:randomBytes(16).toString('hex'),changes:saved};
      return sendResult(saved.length?'saved':'unchanged');
    } finally {
      session.quickAssignmentBusy=false;
    }
  }
  const resultPromise=quickAssignmentRoster(session,filters);
  if(url.searchParams.get('data')==='1') {
    return send(response,200,JSON.stringify(quickAssignmentRows(await resultPromise,filters)),'application/json; charset=utf-8');
  }
  const [result,raw]=await Promise.all([resultPromise,query([
    'WITH actor AS (SELECT society_id,id,role FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+" AND (role='admin' OR (role='manager' AND can_manage_assignments)) AND enabled AND NOT password_change_required AND society_id="+singleSociety+'),',
    "officers AS (SELECT s.id::text,s.display_name,s.role FROM actor JOIN vidyanidhi.staff_accounts s USING(society_id) WHERE s.enabled AND NOT s.password_change_required AND ((actor.role='admin' AND s.role IN ('manager','credit_officer')) OR (actor.role='manager' AND (s.id=actor.id OR (s.role='credit_officer' AND s.supervising_manager_id=actor.id))))),",
    "areas AS (SELECT DISTINCT normalize(m.area) AS area FROM actor JOIN vidyanidhi.members m USING(society_id) WHERE m.status='active' AND m.area IS NOT NULL AND m.area<>'' AND (actor.role='admin' OR "+managerAssignmentScope('m','actor.id')+'))',
    "SELECT json_build_object('officers',(SELECT coalesce(json_agg(o ORDER BY o.display_name NULLS LAST,o.id),'[]'::json) FROM officers o),",
    "'areas',(SELECT coalesce(json_agg(area ORDER BY area),'[]'::json) FROM areas)) FROM actor;",
  ].join(' '))]);
  if(!raw)return send(response,403,render('<p>বরাদ্দের অনুমতি যাচাই করা যায়নি।</p>'));
  const {officers,areas}=JSON.parse(raw);
  if(!officers.some(o=>o.id===filters.officer))filters.officer='';
  filters.page=result.page;
  const list=quickAssignmentRows(result,filters);
  const route=escapeHtml(quickAssignmentLink(filters));
  const undo=session.quickAssignmentUndo;
  const messages={
    saved:new Intl.NumberFormat('bn-BD').format(undo?.changes.length??0)+' জন সদস্যের বরাদ্দ সংরক্ষিত হয়েছে।',
    restored:'শেষ বরাদ্দ ফিরিয়ে নেওয়া হয়েছে।',unchanged:'নির্বাচিত সদস্যরা এই অফিসারের অধীনেই আছেন।',
    changed:'সদস্যের বরাদ্দ বদলেছে। বর্তমান তালিকা দেখে আবার বাছুন।',
    missing:'কোনো নির্বাচিত সদস্য এখন সক্রিয় নেই। আবার বাছুন।',
    invalid_officer:'সক্রিয় অফিসার বেছে নিন।',selection:'একবারে ১ থেকে ১০০ জন সদস্য বাছুন।',
    busy:'আগের বরাদ্দ সংরক্ষণ চলছে।',forbidden:'বরাদ্দের অনুমতি যাচাই করা যায়নি।',
  };
  const notice=url.searchParams.get('notice');
  const message=Object.hasOwn(messages,notice)?messages[notice]:'';
  const content=(message?'<p role="status">'+message+'</p>':'')+
    '<div id="quick-assignment" class="assignment-workspace" data-limit="'+quickAssignmentLimit+'"><section class="directory-frame quick-assignment" aria-label="সদস্য তালিকা">'+
    '<form class="assignment-tools" id="assignment-filters" method="get" action="'+quickAssignmentPath+'">'+
    '<input type="hidden" name="officer" value="'+filters.officer+'"><label class="assignment-field" for="assignment-area">এলাকা<select id="assignment-area" name="area"><option value="">সব এলাকা</option>'+
    areas.map(area=>'<option'+(area===filters.area?' selected':'')+'>'+escapeHtml(area)+'</option>').join('')+'</select></label>'+
    '<div class="assignment-search"><label class="assignment-field">সদস্য খুঁজুন<input type="search" name="q" maxlength="100" placeholder="নাম বা সদস্য আইডি" value="'+escapeHtml(filters.q)+'"></label><button>খুঁজুন</button></div></form>'+
    '<form id="assignment-submit" class="assignment-roster" method="post" action="'+route+'">'+
    '<div class="assignment-line assignment-table-head"><label class="assignment-person"><input id="assignment-all" type="checkbox" hidden> দেখানো সদস্য</label><span>এলাকা</span><span>বর্তমান অফিসার</span><span>বরাদ্দ</span></div>'+
    '<div class="assignment-jump" hidden><span id="assignment-jump-count"></span><a href="#assignment-panel">বরাদ্দ প্যানেলে যান ↓</a></div>'+
    '<div id="assignment-list">'+list.rows+'</div><div class="assignment-footer"><span id="assignment-total">'+list.total+'</span>'+
    '<nav id="assignment-pages" aria-label="সদস্য তালিকার পৃষ্ঠা">'+list.paging+'</nav></div></form></section>'+
    '<aside id="assignment-panel" class="directory-frame assignment-sidebar" aria-labelledby="assignment-title"><h2 id="assignment-title">দ্রুত বরাদ্দ</h2>'+
    '<label class="assignment-field" for="assignment-officer">নতুন অফিসার<select id="assignment-officer" name="officer" form="assignment-submit" required>'+
    '<option value="">'+(officers.length?'অফিসার বাছুন':'সক্রিয় অফিসার নেই')+'</option>'+
    officers.map(o=>'<option value="'+o.id+'"'+(o.id===filters.officer?' selected':'')+'>'+escapeHtml(staffLabel(o))+'</option>').join('')+'</select></label>'+
    '<p id="assignment-selection" aria-live="polite"></p><ol id="assignment-picked" aria-label="নির্বাচিত সদস্য" hidden></ol>'+
    '<div class="assignment-actions"><button type="button" class="permission-action" id="assignment-clear" hidden>বাছাই সরান</button>'+
    '<button type="submit" class="directory-primary" form="assignment-submit" id="assignment-bulk"'+(officers.length?'':' disabled')+'>নির্বাচিতদের বরাদ্দ করুন</button></div>'+
    (undo?'<form method="post" action="'+route+'"><button class="button-secondary" name="undo" value="'+undo.token+'">শেষ বরাদ্দ ফিরিয়ে নিন</button></form>':'')+
    '</aside></div><script>'+quickAssignmentScript+'</script>';
  return send(response,200,renderWorkspace('দ্রুত সদস্য বরাদ্দ','assignment',access.role,content,
    {directory:{action:'<a href="/members">সদস্য তালিকায় ফিরুন</a>'}}));
}

function photoQrButton(kind,id,label='মোবাইল দিয়ে ছবি তুলুন · QR',profileFlow=false,formId='') {
  const mobileCamera = kind==='member' || kind==='nid';
  const buttonLabel = mobileCamera
    ? '<span class="photo-desktop-label">'+label+'</span><span class="photo-mobile-label">'+
      (kind==='nid'?'NID-এর ছবি তুলুন':'ক্যামেরা খুলুন')+'</span>'
    : label;
  return '<form'+(formId?' id="'+escapeHtml(formId)+'"':'')+' method="post" action="/photo-transfer/start"><input type="hidden" name="kind" value="'+kind+'">'+
    (profileFlow?'<input type="hidden" name="profile_flow" value="1">':'')+
    (mobileCamera?'<input type="hidden" name="direct" value="">':'')+
    '<input type="hidden" name="id" value="'+id+'"><button>'+buttonLabel+'</button></form>';
}

// Bearer keys are 32 random bytes; only their SHA-256 hash is stored, so
// a database read never reveals a usable QR or thumbnail link.
function photoTransferKeyHash(key) {
  return /^[a-f0-9]{64}$/.test(key ?? '')
    ? createHash('sha256').update(key).digest('hex') : null;
}

async function startPhotoTransfer(session, kind, id, profileFlow=false) {
  if (!session?.tokenHash) return '';
  const key=randomBytes(32).toString('hex');
  // One transaction: drop expired and long-consumed rows, replace this
  // session's previous live transfer, then insert only while fewer than
  // 100 live transfers exist. The advisory lock serializes starts so the
  // cap and the one-per-session rule hold under concurrency; society and
  // staff come from the session row itself, never from the request.
  const inserted=await query([
    'BEGIN;',
    "SELECT pg_advisory_xact_lock(hashtextextended('photo_transfers',0));",
    "DELETE FROM vidyanidhi.photo_transfers WHERE (consumed_at IS NULL AND expires_at<=now()) OR consumed_at<=now()-interval '1 day';",
    'DELETE FROM vidyanidhi.photo_transfers WHERE session_token_hash='+sqlText(session.tokenHash)+' AND consumed_at IS NULL;',
    'INSERT INTO vidyanidhi.photo_transfers(token_hash,society_id,staff_id,session_token_hash,kind,target_id,profile_flow,expires_at) '+
      'SELECT '+sqlText(photoTransferKeyHash(key))+',ss.society_id,ss.staff_id,ss.token_hash,'+sqlText(kind)+','+
      (id||'NULL')+'::bigint,'+(profileFlow?'true':'false')+",now()+interval '5 minutes' FROM vidyanidhi.staff_sessions ss "+
      'WHERE ss.token_hash='+sqlText(session.tokenHash)+' AND ss.staff_id='+session.accountId+' AND ss.expires_at>now() '+
      'AND (SELECT count(*) FROM vidyanidhi.photo_transfers WHERE consumed_at IS NULL AND expires_at>now())<100 '+
      'RETURNING token_hash;',
    'COMMIT;',
  ].join(' '));
  return inserted ? key : '';
}

// Metadata only (never the photo bytes): desktop/status polls stay cheap
// even for a 4 MB NID side. A transfer is visible only while unconsumed,
// unexpired, and its owning staff session is still alive.
async function loadPhotoTransfer(key) {
  const hash=photoTransferKeyHash(key);
  if (!hash) return null;
  const row=await query('SELECT t.kind,coalesce(t.target_id::text,\'\'),t.staff_id::text,t.session_token_hash,'+
    'round(extract(epoch from t.expires_at)*1000)::bigint,t.phone_seen_at IS NOT NULL,'+
    't.photo_bytes IS NOT NULL,t.back_bytes IS NOT NULL,coalesce(t.thumb_token_hash,\'\'),t.profile_flow '+
    'FROM vidyanidhi.photo_transfers t JOIN vidyanidhi.staff_sessions ss '+
    'ON ss.token_hash=t.session_token_hash AND ss.expires_at>now() '+
    'AND (ss.society_id,ss.staff_id)=(t.society_id,t.staff_id) '+
    'WHERE t.token_hash='+sqlText(hash)+' AND t.consumed_at IS NULL AND t.expires_at>now();');
  if (!row) return null;
  const [kind,id,staffId,sessionTokenHash,expires,phoneSeen,hasPhoto,hasBack,thumbTokenHash,profileFlow]=row.split('|');
  return {kind,id,staffId,sessionTokenHash,expires:Number(expires),phoneSeen:phoneSeen==='t',
    hasPhoto:hasPhoto==='t',hasBack:hasBack==='t',thumbTokenHash,profileFlow:profileFlow==='t',
    session:{accountId:staffId,tokenHash:sessionTokenHash}};
}

// Honest progress: phone seen, then each uploaded side. No fake percentage.
function photoTransferProgress(transfer) {
  const nid=transfer.kind==='nid';
  const steps=nid?3:2;
  const done=(transfer.phoneSeen?1:0)+((transfer.photo||transfer.hasPhoto)?1:0)+
    (nid&&(transfer.back||transfer.hasBack)?1:0);
  return Math.round(done/steps*100);
}

function photoTransferTarget(kind,id) {
  return kind==='nid' ? 'target_id IS NULL' : 'target_id='+id;
}

// Peek only: the transfer is consumed by consumeTransferredPhoto (or the
// atomic claim below) AFTER the caller has succeeded, so a failed save
// or OCR never destroys the uploaded photo. NID sides are fetched in
// separate queries: both together could exceed the psql output buffer.
async function transferredPhoto(request,session,kind,id) {
  const url=new URL(request.url,'http://localhost');
  const hash=photoTransferKeyHash(url.searchParams.get('transfer'));
  if (!hash || !session?.tokenHash) return null;
  const own=' FROM vidyanidhi.photo_transfers t JOIN vidyanidhi.staff_sessions ss '+
    'ON ss.token_hash=t.session_token_hash AND ss.expires_at>now() '+
    'AND (ss.society_id,ss.staff_id)=(t.society_id,t.staff_id) '+
    'WHERE t.token_hash='+sqlText(hash)+' AND t.staff_id='+session.accountId+
    ' AND t.session_token_hash='+sqlText(session.tokenHash)+' AND t.kind='+sqlText(kind)+
    ' AND t.'+photoTransferTarget(kind,id)+' AND t.consumed_at IS NULL AND t.expires_at>now()';
  const front=await query("SELECT t.photo_type,encode(t.photo_bytes,'base64')"+own+
    ' AND t.photo_bytes IS NOT NULL;', {timeout:8000});
  if (!front) return null;
  const [type,encoded]=front.split('|');
  const result={photo:Buffer.from(encoded,'base64'),type};
  if (kind==='nid') {
    const back=await query("SELECT t.back_type,encode(t.back_bytes,'base64')"+own+
      ' AND t.back_bytes IS NOT NULL;', {timeout:8000});
    if (!back) return null;
    const [backType,backEncoded]=back.split('|');
    result.back=Buffer.from(backEncoded,'base64');
    result.backType=backType;
  }
  return result;
}

// Atomic consume: exactly one caller wins, the uploaded bytes are
// destroyed in the same update, and a duplicate confirm/OCR finds
// nothing left to use.
async function consumeTransferredPhoto(request,session,kind,id) {
  const url=new URL(request.url,'http://localhost');
  const hash=photoTransferKeyHash(url.searchParams.get('transfer'));
  if (!hash || !session?.tokenHash) return false;
  const consumed=await query('UPDATE vidyanidhi.photo_transfers SET consumed_at=clock_timestamp(),'+
    'photo_bytes=NULL,photo_type=NULL,back_bytes=NULL,back_type=NULL,thumb_token_hash=NULL '+
    'WHERE token_hash='+sqlText(hash)+' AND staff_id='+session.accountId+
    ' AND session_token_hash='+sqlText(session.tokenHash)+' AND kind='+sqlText(kind)+
    ' AND '+photoTransferTarget(kind,id)+' AND consumed_at IS NULL AND expires_at>now() '+
    "AND photo_bytes IS NOT NULL AND (kind<>'nid' OR back_bytes IS NOT NULL) RETURNING token_hash;");
  return Boolean(consumed);
}

// Confirm-and-save in one transaction for profile photos: the transfer
// row is locked, marked consumed, and the photo written by saveSql
// (which reads the claimed_type/claimed_bytes variables and returns the
// saved id INTO saved_id). If the save scope no longer matches, the
// whole transaction rolls back and the upload stays available for retry
// within its expiry; a concurrent duplicate confirm blocks on the row
// lock and then finds the transfer already consumed. Returns 'saved',
// 'gone' (expired/consumed/not this session), or 'scope'.
async function claimTransferredPhoto(request,session,kind,id,saveSql) {
  const url=new URL(request.url,'http://localhost');
  const hash=photoTransferKeyHash(url.searchParams.get('transfer'));
  if (!hash || !session?.tokenHash) return 'gone';
  try {
    await query([
      'BEGIN;',
      'DO $claim$',
      'DECLARE claimed_type text; claimed_bytes bytea; saved_id bigint;',
      'BEGIN',
      '  SELECT photo_type,photo_bytes INTO claimed_type,claimed_bytes '+
        'FROM vidyanidhi.photo_transfers WHERE token_hash='+sqlText(hash)+
        ' AND staff_id='+session.accountId+' AND session_token_hash='+sqlText(session.tokenHash)+
        ' AND kind='+sqlText(kind)+' AND NOT profile_flow AND '+photoTransferTarget(kind,id)+
        ' AND consumed_at IS NULL AND expires_at>clock_timestamp() AND photo_bytes IS NOT NULL FOR UPDATE;',
      "  IF NOT FOUND THEN RAISE EXCEPTION 'photo transfer gone' USING ERRCODE='P0021'; END IF;",
      '  UPDATE vidyanidhi.photo_transfers SET consumed_at=clock_timestamp(),photo_bytes=NULL,'+
        'photo_type=NULL,back_bytes=NULL,back_type=NULL,thumb_token_hash=NULL WHERE token_hash='+sqlText(hash)+';',
      '  '+saveSql,
      "  IF saved_id IS NULL THEN RAISE EXCEPTION 'photo save scope' USING ERRCODE='P0020'; END IF;",
      'END;',
      '$claim$;',
      'COMMIT;',
    ].join(' '), {timeout:8000});
    return 'saved';
  } catch (error) {
    if (error.databaseCode==='P0021') return 'gone';
    if (error.databaseCode==='P0020') return 'scope';
    throw error;
  }
}

// The exact scope the confirm step enforces, checked at QR start (and again
// on every transfer request) so an officer never photographs a member whose
// photo they cannot save. Member scope mirrors memberProfile's editPolicy.
async function photoTransferScope(session,kind,id,access) {
  if (kind==='expense') return !id && ['admin','manager'].includes(access.role);
  if (kind==='nid' && !id) return access.canRegister;
  if (kind==='officer') {
    if (access.role!=='admin') return false;
    return Boolean(await query('SELECT id FROM vidyanidhi.staff_accounts WHERE society_id='+singleSociety+' AND id='+id+
      ' AND EXISTS (SELECT 1 FROM vidyanidhi.staff_accounts actor WHERE actor.society_id='+singleSociety+
      ' AND actor.id='+session.accountId+" AND actor.enabled AND NOT actor.password_change_required AND (actor.role='admin' OR actor.id="+id+'));'));
  }
  if (access.role!=='admin') return false;
  return Boolean(await query('SELECT m.id '+photoTransferMemberScope(session,id)+';'));
}

function photoTransferMemberScope(session,id) {
  const scope='FROM vidyanidhi.members m JOIN vidyanidhi.staff_accounts a ON a.society_id=m.society_id AND a.id='+session.accountId+
    ' WHERE m.id='+id+' AND m.society_id='+singleSociety+
    " AND a.enabled AND NOT a.password_change_required AND (a.role IN ('admin','manager') OR (a.role='credit_officer' AND EXISTS"+
    '(SELECT 1 FROM vidyanidhi.member_assignments x WHERE (x.society_id,x.member_id)=(m.society_id,m.id)'+
    ' AND x.officer_id=a.id AND x.released_at IS NULL)))';
  const ownAssignment='EXISTS (SELECT 1 FROM vidyanidhi.member_assignments own WHERE (own.society_id,own.member_id)=(m.society_id,m.id) AND own.officer_id=a.id AND own.released_at IS NULL)';
  const managedMember='((NOT EXISTS (SELECT 1 FROM vidyanidhi.member_assignments active WHERE (active.society_id,active.member_id)=(m.society_id,m.id) AND active.released_at IS NULL) AND m.registered_by=a.id) OR '+ownAssignment+')';
  const editPolicy=" AND a.role='admin'";
  return scope+editPolicy;
}

function photoScopeMessage(kind) {
  if (kind==='expense') return 'রসিদের ছবি শুধু অ্যাডমিন ও ম্যানেজারের জন্য।';
  return kind==='member'
    ? 'এই সদস্যের ছবি বদলানোর অনুমতি নেই — সদস্য আপনার বরাদ্দে নেই, অথবা সদস্য সম্পাদনা/নিবন্ধনের অনুমতি বন্ধ। বরাদ্দ বা অনুমতি ঠিক হলে আবার QR খুলুন।'
    : kind==='officer' ? 'এই কর্মকর্তার ছবি বদলানোর অনুমতি নেই।'
    : 'সদস্য নিবন্ধনের অনুমতি প্রয়োজন।';
}

function phonePhotoPage(nid, side, uploadRoute, expense=false) {
  return render('<h1>'+(nid?(side==='back'?'NID-এর পেছনের ছবি তুলুন':'NID-এর সামনের ছবি তুলুন'):expense?'রসিদের ছবি তুলুন':'প্রোফাইলের ছবি তুলুন')+'</h1>'+
      '<form id="phone-photo" data-max-bytes="'+(nid?'4000000':expense?'2000000':'500000')+'" method="post" enctype="multipart/form-data" action="'+uploadRoute+'">'+
      '<img id="phone-preview" class="phone-preview" alt="তোলা ছবির পূর্বরূপ" hidden>'+
      '<label class="qr-photo-choice"><span>ক্যামেরা খুলুন</span><input id="phone-camera" type="file" name="photo" accept="image/*" capture="environment"></label>'+
      '<label class="qr-photo-choice"><span>গ্যালারি থেকে ছবি বাছুন</span><input id="phone-gallery" type="file" name="photo" accept="image/*"></label>'+
      '<p>ছবি তুললে আগে পূর্বরূপ দেখুন, ঠিক থাকলে “পাঠান” চাপুন।</p>'+
      '<button id="phone-send" type="submit" disabled>পাঠান</button> '+
      '<button id="phone-retake" type="button" hidden>আবার তুলুন</button></form>'+
      '<p id="phone-error" role="alert"></p><script>'+phonePhotoScript+'</script>','qr-phone-page');
}

function directPhotoComplete(transfer,key) {
  const nid=transfer.kind==='nid';
  const image='/photo-transfer/image?key='+key;
  const profile='/members/profile?id='+transfer.id;
  const photos='<div class="qr-preview"><figure><img src="'+image+'" alt="'+
    (nid?'NID-এর সামনের ছবি':'সদস্যের ছবি')+'"></figure>'+
    (nid?'<figure><img src="'+image+'&amp;side=back" alt="NID-এর পেছনের ছবি"></figure>':'')+'</div>';
  let action;
  if (transfer.profileFlow) {
    action=(nid?'':'<form method="post" action="/photo-transfer/nid?key='+key+
      '&amp;direct=1"><button>NID-এর দুই পাশ তুলুন</button></form>')+
      '<p><a href="'+profile+'">সদস্যের প্রোফাইলে ফিরুন</a></p>';
  } else {
    const route=nid?'/members/nid?transfer='+key:profile+'&amp;transfer='+key;
    action='<form method="post" action="'+route+'"><button>'+
      (nid?'তথ্য পড়ুন':'এই ছবি সংরক্ষণ করুন')+'</button></form>';
  }
  return render('<h1>ছবি তোলা সম্পন্ন ✓</h1><p>'+
    (transfer.profileFlow?'সদস্যের প্রোফাইলে যুক্ত হয়েছে।':'পূর্বরূপ যাচাই করে পরের ধাপে যান।')+
    '</p>'+photos+action,'qr-phone-page');
}

function phoneProfileTransferComplete(phone,nid) {
  return render('<h1>পাঠানো হয়েছে ✓</h1><p>'+
    (nid?'NID-এর দুই পাশ সদস্যের ডকুমেন্টে যুক্ত হয়েছে।':
      'ছবি সদস্যের প্রোফাইলে যুক্ত হয়েছে। অফিসের স্ক্রিনে “NID যোগ করুন” চাপলে এই ফোনেই পরের ধাপ খুলবে।')+'</p>'+
    (nid?'':'<a href="'+phone+'" data-phone-next>NID ধাপ খুলুন</a><script>'+phonePhotoScript+'</script>'),'qr-phone-page');
}

function photoTransferDesktopPage(transfer, key, role = 'admin', member = null) {
  const phone='/photo-transfer/phone?key='+key;
  const qr='/photo-transfer/qr?key='+key;
  const image='/photo-transfer/image?key='+key;
  const nid=transfer.kind==='nid';
  const hasFront=Boolean(transfer.photo || transfer.hasPhoto);
  const hasBack=Boolean(transfer.back || transfer.hasBack);
  const ready=hasFront && (!nid || hasBack);
  const route=nid&&!transfer.id?'/members/nid':
    (transfer.kind==='officer'?'/admin/officer?id=':'/members/profile?id=')+transfer.id;
  const confirmRoute=route+(nid?'?':'&amp;')+'transfer='+key;
  const caption=nid?'NID ছবি':'প্রোফাইল ছবি';
  const status=ready?(transfer.profileFlow?
    (nid?'NID-এর দুই পাশ এই সদস্যের ডকুমেন্টে যুক্ত হয়েছে।':'প্রোফাইলে ছবি যুক্ত হয়েছে।'):
    (nid?'NID-এর দুই পাশ পাওয়া গেছে।':'ছবি পাওয়া গেছে।'))
    :hasFront?'সামনের ছবি এসেছে। ফোনে পেছনের ছবি পাঠান।':'ছবির অপেক্ষায়';
  const photos=hasFront
    ? '<div class="qr-preview"><figure><img src="'+image+'" alt="'+(nid?'NID-এর সামনের ছবি':'পাঠানো ছবির পূর্বরূপ')+'">'+
      (nid?'<figcaption>সামনের ছবি</figcaption>':'')+'</figure>'+
      (nid?(hasBack?'<figure><img src="'+image+'&amp;side=back" alt="NID-এর পেছনের ছবি"><figcaption>পেছনের ছবি</figcaption></figure>'
        :'<p class="qr-empty-photo">পেছনের ছবির অপেক্ষায়</p>'):'')+'</div>'
    : '<div class="qr-empty-photo">'+caption+'</div>';
  const actions=ready&&!transfer.profileFlow?'<form method="post" action="'+confirmRoute+'"><button>'+
    (nid?'তথ্য পড়ুন':'এই ছবি সংরক্ষণ করুন')+'</button></form>':'';
  const memberHeader=member?'<section class="qr-member-header">'+
    (member.photo?'<img data-qr-member-avatar src="/members/photo?id='+escapeHtml(transfer.id)+'" alt="সদস্যের বর্তমান ছবি">':
      '<span data-qr-member-avatar class="qr-member-placeholder"><span>📷<br>ছবি নেই</span></span>')+
    '<div><h2>'+escapeHtml(member.name)+'</h2><p>সদস্য নম্বর · '+escapeHtml(member.number)+'</p>'+
    (transfer.profileFlow&&!nid?'<form data-qr-nid-start method="post" action="/photo-transfer/nid?key='+key+'">'+
      '<button type="submit"'+(ready?'':' disabled')+'>NID যোগ করুন</button></form>':'')+
    '<a href="'+route+'">সদস্য প্রোফাইলে ফিরুন</a></div></section>':'';
  const body='<div data-qr-shell>'+memberHeader+'<div class="qr-studio" id="qr-sync-box" data-key="'+escapeHtml(key)+'" data-expires="'+transfer.expires+
    '" data-nid="'+(nid?'1':'0')+'"'+(transfer.phoneSeen?' data-connected="1"':'')+
    (transfer.profileFlow?' data-profile-flow="1"':'')+
    (hasFront?' data-front-shown="1"':'')+(ready?' data-ready="1"':'')+'>'+
    '<section class="qr-studio-scan"><h2>ফোন দিয়ে স্ক্যান করুন</h2><p class="qr-scan-note">'+
    (transfer.profileFlow?'এই QR শুধু এই সদস্যের জন্য। লগইন ছাড়াই ফোন থেকে পাঠান।':'লগইন ছাড়াই ছবি পাঠানো যাবে')+'</p>'+
    '<div class="qr-studio-code"><img class="qr-assemble qr-code" src="'+qr+
    '" alt="ফোনে ছবি পাঠানোর QR" width="280" height="280"><span class="qr-studio-seal" aria-hidden="true">বি</span></div>'+
    '<div class="qr-studio-time"><div class="qr-countdown" role="img" aria-label="QR মেয়াদ"><span>০৫:০০</span><small>মেয়াদ</small></div>'+
    '<div class="qr-time-actions"><span class="qr-connection-pill" data-qr-connection>'+
    (transfer.phoneSeen?'ফোন যুক্ত হয়েছে':'ফোনের অপেক্ষায়…')+'</span>'+
    photoQrButton(transfer.kind,transfer.id,ready?'আবার তুলুন (নতুন QR)':'নতুন QR তৈরি করুন',transfer.profileFlow)+'</div></div></section>'+
    '<section class="qr-studio-preview"><h2>'+(nid?'NID-এর দুই পাশ':'ছবির পূর্বরূপ')+'</h2>'+
    '<div class="qr-studio-photos">'+photos+'</div>'+
    '<div class="qr-progress"><i style="width:'+photoTransferProgress(transfer)+'%"></i></div>'+
    '<p id="qr-sync-status" role="status">'+status+'</p><div data-qr-confirm>'+actions+'</div></section>'+
    '<aside class="qr-studio-phone"><div class="qr-phone-screen" aria-hidden="true"><span class="qr-phone-notch"></span>'+
    '<div class="qr-phone-brand"><b>বি</b><strong>'+(member?escapeHtml(member.name)+' · ':'')+caption+'</strong></div><div class="qr-phone-camera">'+
    '<img src="'+qr+'" alt="" width="128" height="128"><span class="qr-phone-upload-icon">▣</span></div>'+
    '<span class="qr-phone-state" data-qr-phone-state>'+(ready?'পাঠানো হয়েছে ✓':transfer.phoneSeen?(hasFront?'পেছনের ছবি পাঠান':'ছবি তুলুন বা বাছুন'):'QR কোডটি ফ্রেমে আনুন')+'</span></div>'+
    (!ready?'<a href="'+phone+'">এই ডিভাইসে ছবি পাঠানোর ফর্ম খুলুন</a>':'')+'</aside></div>'+
    '<p class="qr-studio-return"><a href="'+route+'">'+(nid&&!transfer.id?'NID নিবন্ধনে ফিরুন':'প্রোফাইলে ফিরুন')+'</a></p></div>'+
    '<script>'+qrPollScript+'</script>';
  return renderWorkspace('QR দিয়ে ছবি পাঠান','members',role,body,{qrSubtitle:caption});
}

async function photoTransfer(request,response,url) {
  const session=activeSession(request);
  if (url.pathname==='/photo-transfer/start') {
    if (!session) return redirect(response,'/login');
    if (request.method!=='POST' || !isFormPost(request)) return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    const access=await officerAccess(session);
    const fields=await readForm(request);
    const kind=fields?.get('kind'), id=fields?.get('id')||'';
    const profileFlow=fields?.get('profile_flow')==='1';
    if (!access || access.temporary || session.temporary)
      return send(response,403,render('<p>ছবি যোগ করার অনুমতি নেই।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    if (!['member','officer','nid','expense'].includes(kind) || (kind==='expense' ? (Boolean(id)||profileFlow) : ((kind!=='nid'||profileFlow)?!validRecordId(id):Boolean(id))) ||
        (profileFlow&&kind==='officer'))
      return send(response,400,render('<p>সঠিক ছবির কাজ বেছে নিন।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    if (!access.photoSync)
      return send(response,403,render('<p>QR ছবি সিঙ্ক বন্ধ আছে — অফিসের মাস্টার সুইচ ও আপনার QR অনুমতি, দুটোই চালু থাকতে হবে। অ্যাডমিনকে চালু করতে বলুন, অথবা সরাসরি ছবি আপলোড করুন।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    if (!(await photoTransferScope(session,kind,id,access)))
      return send(response,403,render('<p>'+photoScopeMessage(kind)+'</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    const key=await startPhotoTransfer(session,kind,id,profileFlow);
    if (!key) return send(response,429,render('<p>একটু পরে আবার চেষ্টা করুন।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    if(kind==='expense') return send(response,200,JSON.stringify({key}),'application/json; charset=utf-8');
    const direct=(kind==='member'||kind==='nid') &&
      (collectionDevice(request)==='mobile'||fields.get('direct')==='1');
    return redirect(response,direct?'/photo-transfer/phone?key='+key+'&direct=1':'/photo-transfer?key='+key);
  }
  const key=url.searchParams.get('key');
  const transfer=await loadPhotoTransfer(key);
  if (!transfer) return send(response,404,render(
    '<h1>QR লিংকের মেয়াদ শেষ</h1><p>অফিসের পেজ থেকে নতুন QR খুলুন।</p>'+(session?'<p><a href="/members/nid">NID সিঙ্ক পেজ খুলুন</a> · <a href="/office">অফিসে ফিরুন</a></p>':'')));
  // Permission and scope are rechecked on every transfer request against
  // the owning officer, exactly as at QR start; a failure never deletes
  // or consumes the uploaded photo.
  const transferAccess=await officerAccess(transfer.session);
  if(!transferAccess?.photoSync || transferAccess.temporary)
    return send(response,403,render('<p>QR ছবি সিঙ্ক বন্ধ আছে — অফিসের মাস্টার সুইচ ও QR অনুমতি, দুটোই চালু থাকতে হবে। অনুমতি চালু হলে মেয়াদের মধ্যে আবার চেষ্টা করুন।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
  if(!(await photoTransferScope(transfer.session,transfer.kind,transfer.id,transferAccess)))
    return send(response,403,render('<p>'+photoScopeMessage(transfer.kind)+'</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
  const ownSession = session && String(session.accountId)===transfer.staffId &&
    session.tokenHash===transfer.sessionTokenHash;
  const direct=url.searchParams.get('direct')==='1' && ['member','nid'].includes(transfer.kind);
  if (direct && !ownSession) return send(response,403,render('<p>যে সেশন থেকে ক্যামেরা খুলেছেন, সেখানে ফিরে যান।</p>'));
  const phone='/photo-transfer/phone?key='+key+(direct?'&direct=1':'');
  const next=direct?phone:'/photo-transfer?key='+key;
  const token=sqlText(photoTransferKeyHash(key));
  if(url.pathname==='/photo-transfer/nid'){
    if(!ownSession || !isFormPost(request) || !transfer.profileFlow)
      return send(response,403,render('<p>এই সদস্যের NID ধাপ খোলার অনুমতি নেই।</p>'));
    if(transfer.kind==='nid')return redirect(response,next);
    const changed=await query("UPDATE vidyanidhi.photo_transfers SET kind='nid',photo_bytes=NULL,photo_type=NULL,"+
      'thumb_token_hash=NULL WHERE token_hash='+token+" AND kind='member' AND profile_flow AND photo_bytes IS NOT NULL "+
      'AND consumed_at IS NULL AND expires_at>now() RETURNING token_hash;');
    return changed?redirect(response,next):
      send(response,409,render('<p>আগে প্রোফাইলের ছবি পাঠান, অথবা নতুন QR খুলুন।</p>'));
  }
  if (url.pathname==='/photo-transfer/phone') {
    if(request.method==='GET'&&url.searchParams.get('phase')==='1'){
      return send(response,200,JSON.stringify({nid:transfer.profileFlow&&transfer.kind==='nid'}),'application/json; charset=utf-8');
    }
    await query('UPDATE vidyanidhi.photo_transfers SET phone_seen_at=coalesce(phone_seen_at,now()) '+
      'WHERE token_hash='+sqlText(photoTransferKeyHash(key))+' AND consumed_at IS NULL AND expires_at>now();');
    const nid=transfer.kind==='nid';
    const side=url.searchParams.get('side')==='back'?'back':'front';
    if(nid && request.method==='GET' && side==='front' && transfer.hasPhoto && !transfer.hasBack) return redirect(response,phone+'&side=back');
    if(request.method==='GET' && direct && (!nid?transfer.hasPhoto:transfer.hasBack))
      return send(response,200,directPhotoComplete(transfer,key));
    if(request.method==='GET' && transfer.profileFlow && (!nid?transfer.hasPhoto:transfer.hasBack))
      return send(response,200,phoneProfileTransferComplete(phone,nid));
    if(nid && request.method==='GET' && transfer.hasBack) return send(response,200,render('<p>NID-এর দুই পাশ পৌঁছেছে। কম্পিউটারে নিবন্ধনের ফরম দেখুন।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    if (nid ? (side==='back' ? !transfer.hasPhoto || transfer.hasBack : transfer.hasPhoto) : transfer.hasPhoto)
      return send(response,409,render('<p>এই ধাপের ছবি ইতিমধ্যে পাঠানো হয়েছে অথবা আগের ধাপ বাকি।</p><p><a href="'+phone+'">আবার চেষ্টা করুন</a> · <a href="/office">অফিসে ফিরুন</a></p>'));
    const expectedUpload=nid?'nid':'profile';
    const uploadRoute=escapeHtml(phone)+(nid && side==='back'?'&amp;side=back':'')+
      (transfer.profileFlow?'&amp;upload='+expectedUpload:'');
    if (request.method==='GET') return send(response,200,phonePhotoPage(nid,side,uploadRoute,transfer.kind==='expense'));
    if (!sameOrigin(request)) return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p><p><a href="'+uploadRoute+'">আবার চেষ্টা করুন</a></p>'));
    if(transfer.profileFlow && url.searchParams.get('upload')!==expectedUpload)
      return send(response,409,render('<p>ছবির ধাপ বদলেছে।</p><a href="'+phone+'">বর্তমান ধাপ খুলুন</a>'));
    const {photo,type,status}=await readProfilePhoto(request,nid?4000000:transfer.kind==='expense'?2000000:500000);
    if (status) return send(response,status,render('<p>'+(nid?'৪ মেগাবাইট':'৫০০ কিলোবাইট')+' এর মধ্যে JPG বা PNG ছবি দিন।</p><a href="'+uploadRoute+'">আবার চেষ্টা করুন</a>'));
    // The upload may have taken a while: recheck permission, scope and
    // expiry, then store the side with one atomic update. The photo-null
    // condition makes a duplicate or concurrent upload lose with 409,
    // and each successful side buys five more minutes (capped at ten
    // from now) so the officer is never rushed to the confirm step.
    const uploadAccess=await officerAccess(transfer.session);
    if (!uploadAccess?.photoSync || uploadAccess.temporary ||
        !(await photoTransferScope(transfer.session,transfer.kind,transfer.id,uploadAccess)))
      return send(response,409,render('<p>QR সিঙ্ক এখন পাওয়া যাচ্ছে না।</p><p><a href="'+uploadRoute+'">আবার চেষ্টা করুন</a> · <a href="/office">অফিসে ফিরুন</a></p>'));
    const finalSide=!nid || side==='back';
    const thumbToken=finalSide&&!transfer.profileFlow?randomBytes(32).toString('hex'):'';
    const thumbUpdate=thumbToken?',thumb_token_hash='+sqlText(photoTransferKeyHash(thumbToken)):'';
    const bytes="decode('"+photo.toString('base64')+"','base64')";
    const extend="phone_seen_at=coalesce(phone_seen_at,now()),expires_at=least(now()+interval '10 minutes',expires_at+interval '5 minutes')";
    const memberScope=transfer.profileFlow?' AND EXISTS (SELECT 1 '+photoTransferMemberScope(transfer.session,transfer.id)+' FOR KEY SHARE OF m)':'';
    const update='UPDATE vidyanidhi.photo_transfers SET '+
      (nid && side==='back'
        ? 'back_bytes='+bytes+',back_type='+sqlText(type)+thumbUpdate+','
        : 'photo_bytes='+bytes+',photo_type='+sqlText(type)+thumbUpdate+',')+
      extend+' WHERE token_hash='+token+' AND kind='+sqlText(transfer.kind)+memberScope+
      ' AND consumed_at IS NULL AND expires_at>now() AND '+
      (nid && side==='back' ? "kind='nid' AND photo_bytes IS NOT NULL AND back_bytes IS NULL"
                            : 'photo_bytes IS NULL');
    const save=transfer.profileFlow&&finalSide?
      (nid?'INSERT INTO vidyanidhi.member_identity_documents(society_id,member_id,front_type,front_bytes,back_type,back_bytes) '+
        'SELECT society_id,target_id,photo_type,photo_bytes,back_type,back_bytes FROM uploaded '+
        'ON CONFLICT(society_id,member_id) DO UPDATE SET front_type=excluded.front_type,front_bytes=excluded.front_bytes,'+
        'back_type=excluded.back_type,back_bytes=excluded.back_bytes RETURNING member_id':
        'UPDATE vidyanidhi.members m SET photo_type=u.photo_type,photo_bytes=u.photo_bytes FROM uploaded u '+
        'WHERE (m.society_id,m.id)=(u.society_id,u.target_id) RETURNING m.id'):'';
    const stored=await query(save?'WITH uploaded AS ('+update+' RETURNING *), saved AS ('+save+') SELECT * FROM saved;':
      update+' RETURNING token_hash;', {timeout:8000});
    if (!stored) return send(response,409,render('<p>এই ধাপের ছবি ইতিমধ্যে পাঠানো হয়েছে অথবা আগের ধাপ বাকি।</p><p><a href="'+phone+'">আবার চেষ্টা করুন</a> · <a href="/office">অফিসে ফিরুন</a></p>'));
    if(nid && side==='front') return redirect(response,phone+'&side=back');
    if(direct)return send(response,200,directPhotoComplete(transfer,key));
    if(transfer.profileFlow)return send(response,200,phoneProfileTransferComplete(phone,nid));
    const thumb='<img class="phone-thumb" src="/photo-transfer/image?key='+key+'&amp;thumb='+thumbToken+'" alt="পাঠানো ছবি" width="160">';
    return send(response,200,render(thumb+(nid?'<p>NID-এর দুই পাশ পাঠানো হয়েছে। অফিসের কম্পিউটারে ফিরে পূর্বরূপ দেখে “তথ্য পড়ুন” চাপুন।</p>':'<p>ছবি পাঠানো হয়েছে। অফিসের কম্পিউটারে ফিরে পূর্বরূপ দেখে সংরক্ষণ করুন।</p>')));
  }
  // Desktop, status and image belong to the exact office session that
  // opened the QR (same officer, same session token); the phone's
  // thumbnail link is the one exception, as before.
  const thumbHash=photoTransferKeyHash(url.searchParams.get('thumb'));
  const thumbOk = url.pathname==='/photo-transfer/image' && Boolean(transfer.thumbTokenHash) &&
    Boolean(thumbHash) && timingSafeEqual(Buffer.from(thumbHash),Buffer.from(transfer.thumbTokenHash));
  if (!ownSession && !thumbOk) return send(response,403,render('<p>যে অফিস সেশন থেকে QR খুলেছেন, সেখানে ফিরে যান।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
  if (url.pathname==='/photo-transfer/status') {
    const isNid=transfer.kind==='nid';
    return send(response,200,JSON.stringify({hasFront:transfer.hasPhoto,hasBack:transfer.hasBack,
      ready:transfer.hasPhoto && (!isNid || transfer.hasBack),
      phoneSeen:transfer.phoneSeen,progress:photoTransferProgress(transfer),
      expiresAt:transfer.expires,remaining:Math.max(0,transfer.expires-Date.now())})/**/,'application/json; charset=utf-8');
  }
  if (url.pathname==='/photo-transfer/image') {
    const back=transfer.kind==='nid' && url.searchParams.get('side')==='back';
    const row=await query('SELECT coalesce('+(back?'back_type':'photo_type')+",''),coalesce(encode("+
      (back?'back_bytes':'photo_bytes')+",'base64'),'') FROM vidyanidhi.photo_transfers "+
      'WHERE token_hash='+sqlText(photoTransferKeyHash(key))+' AND consumed_at IS NULL AND expires_at>now();',
      {timeout:8000});
    const [type,encoded]=(row||'').split('|');
    return encoded?send(response,200,Buffer.from(encoded,'base64'),type):send(response,404,'');
  }
  if (url.pathname==='/photo-transfer/qr') {
    const origin=publicOrigin();
    const png=await promisify(execFile)('/usr/bin/qrencode',['-l','H','-s','6','-m','4','--foreground=0D2F27','-o','-',origin+phone],{encoding:'buffer',timeout:2000});
    return send(response,200,png.stdout,'image/png');
  }
  if(transfer.kind==='expense') return redirect(response,'/reports/expenses');
  let member=null;
  if(transfer.kind==='member'||(transfer.kind==='nid'&&transfer.profileFlow)){
    const record=await query('SELECT row_to_json(subject) FROM (SELECT full_name AS name,member_number AS number,'+
      'photo_bytes IS NOT NULL AS photo FROM vidyanidhi.members WHERE society_id='+singleSociety+
      ' AND id='+transfer.id+') subject;');
    if(record)member=JSON.parse(record);
  }
  return send(response,200,photoTransferDesktopPage(transfer,key,transferAccess.role,member));
}

async function readProfilePhoto(request, maxBytes=500000, {optional=false, fields=false}={}) {
  const boundary = /^multipart\/form-data; boundary=([A-Za-z0-9'()+_,.\/:=?-]{1,70})$/.exec(request.headers['content-type'] ?? '')?.[1];
  if (!boundary) return {status:400};
  // Text fields ride along with the photo (expense receipt form); allow
  // room for them beside the photo budget.
  const allowance = maxBytes + (fields ? 16384 : 2000);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= allowance) chunks.push(chunk);
  }
  if (size > allowance) return {status:413};
  const data = Buffer.concat(chunks);
  // Camera and gallery are two file inputs with the same name; take the
  // non-empty photo part, whichever input the officer used.
  let photo = null;
  const textFields = new URLSearchParams();
  for (const part of data.toString('latin1').split('--' + boundary)) {
    const split = part.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const header = part.slice(0, split);
    const name = /Content-Disposition: form-data; name="([^"]+)"/.exec(header)?.[1];
    if (!name) continue;
    let body = part.slice(split + 4);
    if (body.endsWith('\r\n')) body = body.slice(0, -2);
    if (name === 'photo') {
      if (body.length && !photo) photo = Buffer.from(body, 'latin1');
      continue;
    }
    if (fields && !/filename=/.test(header))
      textFields.append(name, Buffer.from(body, 'latin1').toString('utf8'));
  }
  if (!photo) return optional ? {photo:null, type:null, fields:textFields} : {status:400};
  const jpeg = photo.length >= 4 && photo[0] === 255 && photo[1] === 216 && photo[2] === 255 &&
    photo.at(-2) === 255 && photo.at(-1) === 217;
  const png = photo.length >= 24 && photo.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) &&
    photo.subarray(12,16).toString('ascii') === 'IHDR';
  const type = jpeg ? 'image/jpeg' : png ? 'image/png' : null;
  if (!type || photo.length > maxBytes) {
    return {status:400};
  }
  return {photo,type,fields:textFields};
}

async function officerProfile(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  const id=url.searchParams.get('id');
  if (!validRecordId(id)) return send(response,404,render('<p>কর্মকর্তা পাওয়া যায়নি।</p>'));
  if (url.pathname==='/admin/officer/photo') {
    // Switch cards show every officer's face on a shared PC; the profile
    // page itself stays admin/self only below.
    const row=await query("SELECT target.photo_type,encode(target.photo_bytes,'base64') FROM vidyanidhi.staff_accounts target JOIN vidyanidhi.societies soc ON soc.id=target.society_id WHERE target.society_id="+singleSociety+' AND target.id='+id+' AND EXISTS (SELECT 1 FROM vidyanidhi.staff_accounts actor WHERE actor.society_id=target.society_id AND actor.id='+session.accountId+" AND actor.enabled AND NOT actor.password_change_required AND (actor.role='admin' OR actor.id="+id+' OR soc.shared_pc_mode));');
    const [type,encoded]=row.split('|');
    return encoded?send(response,200,Buffer.from(encoded,'base64'),type):send(response,404,'');
  }
  if (access.role!=='admin' && String(session.accountId)!==id) return send(response,403,render('<p>এই প্রোফাইল দেখার অনুমতি নেই।</p>'));
  const route='/admin/officer?id='+id;
  const photoPath='/admin/officer/photo?id='+id;
  const editableScope=' WHERE society_id='+singleSociety+' AND id='+id+' AND EXISTS (SELECT 1 FROM vidyanidhi.staff_accounts actor WHERE actor.society_id='+singleSociety+
    ' AND actor.id='+session.accountId+" AND actor.enabled AND NOT actor.password_change_required AND (actor.role='admin' OR actor.id="+id+'));';
  if(request.method==='POST'&&access.role!=='admin')return send(response,403,render('<p>শুধু অ্যাডমিন সম্পাদনা করতে পারেন।</p>'));
  if (request.method==='POST') {
    if (!sameOrigin(request)) return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    if(isFormPost(request) && !url.searchParams.has('transfer')) {
      const fields=await readForm(request);
      const name=memberContactText(fields?.get('display_name'),100);
      if(!name) return send(response,400,render('<p>কর্মকর্তার পূর্ণ নাম লিখুন।</p><a href="'+route+'">প্রোফাইলে ফিরুন</a>'));
      const saved=await query('UPDATE vidyanidhi.staff_accounts SET display_name='+sqlText(name)+editableScope.slice(0,-1)+' RETURNING id;');
      return saved?redirect(response,route):send(response,404,render('<p>কর্মকর্তা পাওয়া যায়নি।</p>'));
    }
    if(url.searchParams.has('transfer')&&!access.photoSync)return send(response,403,render('<p>QR ছবি সিঙ্কের অনুমতি নেই।</p>'));
    if (url.searchParams.has('transfer')) {
      // Claim and save commit together; a scope failure rolls the claim
      // back so the upload survives for retry, and a duplicate confirm
      // can never save twice.
      const outcome=await claimTransferredPhoto(request,session,'officer',id,
        'UPDATE vidyanidhi.staff_accounts SET photo_type=claimed_type,photo_bytes=claimed_bytes'+
        editableScope.slice(0,-1)+' RETURNING id INTO saved_id;');
      if (outcome==='gone') return send(response,409,render('<p>ছবির লিংকের মেয়াদ শেষ বা ছবি এখনো পৌঁছায়নি। নতুন QR খুলে আবার পাঠান।</p><a href="'+route+'">প্রোফাইলে ফিরুন</a>'));
      if (outcome==='scope') return send(response,404,render('<p>কর্মকর্তা পাওয়া যায়নি বা অনুমতি বদলেছে। ছবি মেয়াদের মধ্যে থাকলে অনুমতি ঠিক করে আবার সংরক্ষণ করুন।</p><a href="'+route+'">প্রোফাইলে ফিরুন</a>'));
      return redirect(response,route);
    }
    const {photo,type,status}=await readProfilePhoto(request);
    if (status) return send(response,status,render('<p>৫০০ কিলোবাইটের মধ্যে JPG বা PNG ছবি দিন।</p><a href="'+route+'">প্রোফাইলে ফিরুন</a>'));
    const saved=await query("UPDATE vidyanidhi.staff_accounts SET photo_type="+sqlText(type)+",photo_bytes=decode('"+photo.toString('base64')+"','base64')"+editableScope.slice(0,-1)+' RETURNING id;');
    if (!saved) return send(response,404,render('<p>কর্মকর্তা পাওয়া যায়নি বা অনুমতি বদলেছে। ছবি মেয়াদের মধ্যে থাকলে অনুমতি ঠিক করে আবার সংরক্ষণ করুন।</p><a href="'+route+'">প্রোফাইলে ফিরুন</a>'));
    return redirect(response,route);
  }
  const result=await query([
    'WITH officer AS (SELECT id,society_id,username,display_name,role,enabled,photo_bytes IS NOT NULL AS has_photo FROM vidyanidhi.staff_accounts WHERE id='+id+' AND society_id='+singleSociety+'),',
    'current_members AS (SELECT m.id,m.full_name,m.member_number FROM officer o JOIN vidyanidhi.member_assignments a ON (a.society_id,a.officer_id)=(o.society_id,o.id)',
    'JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id) WHERE a.released_at IS NULL),',
    'today AS (SELECT count(*) AS receipts,coalesce(sum(c.amount_bdt),0)::text AS total FROM officer o',
    'JOIN vidyanidhi.member_assignments a ON (a.society_id,a.officer_id)=(o.society_id,o.id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id)',
    "WHERE (c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date=(now() AT TIME ZONE 'Asia/Dhaka')::date)",
    "SELECT json_build_object('email',o.username,'name',o.display_name,'role',o.role,'enabled',o.enabled,'photo',o.has_photo,'count',(SELECT count(*) FROM current_members),",
    "'total',today.total,'receipts',today.receipts,'members',(SELECT coalesce(json_agg(r),'[]') FROM",
    '(SELECT * FROM current_members ORDER BY full_name,id LIMIT 100) r)) FROM officer o CROSS JOIN today;',
  ].join(' '));
  if (!result) return send(response,404,render('<p>কর্মকর্তা পাওয়া যায়নি।</p>'));
  const officer=JSON.parse(result);
  const number=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  return send(response,200,renderWorkspace('কর্মকর্তার প্রোফাইল','officers',access.role,
    '<div class="member-profile"><header class="member-identity">'+(officer.photo?'<img class="member-photo" src="'+photoPath+'" width="96" height="96" alt="কর্মকর্তার ছবি">':'<span class="member-photo" aria-hidden="true">'+escapeHtml(new Intl.Segmenter('bn').segment(officer.name||officer.email)[Symbol.iterator]().next().value?.segment?.toUpperCase()??'')+'</span>')+'<div><h2>'+escapeHtml(officer.name||officer.email)+'</h2><p>'+
    officeRoles[officer.role]+' · '+(officer.enabled?'সক্রিয়':'অ্যাকাউন্ট বন্ধ')+'</p>'+(officer.name?'<p>'+escapeHtml(officer.email)+'</p>':'')+'</div></header>'+
    (access.role==='admin'?'<details class="profile-panel"><summary>নাম ও প্রোফাইল ছবি</summary><form method="post" action="'+route+'"><label>পূর্ণ নাম<input name="display_name" maxlength="100" value="'+escapeHtml(officer.name??'')+'" required></label><button>নাম সংরক্ষণ করুন</button></form><h3>কর্মকর্তার ছবি '+(officer.photo?'বদলান':'যোগ করুন')+'</h3><form method="post" enctype="multipart/form-data" action="'+route+'"><label>JPG বা PNG · সর্বোচ্চ ৫০০ কিলোবাইট<input type="file" name="photo" accept="image/jpeg,image/png" required></label><button>ছবি সংরক্ষণ করুন</button></form>'+(access.photoSync?photoQrButton('officer',id):'')+'</details>':'')+
    '<dl class="profile-metrics">'+[['অধীন সদস্য',number.format(officer.count)],['আজকের আদায়','৳'+number.format(officer.total)],['আজকের রসিদ',number.format(officer.receipts)]].map(([label,value])=>
      '<div><dt>'+label+'</dt><dd>'+value+'</dd></div>').join('')+'</dl>'+
    (access.role==='admin' && ['manager','credit_officer'].includes(officer.role)?'<p><a class="profile-link" href="'+quickAssignmentPath+'?officer='+id+'">দ্রুত সদস্য বরাদ্দ</a> <a class="profile-link" href="'+officerPermissionsPath+'?manage='+id+'#permission-extra">অ্যাকাউন্ট ব্যবস্থাপনা</a></p>':'')+
    '<section class="profile-panel"><h3>অধীন সদস্য</h3>'+
      (officer.members.length?'<ul>'+officer.members.map(m=>'<li><a href="/members/profile?id='+escapeHtml(m.id)+'">'+escapeHtml(m.full_name)+'</a> · '+escapeHtml(m.member_number)+'</li>').join('')+'</ul>':'<p>এখনও সদস্য নেই।</p>')+
      (officer.count>100?'<p>প্রথম ১০০ জন দেখানো হচ্ছে।</p>':'')+'</section></div>'));
}


// The officer panel data (accounts/settings/operator) for the signed-in admin,
// or null when the admin account cannot be verified. Error paths must render
// this real data too — an empty panel falsely claims no officers exist.
async function loadOfficerPanel(session) {
  const result=await query([
    'WITH actor AS (SELECT id,society_id,display_name,photo_bytes IS NOT NULL AS has_photo FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
    " AND role='admin' AND enabled AND NOT password_change_required AND society_id="+singleSociety+'),',
    'officers AS (SELECT s.id::text,s.username AS email,s.display_name,s.role,s.enabled,s.password_change_required,s.can_register_members,s.can_manage_assignments,',
    's.permission_version,ARRAY(SELECT p.key FROM vidyanidhi.staff_permissions p WHERE (p.society_id,p.staff_id)=(s.society_id,s.id)) AS grants,s.can_collect_members,s.supervising_manager_id::text,s.can_edit_members,s.can_delete_members,s.allow_desktop_collection,s.allow_mobile_collection,s.allow_photo_sync,',
    "(SELECT count(*) FROM vidyanidhi.member_assignments a JOIN vidyanidhi.members m ON (a.society_id,a.member_id)=(m.society_id,m.id) WHERE (a.society_id,a.officer_id)=(s.society_id,s.id) AND a.released_at IS NULL AND m.status='active') AS member_count",
    "FROM actor JOIN vidyanidhi.staff_accounts s USING(society_id) WHERE s.role IN ('manager','credit_officer'))",
    "SELECT json_build_object('accounts',(SELECT coalesce(json_agg(o ORDER BY o.enabled DESC,o.role DESC,o.display_name NULLS LAST,o.id),'[]'::json) FROM officers o),",
    "'operator',json_build_object('display_name',a.display_name,'has_photo',a.has_photo),",
    "'settings',json_build_object('shared_pc_mode',s.shared_pc_mode,'mobile_photo_sync',s.mobile_photo_sync,'loan_application_limit',s.loan_application_limit::text))",
    'FROM actor a JOIN vidyanidhi.societies s ON s.id=a.society_id;'
  ].join(' '));
  return result ? JSON.parse(result) : null;
}

async function officerPanelError(session, response, status, error, extra = {}) {
  let panel = null;
  try { panel = await loadOfficerPanel(session); } catch { panel = null; }
  return send(response, status, officerPanel({...(panel ?? {}), accountId:session.accountId, error, ...extra}));
}

// A just-issued temporary password lives only in the admin's in-process
// session state until acknowledged or 10 minutes pass, so the POST-redirect
// page can be refreshed without losing it. It is never stored in the database.
function pendingTemporaryNotice(session, id) {
  const pending = session.pendingTemporary;
  if (!pending || pending.id !== id) return null;
  if (pending.expiresAt <= Date.now()) { delete session.pendingTemporary; return null; }
  return pending;
}

async function checkControlPin(request,session,fields){
  const scope=enabledPinAccount+" AND role='admin'";
  const [password,stored,locked]=(await query('SELECT password_hash,pin_hash,pin_locked_until>now() FROM vidyanidhi.staff_accounts WHERE '+scope+' AND id='+session.accountId)).split('|');
  if(!stored||locked==='t')return {error:locked==='t'?pinLocked:'আগে অ্যাডমিন PIN সেট করুন।'};
  return checkStaffPin(request,session.accountId,readPin(fields),stored,password,'',scope);
}

async function verifyControlPin(request,session,fields){
  return (await checkControlPin(request,session,fields)).error||'';
}

async function factoryReset(request,response,url){
  const session=activeSession(request);
  if(!session)return redirect(response,'/login');
  const access=await officerAccess(session);
  if(!access)return redirect(response,'/login');
  if(session.temporary||access.temporary)return redirect(response,'/password/change');
  if(access.role!=='admin')return send(response,403,render('<p>Factory Reset শুধু অ্যাডমিন করতে পারবেন।</p>'));

  const kind=url.searchParams.get('kind');
  if(!['members','officers'].includes(kind))return send(response,400,render('<p>সদস্য অথবা অফিসার বেছে নিন।</p>'));
  const membersReset=kind==='members';
  const label=membersReset?'সদস্য':'অফিসার';
  const path=factoryResetPath+'?kind='+kind;
  const back=adminSettingsPath+'#security';
  const title=label+' Factory Reset';
  const effect=membersReset
    ? 'নাম সদস্য নম্বর দিয়ে প্রতিস্থাপিত হবে। ফোন, ঠিকানা, এলাকা, জন্মতারিখ, অভিভাবক, নমিনি, ছবি ও NID তথ্য মুছে যাবে।'
    : 'প্রোফাইলের নাম ও ছবি, তত্ত্বাবধায়ক ম্যানেজারের সেটিং ও PIN মুছে যাবে। অনুমতি পদের ডিফল্টে ফিরবে। অফিসারকে আবার লগইন করতে হবে।';
  const retained=membersReset
    ? 'সদস্য নম্বর, সদস্যপদের অবস্থা, বরাদ্দ, হিসাব, ঋণ, রসিদ ও অডিট ইতিহাস থাকবে।'
    : 'লগইন ইমেইল, পাসওয়ার্ড, পদ, অ্যাকাউন্টের সক্রিয় অবস্থা, সদস্য বরাদ্দ, হিসাব, ঋণ, রসিদ ও অডিট ইতিহাস থাকবে।';
  const impact='<aside class="factory-reset-impact" aria-label="রিসেটের প্রভাব">'+
    '<section><h3>যা রিসেট হবে</h3><p>'+effect+'</p></section>'+
    '<section><h3>যা সংরক্ষিত থাকবে</h3><p>'+retained+'</p></section></aside>';
  const page=(status,content)=> {
    return send(response,status,renderWorkspace(title,'admin-settings','admin',
      '<div class="factory-reset-shell"><p><a href="'+back+'">← নিরাপত্তা বিভাগে ফিরুন</a></p>'+content+'</div>'));
  };
  const problem=(status,message)=>page(status,'<p role="alert">'+escapeHtml(message)+'</p><p><a href="'+path+'">নতুন করে শুরু করুন</a></p>');

  const fields=request.method==='POST'&&isFormPost(request)?await readForm(request,128*1024):null;
  if(request.method==='POST'&&!fields)return problem(400,'সঠিক রিসেট ফর্ম পাঠান।');
  if(fields?.get('action')==='commit'){
    const pending=session.pendingFactoryReset;
    if(!pending||pending.kind!==kind||pending.key!==fields.get('key')||pending.expires<=Date.now())
      return problem(409,'পূর্বরূপের মেয়াদ শেষ হয়েছে। আবার নির্বাচন করুন।');
    if(fields.get('confirm')!=='yes')return problem(400,'রিসেট নিশ্চিত করুন।');
    if(!(await acquireCheckSlot()))return previewPage(pending,429,'একটু পরে আবার চেষ্টা করুন।');
    let checked;
    try { checked=await checkControlPin(request,session,fields); }
    finally { releaseCheckSlot(); }
    if(checked.error)return previewPage(pending,403,checked.error);
    if(session.pendingFactoryReset!==pending)return problem(409,'নির্বাচন বদলেছে। আবার পূর্বরূপ দেখুন।');
    delete session.pendingFactoryReset;
    try {
      const count=await query('SELECT vidyanidhi.factory_reset('+[
        singleSociety,session.accountId,sqlText(session.tokenHash),sqlText(checked.hash),sqlText(kind),
        'ARRAY['+pending.rows.map(row=>row.id).join(',')+']::bigint[]'
      ].join(',')+');',{timeout:30000,statementTimeoutMs:25000});
      return page(200,'<p role="status">'+bnNum(count)+'টি রেকর্ড রিসেট হয়েছে।</p>');
    } catch(error){
      if(error.databaseCode==='42501')return problem(403,'অ্যাডমিনের সেশন বা PIN বদলেছে।');
      if(error.databaseCode==='22023')return problem(409,'রেকর্ডের তালিকা বদলেছে। আবার নির্বাচন করুন।');
      throw error;
    }
  }

  const source=membersReset
    ? 'SELECT id::text AS id,member_number AS reference,full_name AS label FROM vidyanidhi.members WHERE society_id='+singleSociety+' ORDER BY member_number,id'
    : "SELECT id::text AS id,username AS reference,coalesce(display_name,username) AS label FROM vidyanidhi.staff_accounts WHERE society_id="+singleSociety+" AND role IN ('manager','credit_officer') ORDER BY username,id";
  const rows=JSON.parse(await query("SELECT coalesce(json_agg(r),'[]'::json) FROM ("+source+') r;'));
  if(fields){
    const scope=fields.get('scope');
    const ids=new Set(fields.getAll('target'));
    if(fields.get('action')!=='preview'||!['selected','all'].includes(scope))
      return problem(400,'রিসেটের পরিধি বেছে নিন।');
    const selected=scope==='all'?rows:rows.filter(row=>ids.has(row.id));
    if(!selected.length||(scope==='selected'&&selected.length!==ids.size))
      return problem(400,'তালিকা থেকে সঠিক রেকর্ড বেছে নিন।');
    const pending={kind,scope,rows:selected,key:randomUUID(),expires:Date.now()+5*60*1000};
    session.pendingFactoryReset=pending;
    return previewPage(pending);
  }
  if(session.pendingFactoryReset?.kind===kind)delete session.pendingFactoryReset;
  return page(200,'<div class="factory-reset-layout">'+
    (rows.length?'<form class="factory-reset-panel factory-reset-selection" method="post" action="'+path+'"><input type="hidden" name="action" value="preview">'+
      '<fieldset class="factory-reset-scopes"><legend>কোন রেকর্ডগুলো রিসেট করবেন?</legend>'+
      '<label><input type="radio" name="scope" value="selected" checked><span><strong>নির্বাচিত '+label+'</strong><small>তালিকা থেকে রেকর্ড বাছুন</small></span></label>'+
      '<label><input type="radio" name="scope" value="all"><span><strong>সব '+label+'</strong><small>'+bnNum(rows.length)+'টি রেকর্ড</small></span></label></fieldset>'+
      '<fieldset class="factory-reset-choices"><legend>নির্বাচিত রেকর্ডের তালিকা</legend>'+
      rows.map(row=>'<label><input type="checkbox" name="target" value="'+row.id+'"> '+recordLabel(row)+'</label>').join('')+
      '</fieldset><div class="factory-reset-actions"><button type="submit">পূর্বরূপ দেখুন</button></div></form>':
      '<section class="factory-reset-panel"><p>রিসেট করার মতো কোনো রেকর্ড নেই।</p></section>')+impact+'</div>');

  function recordLabel(row){
    return escapeHtml(row.label===row.reference?row.label:row.label+' · '+row.reference);
  }

  function previewPage(pending,status=200,error=''){
    return page(status,'<div class="factory-reset-layout factory-reset-review">'+impact+'<section class="factory-reset-panel">'+
      '<header class="factory-reset-summary"><h2>'+(pending.scope==='all'?'সব ':'নির্বাচিত ')+label+' · '+bnNum(pending.rows.length)+'টি রেকর্ড</h2></header>'+
      (error?'<p role="alert">'+escapeHtml(error)+'</p>':'')+
      (pending.scope==='selected'?'<ul class="factory-reset-choices">'+pending.rows.map(row=>'<li>'+recordLabel(row)+'</li>').join('')+'</ul>':'')+
      '<form class="factory-reset-confirm" method="post" action="'+path+'"><input type="hidden" name="action" value="commit">'+
      '<input type="hidden" name="key" value="'+pending.key+'">'+pinField('অ্যাডমিন PIN')+
      '<p class="factory-reset-pin-help">PIN প্রথমবার চালু করতে <a href="/office/staff-pins">স্টাফ ও PIN</a> থেকে নিজের PIN সেট করুন।</p>'+
      '<label><input type="checkbox" name="confirm" value="yes" required> নির্বাচিত পরিধির তথ্য স্থায়ীভাবে রিসেট করার বিষয়টি নিশ্চিত করছি</label>'+
      '<div class="factory-reset-actions"><a href="'+path+'">বাতিল</a><button class="button-danger" type="submit">Factory Reset করুন</button></div>'+
      '</form></section></div>');
  }
}

async function adminOfficers(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (access.role !== 'admin') return send(response, 403, render('<p>এই কাজ শুধু অ্যাডমিন করতে পারবেন।</p>'));

  if (request.method === 'GET') {
    const panel=await loadOfficerPanel(session);
    if (!panel) return send(response,403,render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
    const history=panel.accounts.find(item=>item.id===url.searchParams.get('history'));
    const device=panel.accounts.find(item=>item.id===url.searchParams.get('device'));
    let aux='';
    if(history){
      const logs=JSON.parse(await query([
        "SELECT coalesce(json_agg(r ORDER BY r.signed_in_at DESC,r.id DESC),'[]'::json) FROM (SELECT h.id,h.signed_in_at,h.source",
        'FROM vidyanidhi.staff_login_history h JOIN vidyanidhi.staff_accounts actor ON actor.society_id=h.society_id AND actor.id='+session.accountId,
        "WHERE actor.role='admin' AND actor.enabled AND NOT actor.password_change_required AND h.staff_id="+history.id+' ORDER BY h.signed_in_at DESC,h.id DESC LIMIT 25) r;'
      ].join(' ')));
      const date=new Intl.DateTimeFormat('bn-BD',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Dhaka'});
      aux='<section id="permission-extra" class="permissions-editor"><h2>'+escapeHtml(staffLabel(history))+' · লগইন হিস্ট্রি</h2>'+
        (logs.length?'<ul>'+logs.map(log=>'<li>'+date.format(new Date(log.signed_in_at))+' · '+(log.source==='mobile'?'মোবাইল':'ডেস্কটপ')+'</li>').join('')+'</ul>':'<p>লগইন হিস্ট্রি চালুর পর এই কর্মকর্তার কোনো সাইন ইন নথিভুক্ত হয়নি।</p>')+'</section>';
    } else if(device?.enabled) {
      const loginPath='/login?role='+device.role;
      const qrAllowed=panel.settings.mobile_photo_sync&&device.allow_photo_sync&&device.allow_mobile_collection;
      if(url.searchParams.has('qr')&&!qrAllowed) return send(response,403,render('<p>মোবাইল লগইন QR তৈরি করা হয়নি: QR/মোবাইল অনুমতি বন্ধ আছে। অফিসারের পারমিশনে মোবাইল কালেকশন ও QR ছবি সিঙ্ক চালু করুন।</p>'));
      if(url.searchParams.has('qr')) {
        const origin=publicOrigin();
        const png=await promisify(execFile)('/usr/bin/qrencode',['-s','5','-m','4','-o','-',new URL(loginPath,origin).href],{encoding:'buffer',timeout:2000});
        return send(response,200,png.stdout,'image/png');
      }
      aux='<section id="permission-extra" class="permissions-editor"><h2>'+escapeHtml(staffLabel(device))+' · মোবাইল লগইন</h2>'+
        (qrAllowed?'<img class="officer-login-qr" width="192" height="192" src="'+officerPermissionsPath+'?device='+device.id+'&amp;qr=1" alt="মোবাইলে কর্মকর্তার লগইন খুলুন">'+
        '<p>ফোনে QR স্ক্যান করে কর্মকর্তা নিজের ইমেইল ও পাসওয়ার্ড দিয়ে সাইন ইন করবেন। এই QR শুধু লগইন পেজ খোলে, নিজে থেকে লগইন করে না; তাই এর আলাদা মেয়াদ নেই। নিজের ডিভাইসেই ব্যবহার করুন, অন্যের ফোনে পাঠাবেন না।</p>':
        '<p role="alert">মোবাইল লগইন QR তৈরি করা হয়নি: '+(panel.settings.mobile_photo_sync?'অফিসারের মোবাইল কালেকশন বা QR ছবি সিঙ্ক অনুমতি বন্ধ আছে।':'অফিসের মোবাইল QR সিঙ্ক বন্ধ আছে।')+' পারমিশন চালু করে আবার খুলুন।</p>')+
        '<a class="permission-action" href="'+loginPath+'">লগইন পেজ খুলুন</a></section>';
    }
    if(url.searchParams.has('device')&&!device?.enabled)return send(response,404,render('<p>সক্রিয় অফিসারের লগইন QR পাওয়া যায়নি।</p><p><a href="'+officerPermissionsPath+'">অফিসার তালিকায় ফিরুন</a></p>'));
    return send(response,200,officerPanel({...panel,accountId:session.accountId,edit:url.searchParams.get('edit'),manage:url.searchParams.get('manage'),add:url.searchParams.has('add'),aux,permissionsSaved:url.searchParams.get('saved')==='1',temporaryNotice:pendingTemporaryNotice(session,url.searchParams.get('temporary'))}));
  }
  if (!isFormPost(request)) return officerPanelError(session, response, 403, 'অনুমোদন যাচাই করা যায়নি।');
  // Body first, slot second (see login): slow bodies hold no global slot.
  const fields = await readForm(request, 4096, formReadDeadlineMs);
  if (!fields) {
    return request.formTimedOut
      ? officerPanelError(session, response, 408, formSlowMessage)
      : officerPanelError(session, response, 413, 'ফর্মের তথ্য অনেক বড়।');
  }
  if (!(await acquireCheckSlot())) return officerPanelError(session, response, 429, 'একটু পরে আবার চেষ্টা করুন।');
  try {
    if (fields.has('account_action')) {
      const action=fields.get('account_action'), target=fields.get('account_target');
      if (action==='clear_temporary') {
        delete session.pendingTemporary;
        return redirect(response, officerPermissionsPath);
      }
      if (!['reset_password','disable','enable','delete'].includes(action) || !validRecordId(target)) {
        return officerPanelError(session,response,400,'সঠিক অফিসার ও কাজ বেছে নিন।',{edit:target});
      }
      if (target===session.accountId) {
        return officerPanelError(session,response,400,'নিজের অ্যাকাউন্টে এই কাজ করা যাবে না — অ্যাডমিন নিজেকে বন্ধ করে ফেলতে পারবেন না।');
      }
      if (fields.get('confirm')!=='yes') {
        return officerPanelError(session,response,400,'কাজটি নিশ্চিত করে আবার চেষ্টা করুন।',{edit:target});
      }
      const existing=await query('SELECT s.username,s.enabled FROM vidyanidhi.staff_accounts s WHERE s.society_id='+singleSociety+
        ' AND s.id='+target+" AND s.role IN ('manager','credit_officer') AND EXISTS(SELECT 1 FROM vidyanidhi.staff_accounts a WHERE a.id="+
        session.accountId+" AND a.society_id=s.society_id AND a.role='admin' AND a.enabled AND NOT a.password_change_required);");
      if (!existing) return officerPanelError(session,response,404,'অফিসার পাওয়া যায়নি।');
      const [targetEmail,targetEnabled]=existing.split('|');
      if (action==='delete') {
        if(targetEnabled==='t')return officerPanelError(session,response,409,'আগে অফিসার অ্যাকাউন্ট নিষ্ক্রিয় করুন।',{manage:target});
        if(fields.get('confirm_email')?.trim().toLowerCase()!==targetEmail)
          return officerPanelError(session,response,400,'অফিসারের ইমেইল মেলেনি।',{manage:target});
        const problem=await verifyControlPin(request,session,fields);
        if(problem)return officerPanelError(session,response,403,problem,{manage:target});
        try {
          const deleted=await query('SELECT vidyanidhi.delete_officer_account('+[singleSociety,session.accountId,target,sqlText(targetEmail)].join(',')+');');
          if(deleted==='t')return redirect(response,officerPermissionsPath);
          return officerPanelError(session,response,409,'অফিসারের অ্যাকাউন্ট বদলেছে। আবার দেখে চেষ্টা করুন।',{manage:target});
        } catch(error) {
          if(error.databaseCode==='42501')return send(response,403,render('<p>শুধু অ্যাডমিন অফিসার মুছতে পারবেন।</p>'));
          if(error.databaseCode!=='23503')throw error;
          return officerPanelError(session,response,409,'এই অফিসারের সঙ্গে সদস্য, হিসাব বা অডিট ইতিহাস যুক্ত আছে। অ্যাকাউন্ট নিষ্ক্রিয় অবস্থায় রাখুন।',{manage:target});
        }
      }
      if (action==='reset_password' && targetEnabled!=='t') {
        return officerPanelError(session,response,409,'নিষ্ক্রিয় অফিসারের পাসওয়ার্ড রিসেট করা যাবে না — আগে অ্যাকাউন্ট সক্রিয় করুন।',{edit:target});
      }
      if (action==='disable' && targetEnabled!=='t') {
        return officerPanelError(session,response,409,'অ্যাকাউন্ট আগেই নিষ্ক্রিয় আছে।',{edit:target});
      }
      if (action==='enable' && targetEnabled==='t') {
        return officerPanelError(session,response,409,'অ্যাকাউন্ট আগেই সক্রিয় আছে।',{edit:target});
      }
      if(action==='disable'){
        const replacement=fields.get('replacement');
        if(replacement&&!validRecordId(replacement))return officerPanelError(session,response,400,'সঠিক অফিসার বেছে নিন।');
        const problem=await verifyControlPin(request,session,fields);
        if(problem)return officerPanelError(session,response,403,problem,{manage:target});
        const retired=await query('SELECT vidyanidhi.retire_officer('+[singleSociety,session.accountId,target,replacement||'NULL'].join(',')+')');
        if(retired!=='t')return officerPanelError(session,response,409,'সদস্য থাকলে নতুন অফিসার বাছুন এবং বাকি রসিদ পোস্ট করুন।',{manage:target});
        return redirect(response,officerPermissionsPath);
      }
      const temporary=action==='reset_password' ? randomBytes(20).toString('base64url') : '';
      const assignment=action==='reset_password'
        ? 'password_hash='+sqlText(await hashPassword(temporary))+',password_change_required=true,pin_hash=NULL,pin_locked_until=NULL,pin_failed_attempts=0'
        : 'enabled='+(action==='enable');
      const eventType={reset_password:'officer_password_reset',disable:'officer_disabled',enable:'officer_enabled'}[action];
      // One statement: account change + audit event + (for reset/disable)
      // revoking the officer's live sessions, so the old password/session
      // stops working immediately. The admin can never target themselves.
      const saved=await query(
        'WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
        " AND role='admin' AND enabled AND NOT password_change_required AND society_id="+singleSociety+' FOR SHARE), '+
        'updated AS (UPDATE vidyanidhi.staff_accounts s SET '+assignment+' FROM actor WHERE s.society_id=actor.society_id AND s.id='+target+
        " AND s.role IN ('manager','credit_officer') AND s.enabled="+(action!=='enable')+" AND s.id<>"+session.accountId+' RETURNING s.id,s.society_id), '+
        'audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,'+session.accountId+','+
        sqlText(eventType)+',id::text FROM updated RETURNING id)'+
        (action==='enable' ? ' SELECT id::text FROM updated;' :
          ', revoked AS (DELETE FROM vidyanidhi.staff_sessions WHERE staff_id IN (SELECT id FROM updated) RETURNING staff_id) SELECT id::text FROM updated;'));
      if (!saved) return officerPanelError(session,response,403,'অ্যাকাউন্টের কাজটি সংরক্ষণ করা যায়নি।',{edit:target});
      if (action==='reset_password') {
        session.pendingTemporary={kind:'reset',id:target,email:targetEmail,password:temporary,expiresAt:Date.now()+10*60*1000};
        return redirect(response, officerPermissionsPath+'?temporary='+target+'#temporary-password-panel');
      }
      return redirect(response, officerPermissionsPath+'?manage='+target+'#permission-extra');
    }
    if(fields.get('permission_scope')==='staff'||fields.has('registration_manager')||fields.has('collection_manager')||fields.has('assignment_manager'))
      return officerPanelError(session,response,403,'অফিসারের অনুমতি প্যানেল থেকে PIN দিয়ে পরিবর্তন করুন।');
    if(fields.has('permission_batch')) {
      const target=fields.get('permission_batch'), role=fields.get('permission_role');
      if (!validRecordId(target) || !['manager','credit_officer'].includes(role)) return officerPanelError(session,response,400,'সঠিক অফিসার বেছে নিন।');
      const keys=role==='manager'?[...primaryStaffPermissions,...managerStaffPermissions]:primaryStaffPermissions;
      if (keys.some(key=>fields.getAll('previous_'+key).length!==1 || !['0','1'].includes(fields.get('previous_'+key)) || fields.getAll('permission_'+key).length>1 || (fields.has('permission_'+key)&&fields.get('permission_'+key)!=='1')) || (role==='credit_officer'&&managerStaffPermissions.some(key=>fields.has('permission_'+key)||fields.has('previous_'+key)))) {
        return officerPanelError(session,response,400,'সঠিক অনুমতি বেছে নিন।',{edit:target});
      }

      const version=fields.get('version');
      const grants=Object.keys(permissionLabels);
      if(!validRecordId(version)||grants.some(key=>!['0','1'].includes(fields.get('previous_'+key)) || fields.getAll('permission_'+key).length>1 || (fields.has('permission_'+key)&&fields.get('permission_'+key)!=='1')))
        return officerPanelError(session,response,400,'অনুমতির ফর্ম আবার খুলুন।',{edit:target});
      const me=session.accountId, scope=enabledPinAccount+" AND role='admin'";
      const [password,stored,locked]=(await query('SELECT password_hash,pin_hash,pin_locked_until>now() FROM vidyanidhi.staff_accounts WHERE '+scope+' AND id='+me)).split('|');
      if(!stored||locked==='t')return officerPanelError(session,response,403,locked==='t'?pinLocked:'আগে নিজের PIN সেট করুন।',{edit:target});
      const checked=await checkStaffPin(request,me,readPin(fields),stored,password,'',scope);
      if(checked.error)return officerPanelError(session,response,403,checked.error,{edit:target});
      const requested=grants.filter(key=>fields.has('permission_'+key));
      const saved=await query("SELECT vidyanidhi.apply_permission_form("+[singleSociety,me,target,sqlText(role),version,sqlText(session.tokenHash),sqlText(checked.hash),sqlText(JSON.stringify(requested))+"::jsonb",fields.has('permission_desktop'),fields.has('permission_photo'),fields.has('permission_assign')].join(',')+")");
      if(saved!=='t')return officerPanelError(session,response,409,'অনুমতি বদলে গেছে বা অফিসার পাওয়া যায়নি। আবার দেখে সংরক্ষণ করুন।',{edit:target});
      if(pendingTemporaryNotice(session,target)?.kind==='created')return redirect(response,officerPermissionsPath+'?temporary='+target+'#temporary-password-panel');
      return redirect(response,officerPermissionsPath+'?edit='+target+'&saved=1#permission-editor');
    }
    if(fields.has('permission_scope')) {
      const scope=fields.get('permission_scope'), kind=fields.get('permission_kind'), target=fields.get('target');
      if (scope==='office') {
        const status=await saveOfficeSettings(session,fields);
        if(status===200)return redirect(response,adminSettingsPath+'&saved=1#office-configuration');
        return send(response,status,render('<p>সেটিংস সংরক্ষণ করা যায়নি।</p><p><a href="'+adminSettingsPath+'">কনফিগারেশনে ফিরুন</a></p>'));
      }
      const allowed=fields.get('allowed');
      const staffColumns=staffPermissionFields;
      const actor='WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
        " AND role='admin' AND enabled AND NOT password_change_required AND society_id="+singleSociety+' FOR SHARE) ';
      let update='';
      if(scope==='staff' && validRecordId(target) && Object.hasOwn(staffColumns,kind) && ['0','1'].includes(allowed)) {
        const managerOnly=['collection','register','assign'].includes(kind);
        update='updated AS (UPDATE vidyanidhi.staff_accounts s SET '+staffColumns[kind]+'='+(allowed==='1')+
          ' FROM actor WHERE s.society_id=actor.society_id AND s.id='+target+
          (managerOnly?" AND s.role='manager'":" AND s.role IN ('manager','credit_officer')")+' RETURNING s.id,s.society_id), '+
          'audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,'+session.accountId+',\'permission_changed\',id::text||\':'+kind+':'+allowed+'\' FROM updated RETURNING id) SELECT id FROM updated;';
      }
      if(!update)return officerPanelError(session,response,400,'সঠিক অনুমতি বা ঋণের সীমা দিন।',{edit:target});
      const saved=await query(actor+update);
      if(!saved)return officerPanelError(session,response,403,'সেটিংস সংরক্ষণ করা যায়নি।',{edit:target});
      return redirect(response,officerPermissionsPath+'?edit='+target+'#permission-editor');
    }
    if (fields.has('assignment_manager') || fields.has('scope_officer')) {
      const settingPermission = fields.has('assignment_manager');
      const target = fields.get(settingPermission ? 'assignment_manager' : 'scope_officer');
      const value = fields.get(settingPermission ? 'assignment_allowed' : 'scope_manager');
      if (!validRecordId(target) || !(settingPermission ? ['0','1'].includes(value) : value === '' || validRecordId(value))) {
        return officerPanelError(session, response, 400, 'সঠিক অফিসার ও ম্যানেজার বেছে নিন।', {edit:target});
      }
      const update = settingPermission ? 'can_manage_assignments=' + (value === '1') : 'supervising_manager_id=' + (value || 'NULL');
      const managerCheck = !settingPermission && value ? " AND EXISTS (SELECT 1 FROM vidyanidhi.staff_accounts m WHERE m.id=" + value +
        " AND m.society_id=actor.society_id AND m.role='manager' AND m.enabled)" : '';
      const auditTarget = target + (settingPermission ? ':assign:' + value : ':supervising_manager:' + (value || 'none'));
      const saved = await query(
        'WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id=' + session.accountId +
        " AND role='admin' AND enabled AND NOT password_change_required AND society_id=" + singleSociety + ' FOR SHARE), ' +
        'updated AS (UPDATE vidyanidhi.staff_accounts AS staff SET ' + update + ' FROM actor WHERE staff.society_id=actor.society_id AND staff.id=' +
        target + ' AND staff.role=' + sqlText(settingPermission ? 'manager' : 'credit_officer') + managerCheck + ' RETURNING staff.id,staff.society_id), ' +
        "audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id," + session.accountId + ",'permission_changed'," + 'sqlText(auditTarget) FROM updated RETURNING id) SELECT id FROM updated;'
      );
      if (!saved) return officerPanelError(session, response, 403, 'বরাদ্দের সেটিংস সংরক্ষণ করা যায়নি।', {manage:target});
      return redirect(response, officerPermissionsPath+'?manage='+target+'#permission-extra');
    }
    if(fields.has('member_permission_staff')) return send(response,403,render('<p>শুধু অ্যাডমিন সদস্য সম্পাদনা ও মুছতে পারবেন।</p>'));
    if (fields.has('registration_manager') || fields.has('collection_manager')) {
      const collection = fields.has('collection_manager');
      const manager = fields.get(collection?'collection_manager':'registration_manager');
      const allowed = fields.get(collection?'collection_allowed':'registration_allowed');
      if (!validRecordId(manager) || !['0','1'].includes(allowed)) return officerPanelError(session, response, 400, 'সঠিক ম্যানেজার ও অনুমতি বেছে নিন।', {edit:manager});
      const saved = await query(
        'WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id=' + session.accountId +
        " AND role='admin' AND enabled AND NOT password_change_required AND society_id=" + singleSociety + ' FOR SHARE), ' +
        'updated AS (UPDATE vidyanidhi.staff_accounts AS manager SET ' + (collection?'can_collect_members':'can_register_members') + '=' + (allowed === '1') +
        " FROM actor WHERE manager.society_id=actor.society_id AND manager.role='manager' AND manager.id=" + manager + ' RETURNING manager.id,manager.society_id), ' +
        "audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id," + session.accountId + ",'permission_changed'," + "sqlText(manager+':'+(collection?'collection':'register')+':'+allowed) FROM updated RETURNING id) SELECT id FROM updated;"
      );
      if (!saved) return officerPanelError(session, response, 403, 'অনুমতি পরিবর্তন করা যায়নি।', {edit:manager});
      return redirect(response, '/admin/officers');
    }
    const email = fields.get('email')?.trim().toLowerCase();
    const role = fields.get('role');
    const name=memberContactText(fields.get('display_name'),100);
    const draft={email:email?.slice(0,254),role,name:fields.get('display_name')?.slice(0,100)};
    const accountId=session.accountId;
    if (!name || !validEmail(email) || !Object.hasOwn(assignableRoles, role)) {
      draft.errors={name:!name?'পূর্ণ নাম লিখুন।':'',email:!validEmail(email)?'সঠিক অফিস ইমেইল লিখুন।':''};
      return officerPanelError(session, response, 400, 'পূর্ণ নাম, সঠিক ইমেইল ও পদবি দিন।', {add:true,draft});
    }
    const temporary = randomBytes(20).toString('base64url');
    const hash = await hashPassword(temporary);

    // Validate the creating administrator again within the write and lock that account for the statement.
    const outcome = await query(
      "WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id = " + session.accountId +
      " AND enabled AND role = 'admin' AND NOT password_change_required AND society_id = " + singleSociety + " FOR SHARE), " +
      "created AS (INSERT INTO vidyanidhi.staff_accounts(society_id, username, role, display_name, password_hash, enabled, password_change_required) " +
      "SELECT society_id, "+sqlText(email)+","+sqlText(role)+","+sqlText(name)+","+sqlText(hash)+", true, true FROM actor " +
      "ON CONFLICT (society_id, username) DO NOTHING RETURNING id,society_id), " +
      "audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,"+session.accountId+",'officer_created',id::text FROM created RETURNING id) " +
      "SELECT CASE WHEN EXISTS(SELECT 1 FROM created) THEN (SELECT id::text FROM created) " +
    "WHEN EXISTS(SELECT 1 FROM actor) THEN 'duplicate' ELSE 'forbidden' END;"
    );
    if (outcome === 'forbidden') return send(response, 403, render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
    if (outcome === 'duplicate') {
      draft.errors={email:'এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে।'};
      return officerPanelError(session,response,409,draft.errors.email,{add:true,draft});
    }
    if(!validRecordId(outcome))throw Error('Officer creation did not return an ID');
    session.pendingTemporary={kind:'created',id:outcome,email,password:temporary,expiresAt:Date.now()+10*60*1000};
    return redirect(response, officerPermissionsPath+'?edit='+outcome+'#permission-editor');
  } finally {
    releaseCheckSlot();
  }
}


function sqlText(value) {
  return "convert_from(decode('" + Buffer.from(value).toString('base64') + "','base64'),'UTF8')";
}

const memberStatuses = {active:'সক্রিয়',inactive:'নিষ্ক্রিয়',suspended:'স্থগিত',closed:'সদস্যপদ বন্ধ'};
const requiredMemberProfileGroups = [
  ['নিবন্ধনের তথ্য',['birth_on','joined_on','current_address','permanent_address']],
  ['যোগাযোগ ও নমিনির তথ্য',['mobile','nominee_name','nominee_relationship','nominee_mobile']],
];

// Owner rule: NID is optional — missing NID alone never makes a profile
// incomplete. Only the required groups below count, in SQL and profile alike.
function memberMissingGroups(member) {
  return requiredMemberProfileGroups
    .filter(([,fields])=>fields.some(field=>!member[field])).map(([label])=>label);
}

const memberIncompleteSql = '('+requiredMemberProfileGroups.flatMap(([,fields])=>fields)
  .map(field=>"coalesce(m."+field+"::text,'')=''").join(' OR ')+')';

function memberStatusBadge(status) {
  const label = memberStatuses[status];
  if (!label) return '';
  return '<span class="member-status' + (status === 'active' ? ' member-status-active' : '') +
    '">' + escapeHtml(label) + '</span>';
}

function memberPage(rows, term, canCreate, error = '', page = 1, canCollect = false, role = canCreate ? 'admin' : canCollect ? 'credit_officer' : 'manager', canAssign = role === 'admin', mine = false, draft = new URLSearchParams(), unassigned = false, incomplete = false, former = false, registrationNotice = '', officerFilter = '', officerOptions = [], errors = {}) {
  const visibleRows = rows.slice(0,50);
  const money = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const totalMembers=Number(rows[0]?.total_count||0);
  const list = visibleRows.map(row => {
    const id=escapeHtml(row.id);
    const photo=row.has_photo?'<img class="directory-photo" loading="lazy" decoding="async" src="/members/photo?id='+id+'" alt="" width="42" height="42">':'<span class="directory-photo" aria-hidden="true">'+escapeHtml(new Intl.Segmenter('bn').segment(row.full_name)[Symbol.iterator]().next().value?.segment??'')+'</span>';
    const cycles=Number(row.loan_cycles)||0;
    const cycleLabel=cycles?new Intl.NumberFormat('bn-BD').format(cycles)+'তম ঋণ'+(row.active_loan?' · চলমান':' · পরিশোধিত'):'ঋণ নেই';
    const assigned=row.officer_name?escapeHtml(row.officer_name):'বরাদ্দ হয়নি';
    return '<tr><td data-label="সদস্য"><div class="directory-person">'+photo+'<div><a href="/members/profile?id='+id+'">'+escapeHtml(row.full_name)+'</a><small>ID: '+escapeHtml(row.member_number)+'</small></div></div></td>'+
      '<td data-label="দায়িত্বপ্রাপ্ত অফিসার"><span class="directory-muted">'+assigned+'</span></td>'+
      '<td data-label="ঋণ চক্র"><span class="directory-pill">'+cycleLabel+'</span></td>'+
      '<td class="amount" data-label="সঞ্চয় স্থিতি">৳'+money.format(Number(row.savings_balance)||0)+'</td>'+
      '<td data-label="অবস্থা">'+memberStatusBadge(row.status)+'</td><td data-label="কাজ"><div class="directory-row-actions">'+
      (canCollect?'<a href="/members/collection?id='+id+'">আদায়</a>':'')+
      '<a href="/members/profile?id='+id+'">প্রোফাইল</a>'+(canAssign && row.status==='active'?'<a href="/members/assignment?id='+id+'">দায়িত্ব</a>':'')+
      (row.status==='active' && (role==='admin' || role==='credit_officer') && workspaceLinkAllowed(role,'/loans/new')?(row.fee_pending?'<span>ভর্তি ফি বাকি</span>':'<a href="/loans/new?id='+id+'">ঋণ আবেদন</a>'):'')+'</div></td></tr>';
  }).join('');
  const draftValue=(name,fallback='')=>escapeHtml(draft.get(name)??fallback);
  const nidDocument=draft.get('nid_document');
  const feedback=Object.fromEntries(Object.entries({nid:'member-nid',name:'member-name',number:'member-number',mobile:'member-mobile',nominee_mobile:'nominee-mobile'}).map(([field,id])=>[field,fieldError(id,errors[field])]));
  const assignable = (canAssign ? officerOptions : []).filter(item =>
    !item.password_change_required &&
    (role === 'admin' ? ['manager','credit_officer'].includes(item.role)
      : role === 'manager' && item.role === 'credit_officer'));
  const officerField =
    (assignable.length
      ? '<div><label for="member-officer-assign">আদায়ের অফিসার (ঐচ্ছিক)</label>' +
        '<select id="member-officer-assign" name="officer_id"><option value="">এখন বরাদ্দ নয় — পরে বরাদ্দ করুন</option>' +
        assignable.map(item => '<option value="' + escapeHtml(item.id) + '"' +
          (draft.get('officer_id') === String(item.id) ? ' selected' : '') + '>' +
          escapeHtml(item.display_name || item.username) + ' · ' + officeRoles[item.role] + '</option>').join('') +
        '</select></div><p class="member-meta member-field-wide">অফিসার বেছে দিলে সদস্য তৈরির সঙ্গেই বরাদ্দ হবে; না বাছলে পরে দ্রুত বরাদ্দ থেকে দেওয়া যাবে।</p>'
      : '<p class="member-meta member-field-wide">' + (canAssign
          ? 'বরাদ্দ দেওয়ার মতো সক্রিয় অফিসার এখন নেই — সদস্য তৈরি করে পরে বরাদ্দ করুন।'
          : 'বরাদ্দের অনুমতি আপনার নেই — সদস্য তৈরি হলে অ্যাডমিন বা অনুমতিপ্রাপ্ত ম্যানেজার বরাদ্দ করবেন।') + '</p>');
  const registrationView = canCreate && Boolean(error || registrationNotice);
  const createForm = canCreate ? '<div class="member-registration-layout"><ol class="member-steps"><li class="current">পরিচয়</li><li>যোগাযোগ ও ঠিকানা</li><li>NID (ঐচ্ছিক)</li><li>নমিনি ও অফিসার</li><li>ভর্তি ফি</li></ol><form class="member-registration" data-stepped action="/members" method="post">'+(nidDocument?'<input type="hidden" name="nid_document" value="'+escapeHtml(nidDocument)+'"><p role="status">NID-এর দুই পাশ যুক্ত আছে। সদস্য সংরক্ষণ করলে ছবিও নথিতে থাকবে।</p>':'')+'<fieldset data-step><legend>সদস্যের পরিচয়</legend><div class="member-fields">' +
    '<div><label for="member-number">সদস্য নম্বর</label><input id="member-number" name="number" maxlength="32" value="'+draftValue('number')+'" required'+feedback.number.attributes+'>'+feedback.number.text + '</div>' +
    '<div><label for="member-name">পূর্ণ নাম</label><input id="member-name" name="name" maxlength="100" value="'+draftValue('name')+'" required'+feedback.name.attributes+'>'+feedback.name.text + '</div>' +
    '<div><label for="member-guardian">পিতা/স্বামীর নাম</label><input id="member-guardian" name="guardian_name" maxlength="120" value="'+draftValue('guardian_name')+'"></div>' +
    '<div><label for="member-birth">জন্মতারিখ</label><input id="member-birth" name="birth_on" type="date" value="'+draftValue('birth_on')+'" required></div>' +
    '<div><label for="member-joined">যোগদানের তারিখ</label><input id="member-joined" name="joined_on" type="date" value="'+draftValue('joined_on',localReportDate.format(new Date()))+'" required></div></div></fieldset>' +
    '<fieldset data-step><legend>যোগাযোগ ও ঠিকানা</legend><div class="member-fields">' +
    '<div><label for="member-mobile">সদস্যের নিজের সচল মোবাইল</label><input id="member-mobile" name="mobile" type="tel" value="'+draftValue('mobile')+'" inputmode="tel" maxlength="20" required'+feedback.mobile.attributes+'>'+feedback.mobile.text + '</div>' +
    '<div><label for="member-area">এলাকা (ঐচ্ছিক)</label><input id="member-area" name="area" maxlength="80" value="'+draftValue('area')+'"></div>'+
    '<div class="member-field-wide"><label for="member-address">বর্তমান ঠিকানা</label><input id="member-address" name="current_address" maxlength="180" value="'+draftValue('current_address')+'" required></div>' +
    '<div class="member-field-wide"><label for="member-permanent">স্থায়ী ঠিকানা</label><label class="member-same-address" data-same-address hidden><input type="checkbox">বর্তমান ঠিকানার মতোই</label>' +
    '<input id="member-permanent" name="permanent_address" maxlength="180" value="'+draftValue('permanent_address')+'" required></div>' +
    '</div></fieldset><fieldset data-step><legend>NID (ঐচ্ছিক)</legend><div class="member-fields">' +
    '<div class="member-field-wide"><p class="member-meta">NID এখন না থাকলে পরে প্রোফাইল থেকে যোগ করা যাবে।</p><label for="member-nid">NID নম্বর (ঐচ্ছিক)</label><input id="member-nid" name="nid" placeholder="১০, ১৩ বা ১৭ অঙ্ক" inputmode="numeric" maxlength="17" value="'+draftValue('nid')+'"'+feedback.nid.attributes+'>'+feedback.nid.text+'</div>'+
    '</div>'+(nidDocument?'':'<button class="profile-link" type="button" data-step-skip-nid hidden>এখন নয়, পরে দেব</button>')+
    '<p><span class="photo-desktop-label">ফোন থেকে ছবি যুক্ত করতে <a href="/members/nid">QR দিয়ে শুরু করুন</a>। সদস্য সংরক্ষণের পরেও প্রোফাইল থেকে QR খোলা যাবে।</span><span class="photo-mobile-label"><a href="/members/nid">ক্যামেরা দিয়ে NID তুলুন</a>। সদস্য সংরক্ষণের পরেও প্রোফাইল থেকে ছবি তোলা যাবে।</span></p>' +
    '</fieldset><fieldset data-step><legend>নমিনি ও আদায়ের অফিসার</legend><div class="member-fields"><div><label for="nominee-name">নমিনির পূর্ণ নাম</label><input id="nominee-name" name="nominee_name" maxlength="100" value="'+draftValue('nominee_name')+'" required></div>' +
    '<div><label for="nominee-relationship">সদস্যের সঙ্গে নমিনির সম্পর্ক</label><input id="nominee-relationship" name="nominee_relationship" maxlength="60" value="'+draftValue('nominee_relationship')+'" required></div>' +
    '<div><label for="nominee-mobile">নমিনির মোবাইল</label><input id="nominee-mobile" name="nominee_mobile" type="tel" value="'+draftValue('nominee_mobile')+'" inputmode="tel" maxlength="20" required'+feedback.nominee_mobile.attributes+'>'+feedback.nominee_mobile.text+'</div>' +
    officerField + '</div></fieldset><fieldset data-step><legend>ভর্তি ফি</legend><label><input type="radio" name="admission_payment" value="later" checked> পরে নেব</label><label><input type="radio" name="admission_payment" value="now"> এখনই নগদে নিলাম</label></fieldset><button type="submit">সদস্য যোগ করুন</button></form></div>' : '';
  if(registrationView)return renderWorkspace('নতুন সদস্য','members',role,
    '<section class="member-registration-panel">' +
    (error?'<p role="alert">'+error+'</p>':'') +
    (registrationNotice?'<p role="status">'+registrationNotice+'</p>':'') + createForm +
    '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p></section>');
  const filterParams = (showUnassigned,showIncomplete) => ({
    q:term,...(former?{former:'1'}:{}),...(mine?{mine:'1'}:{}),...(showUnassigned?{unassigned:'1'}:{}),...(showIncomplete?{incomplete:'1'}:{}),...(officerFilter?{officer:officerFilter}:{}),
  });
  const filterUrl = (showUnassigned,showIncomplete) =>
    '/members?'+escapeHtml(new URLSearchParams(filterParams(showUnassigned,showIncomplete)));
  const filters = role==='admin'?'<nav class="member-list-pagination" aria-label="সদস্য তালিকার ফিল্টার">'+
    '<a class="profile-link'+(unassigned?' filter-active':'')+'" href="'+filterUrl(!unassigned,incomplete)+'">'+(unassigned?'বরাদ্দ ফিল্টার সরান':'বরাদ্দ হয়নি')+'</a>'+
    '<a class="profile-link'+(incomplete?' filter-active':'')+'" href="'+filterUrl(unassigned,!incomplete)+'">'+(incomplete?'তথ্য ফিল্টার সরান':'তথ্য বাকি')+'</a>'+
    '<a class="profile-link" href="/members'+(former?'':'?former=1')+'">'+(former?'সক্রিয় সদস্য':'নিষ্ক্রিয়, স্থগিত ও বন্ধ সদস্য')+'</a></nav>':role === 'manager' ? '<p><a class="profile-link" href="'+(mine?'/members':'/members?mine=1')+'">'+
    (mine?'সব সদস্য দেখুন':'আমার বরাদ্দকৃত সদস্য দেখুন')+'</a></p>' : '';
  const pageLink = value => escapeHtml(new URLSearchParams({...filterParams(unassigned,incomplete),page:String(value)}));
  return renderWorkspace(former?'নিষ্ক্রিয়, স্থগিত ও বন্ধ সদস্য':incomplete?'তথ্য বাকি এমন সদস্য':unassigned?'বরাদ্দ হয়নি এমন সদস্য':mine?'আমার বরাদ্দকৃত সদস্য':canCollect?'আমার সদস্য':'সদস্য তালিকা','members',role,
    (error ? '<p role="alert">' + error + '</p>' : '') +
    (registrationNotice?'<p role="status">'+registrationNotice+'</p>':'')+
     '<div class="member-directory-stats"><div><small>সদস্য তালিকার মোট</small><strong>'+new Intl.NumberFormat('bn-BD').format(totalMembers)+' জন</strong></div>'+((role==='admin'||role==='manager'?officerOptions:[]).map(item=>'<div><small>'+escapeHtml(item.display_name||item.username)+' · '+officeRoles[item.role]+'</small><strong>'+new Intl.NumberFormat('bn-BD').format(Number(item.member_count)||0)+' জন সদস্য</strong></div>').join(''))+'</div>'+
     (canCreate?'<section class="member-qr-promo"><div><h3>মোবাইল দিয়ে সদস্যের ছবি ও NID</h3><p><span class="photo-desktop-label">QR স্ক্যান করে ছবি তুলুন অথবা NID-এর দুই পাশ যুক্ত করুন।</span><span class="photo-mobile-label">সরাসরি ক্যামেরা দিয়ে NID-এর দুই পাশ তুলুন।</span></p></div>'+photoQrButton('nid','')+'</section>':'')+
    '<div class="member-directory-tools"><form class="member-list-search" action="/members" method="get">'+
    (mine?'<input type="hidden" name="mine" value="1">':'')+(unassigned?'<input type="hidden" name="unassigned" value="1">':'')+
    (incomplete?'<input type="hidden" name="incomplete" value="1">':'')+(former?'<input type="hidden" name="former" value="1">':'')+'<label for="member-search">নাম বা সদস্য নম্বর খুঁজুন</label>'+
    '<input type="search" id="member-search" name="q" value="'+escapeHtml(term)+'" maxlength="100">'+
    ((role==='admin'||role==='manager')?'<label class="officer-filter-label" for="member-officer">অফিসারভিত্তিক</label><select id="member-officer" name="officer"><option value="">অফিসার: সবাই</option>'+officerOptions.map(item=>'<option value="'+escapeHtml(item.id)+'"'+(item.id===officerFilter?' selected':'')+'>'+escapeHtml(item.display_name||item.username)+' · '+officeRoles[item.role]+'</option>').join('')+'</select>':'')+
    '<button type="submit">অনুসন্ধান</button></form>'+filters+'</div>'+
    (canCreate || role==='admin'?'<div class="member-list-tools">'+
      (createForm?'<details><summary>নতুন সদস্য যোগ করুন</summary>'+createForm+'</details>':'')+
      (canCreate?'<a href="/members/nid">NID ছবি দিয়ে শুরু</a>':'')+
      (role==='admin'?'<a href="/members/import">পুরোনো সদস্য যোগ করুন</a>':'')+'</div>':'')+
    '<section class="member-directory-results" aria-labelledby="member-results-heading"><h2 id="member-results-heading">সদস্য নিবন্ধন তালিকা</h2>'+
    (list?'<p>এই পৃষ্ঠায় '+new Intl.NumberFormat('bn-BD').format(visibleRows.length)+' জন সদস্য</p><div class="directory-table-wrap"><table class="directory-table"><thead><tr><th scope="col">সদস্য</th><th scope="col">দায়িত্বপ্রাপ্ত অফিসার</th><th scope="col">ঋণ চক্র</th><th scope="col">সঞ্চয় স্থিতি</th><th scope="col">অবস্থা</th><th scope="col">কাজ</th></tr></thead><tbody>'+list+'</tbody></table></div>':'<p>কোনো সদস্য পাওয়া যায়নি।</p>')+
    (page>1 || rows.length>50?'<nav class="member-list-pagination" aria-label="সদস্য তালিকার পৃষ্ঠা">'+
      (page>1?'<a href="/members?'+pageLink(page-1)+'">আগের পৃষ্ঠা</a>':'')+
      (rows.length>50?'<a href="/members?'+pageLink(page+1)+'">পরবর্তী পৃষ্ঠা</a>':'')+'</nav>':'')+'</section>');

}

function legacyMemberImportRows(input) {
  const rows=[];
  const numbers=new Set();
  for (const [index,line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const cells=line.split('\t').map(value=>value.trim().normalize('NFC'));
    const [number,name]=cells.length===1?['',cells[0]]:cells;
    if (cells.length>2 || !name || name.length>100 || /[\u0000-\u001f\u007f-\u009f]/u.test(name) ||
      (cells.length===2 && (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u.test(number) || numbers.has(number)))) return {error:index+1};
    if (number) numbers.add(number);
    rows.push({number,name});
  }
  return {rows};
}

async function importMemberNames(request, response) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (access.role !== 'admin') return send(response, 403, render('<p>শুধু অ্যাডমিন তালিকা যোগ করতে পারবেন।</p>'));
  const path = '/members/import';
  const page = (status, content) => send(response,status,renderWorkspace('পুরোনো সদস্যের নাম যোগ করুন','members',access.role,
    content + '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>'));
  const input = '<form method="post" action="' + path + '"><label for="legacy-names">পুরোনো সদস্যের তালিকা</label>' +
    '<textarea id="legacy-names" name="names" rows="8" maxlength="14000" required></textarea>' +
    '<p>Excel থেকে সদস্য নম্বর ও পূর্ণ নামের দুটি কলাম পেস্ট করুন। শুধু নাম দিলে নতুন নম্বর তৈরি হবে। একবারে সর্বোচ্চ ১০০ জন।</p>' +
    '<button type="submit">তালিকা যাচাই করুন</button></form>';
  if (request.method === 'GET') return page(200,input);
  if (!isFormPost(request)) return page(403,'<p>অনুমোদন যাচাই করা যায়নি।</p>');
  const form = await readForm(request,100000);
  if (!form) return page(413,'<p>তালিকাটি অনেক বড়।</p>' + input);
  if (form.has('batch')) {
    const batch = session.memberImport;
    if (!batch || batch.key !== form.get('batch')) return page(409,'<p>তালিকাটি আবার যাচাই করুন।</p>' + input);
    const rows = batch.rows.map((row,index) => ({name:row.name,number:row.number || 'OLD-' + batch.key + '-' + (index+1)}));
    const result = JSON.parse(await query([
      'WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE enabled AND NOT password_change_required AND id=' +
      session.accountId + " AND role='admin' AND society_id=" + singleSociety + ' FOR SHARE),',
      'inserted AS (INSERT INTO vidyanidhi.members(society_id,member_number,full_name)',
      'SELECT a.society_id, r.number, r.name FROM actor a CROSS JOIN jsonb_to_recordset(' +
      sqlText(JSON.stringify(rows)) + '::jsonb) AS r(name text, number text)',
      'ON CONFLICT (society_id,member_number) DO NOTHING RETURNING id)',
      "SELECT json_build_object('allowed',EXISTS(SELECT 1 FROM actor),'count',(SELECT count(*) FROM inserted));",
    ].join(' ')));
    if (!result.allowed) return page(403,'<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>');
    const skipped=rows.length-result.count;
    return page(200,'<p role="status">'+result.count+' জন সদস্য যোগ হয়েছে।'+
      (skipped?' '+skipped+'টি সদস্য নম্বর আগে থেকেই ছিল।':'')+'</p>');
  }
  const parsed=legacyMemberImportRows(form.get('names')??'');
  if (parsed.error) return page(400,'<p role="alert">'+parsed.error+' নম্বর সারিতে ভুল বা একই সদস্য নম্বর দ্বিতীয়বার আছে।</p>'+input);
  const rows=parsed.rows;
  if (!rows.length || rows.length>100) return page(400,'<p role="alert">একবারে ১ থেকে ১০০ জনের তথ্য দিন।</p>'+input);
  const names=rows.map(row=>row.name);
  const key = randomBytes(10).toString('hex');
  session.memberImport = {key,rows};
  const matches = JSON.parse(await query([
    "SELECT coalesce(json_agg(DISTINCT m.full_name), '[]'::json) FROM vidyanidhi.members m",
    'JOIN vidyanidhi.staff_accounts a USING (society_id) WHERE a.id=' + session.accountId,
    "AND a.enabled AND NOT a.password_change_required AND a.role='admin' AND m.society_id=" + singleSociety,
    'AND m.full_name IN (SELECT jsonb_array_elements_text(' + sqlText(JSON.stringify(names)) + '::jsonb));',
  ].join(' ')));
  const numbers=rows.filter(row=>row.number).map(row=>row.number);
  const existingNumbers=new Set(numbers.length?JSON.parse(await query(
    "SELECT coalesce(json_agg(m.member_number),'[]'::json) FROM vidyanidhi.members m WHERE m.society_id="+singleSociety+
    ' AND m.member_number IN (SELECT jsonb_array_elements_text('+sqlText(JSON.stringify(numbers))+'::jsonb));'
  )):[]);
  const seen = new Set();
  const existing = new Set(matches);
  const list = rows.map(({name,number}) => {
    const note = existingNumbers.has(number) ? ' · নম্বরটি আগে থেকেই আছে, এই সারি বাদ যাবে' : seen.has(name) ? ' · এই তালিকায় একই নাম আছে' : existing.has(name) ? ' · সদস্য তালিকায় একই নাম আছে' : '';
    seen.add(name);
    return '<li>' + (number ? '<bdi>'+escapeHtml(number)+'</bdi> · ' : '') + escapeHtml(name) + '<small>' + note + '</small></li>';
  }).join('');
  return page(200,'<p>' + names.length + 'টি নাম যাচাই করুন। একই নামের ব্যক্তি আলাদা সদস্য হতে পারেন।</p><ol>' + list +
    '</ol><form method="post" action="' + path + '"><input type="hidden" name="batch" value="' + key + '">' +
    '<button type="submit">যাচাই করা তালিকা যোগ করুন</button></form><p><a href="' + path + '">নতুন করে তালিকা দিন</a></p>');
}

const profileCurrency = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
const profileDate = new Intl.DateTimeFormat('bn-BD',{dateStyle:'medium',timeZone:'Asia/Dhaka'});
function memberDate(value) {
  return value ? profileDate.format(new Date(value+'T00:00:00Z')) : 'তথ্য বাকি';
}

async function memberLedger(scope, canSeeWithdrawals) {
  return JSON.parse(await query([
    'WITH member_scope AS (SELECT m.society_id,m.id AS member_id,a.id AS actor_id,a.role '+scope+'),',
    'accounts AS (SELECT s.* FROM member_scope ms JOIN vidyanidhi.savings_accounts s USING(society_id,member_id)),',
    'collections AS (SELECT c.id,c.recorded_at,c.entry_source,c.purpose,a.officer_id,o.role,coalesce(o.display_name,o.username) AS officer,',
    'j.id AS journal_id,j.posted_at,lp.application_id,lp.amount_bdt,',
    "(SELECT coalesce(sum(l.amount_bdt),0) FROM vidyanidhi.journal_lines l WHERE (l.society_id,l.journal_id)=(j.society_id,j.id) AND l.side='credit' AND l.account_code='member_savings_payable') AS savings,",
    '(SELECT count(*) FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(ms.society_id,ms.member_id) AND d.application_id<=lp.application_id) AS cycle_no,',
    "(ms.role IN ('admin','manager') OR a.officer_id=ms.actor_id) AS show_row",
    'FROM member_scope ms JOIN vidyanidhi.member_assignments a USING(society_id,member_id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id)',
    'JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(a.society_id,a.officer_id)',
    'LEFT JOIN vidyanidhi.journal_entries j ON (j.society_id,j.collection_id)=(c.society_id,c.id) AND j.posted_at IS NOT NULL',
    'LEFT JOIN vidyanidhi.loan_receipt_postings lp ON (lp.society_id,lp.collection_id)=(c.society_id,c.id)),',
    'events AS (SELECT opened_at AS event_at,0 AS event_order,id AS sort_id,opened_at AS displayed_at,NULL::text AS receipt,NULL::text AS voucher,',
    "NULL::text AS officer,NULL::text AS role,NULL::text AS entry_source,'opening' AS kind,0::bigint AS cycle_no,0::numeric AS installment,0::numeric AS savings,opening_bdt AS change,false AS show_row,true AS posted FROM accounts",
    'UNION ALL SELECT coalesce(posted_at,recorded_at),1,coalesce(journal_id,id),recorded_at,id::text,NULL,officer,role,entry_source,purpose,cycle_no,',
    "CASE WHEN purpose='regular' THEN coalesce(amount_bdt,0) ELSE 0 END,savings,savings,show_row,posted_at IS NOT NULL FROM collections",
    'UNION ALL SELECT j.posted_at,1,j.id,j.posted_at,NULL,j.id::text,coalesce(o.display_name,o.username),o.role,NULL,\'withdrawal\',0,0,-w.amount_bdt,-w.amount_bdt,',
    canSeeWithdrawals?'true,true':'false,true',
    'FROM accounts s JOIN vidyanidhi.savings_withdrawals w ON (w.society_id,w.account_id)=(s.society_id,s.id)',
    'JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(w.society_id,w.journal_id) AND j.posted_at IS NOT NULL',
    'JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(j.society_id,j.created_by)),',
    'balances AS (SELECT events.*,sum(change) OVER(ORDER BY event_at,event_order,sort_id,kind ROWS UNBOUNDED PRECEDING) AS balance FROM events)',
    "SELECT coalesce(json_agg(x ORDER BY displayed_at DESC,sort_id DESC),'[]'::json) FROM (SELECT * FROM balances WHERE show_row ORDER BY displayed_at DESC,sort_id DESC LIMIT 50) x;"
  ].join(' ')));
}

function memberLedgerTable(rows, money, compact = false) {
  if (compact) {
    const date = new Intl.DateTimeFormat('bn-BD',{day:'numeric',month:'long',timeZone:'Asia/Dhaka'});
    const lines = rows.slice(0,12).flatMap(row => {
      const receipt = row.receipt ? '/print/receipt?id='+escapeHtml(row.receipt) : '/print/voucher?id='+escapeHtml(row.voucher);
      const entries = [];
      if (!row.posted) entries.push(['হিসাবভুক্তির অপেক্ষায়','—']);
      else if (row.kind==='fund') entries.push(['আপৎকালীন তহবিল','—']);
      else {
        if (Number(row.installment)>0) entries.push(['কিস্তি',money(row.installment)]);
        if (Number(row.savings)!==0) entries.push([row.kind==='withdrawal'?'সঞ্চয় উত্তোলন':'সঞ্চয়',money(row.savings)]);
        if (!entries.length) entries.push(['সঞ্চয়',money(row.savings)]);
      }
      return entries.map(([label,amount])=>'<tr><td>'+escapeHtml(date.format(new Date(row.displayed_at)))+'</td><td>'+label+'</td><td>'+amount+'</td><td><a href="'+receipt+'">'+(row.receipt?'রসিদ':'ভাউচার')+'</a></td></tr>');
    }).join('');
    return '<section class="profile-summary-ledger" aria-label="সাম্প্রতিক লেনদেন">'+(lines?'<table><thead><tr><th>তারিখ</th><th>ধরন</th><th>টাকা</th><th>রসিদ</th></tr></thead><tbody>'+lines+'</tbody></table>':emptyState('▤','এখনও কোনো লেনদেন নেই।'))+'</section>';
  }

  const time = new Intl.DateTimeFormat('bn-BD',{dateStyle:'short',timeStyle:'short',timeZone:'Asia/Dhaka'});
  const headers = [['তারিখ ও সময়',''],['বিবরণ',''],['সংগ্রহকারী অফিসার',''],['কিস্তি আদায় (৳)',''],['সঞ্চয় জমা (৳)',''],['লেনদেন মাধ্যম',''],['সঞ্চয় স্থিতি',''],['রসিদ','']];
  const lines = rows.map(row => {
    const description = row.kind==='withdrawal'?'সঞ্চয় উত্তোলন':row.kind==='fund'?'আপৎকালীন তহবিল':!row.posted?'হিসাবভুক্তির অপেক্ষায়':
      (row.installment>0 ? loanOrdinal(row.cycle_no)+' ঋণের কিস্তি'+(row.savings>0?' ও সঞ্চয়':''):'সঞ্চয় জমা');
    const source = ({desktop:'ডেস্কটপ এন্ট্রি',mobile:'মোবাইল সিঙ্ক'}[row.entry_source]) || '—';
    const collector = (officeRoles[row.role] || '')+' '+row.officer;
    const receipt = row.receipt ? ['রসিদ','/print/receipt?id='+escapeHtml(row.receipt)] : ['ভাউচার','/print/voucher?id='+escapeHtml(row.voucher)];
    const cells = [escapeHtml(time.format(new Date(row.displayed_at))),description,escapeHtml(collector),
      row.posted?money(row.installment):'—',row.posted?money(row.savings):'—',
      '<span class="ledger-source'+(row.entry_source==='mobile'?' mobile':'')+'">'+source+'</span>',
      row.posted?money(row.balance):'—','<a class="collection-receipt" href="'+receipt[1]+'">▤ '+receipt[0]+'</a>'];
    return '<tr>'+cells.map((cell,i)=>'<td data-label="'+headers[i][0]+'">'+cell+'</td>').join('')+'</tr>';
  }).join('');
  return '<section class="directory-frame" aria-label="ঋণ ও সঞ্চয় লেনদেন লেজার"><div class="directory-table-wrap"><table class="directory-table ledger-table"><thead><tr>'+
    headers.map(([bn,en])=>'<th scope="col">'+bn+(en?'<small>'+en+'</small>':'')+'</th>').join('')+'</tr></thead><tbody>'+lines+
    '</tbody></table>'+(lines?'':emptyState('▤','এখনও কোনো লেনদেন নেই।'))+'</div></section>';
}

async function memberProfile(request,response,url) {
  const session = activeSession(request);
  if (!session) return redirect(response,'/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  const id = url.searchParams.get('id');
  if (!validRecordId(id)) return send(response,404,render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const path = '/members/profile?id=' + id;
  const photoPath = '/members/photo?id=' + id;
  const scope = [
    'FROM vidyanidhi.members m JOIN vidyanidhi.staff_accounts a ON a.society_id=m.society_id AND a.id=' + session.accountId,
    'WHERE m.id=' + id + ' AND m.society_id=' + singleSociety,
    "AND a.enabled AND NOT a.password_change_required AND (a.role IN ('admin','manager') OR (a.role='credit_officer' AND EXISTS",
    '(SELECT 1 FROM vidyanidhi.member_assignments x WHERE (x.society_id,x.member_id)=(m.society_id,m.id)',
    'AND x.officer_id=a.id AND x.released_at IS NULL)))',
  ].join(' ');
  const ownAssignment = 'EXISTS (SELECT 1 FROM vidyanidhi.member_assignments own WHERE (own.society_id,own.member_id)=(m.society_id,m.id) AND own.officer_id=a.id AND own.released_at IS NULL)';
  const managedMember = '((NOT EXISTS (SELECT 1 FROM vidyanidhi.member_assignments active WHERE (active.society_id,active.member_id)=(m.society_id,m.id) AND active.released_at IS NULL) AND m.registered_by=a.id) OR ' + ownAssignment + ')';
  const editPolicy=" AND a.role='admin'";
  if(url.pathname==='/members/delete'){
    if(!access.canDelete || !isFormPost(request)) return send(response,403,render('<p>স্থায়ীভাবে মুছার অনুমতি প্রয়োজন।</p>'));
    const fields=await readForm(request);
    const number=fields?.get('confirm_number')?.trim().normalize('NFC');
    const confirmed=memberContactText(fields?.get('confirm_name'),100);
    if(!number||number.length>32)return send(response,400,render('<p>সদস্য নম্বর লিখুন।</p>'));
    if(!confirmed)return send(response,400,render('<p>নাম লিখুন।</p>'));
    const problem=await verifyControlPin(request,session,fields);
    if(problem)return send(response,403,render('<p>'+escapeHtml(problem)+'</p>'));
    const match=await query('SELECT 1 FROM vidyanidhi.members WHERE society_id='+singleSociety+' AND id='+id+' AND full_name='+sqlText(confirmed)+' AND member_number='+sqlText(number));
    if(!match)return send(response,409,render('<p>নাম বা নম্বর মেলেনি।</p>'));
    try {
      const deleted=await query('SELECT vidyanidhi.delete_member_profile('+singleSociety+','+session.accountId+','+id+','+sqlText(number)+');');
      return deleted==='t'?redirect(response,'/members?deleted=1'):send(response,409,render('<p>নম্বর বা অনুমতি মিলেনি।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
    } catch(error){
      if(error.databaseCode==='42501')return send(response,403,render('<p>শুধু অ্যাডমিন সদস্য মুছতে পারবেন।</p>'));
      if(error.databaseCode!=='23503') throw error;
      return send(response,409,render('<p>এই সদস্যের হিসাব, ঋণ বা দায়িত্বের ইতিহাস আছে। সদস্যপদ বন্ধ করে রেকর্ড সংরক্ষণ করুন।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
    }
  }
  if(url.pathname==='/members/basic'){
    if(access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>সম্পাদনার অনুমতি প্রয়োজন।</p>'));
    const fields=await readForm(request);
    const name=memberContactText(fields?.get('name'),100);
    if(!fields||[...fields.keys()].some(k=>k!=='name')||fields.getAll('name').length!==1)return send(response,400,render('<p>শুধু নাম পরিবর্তন করা যায়।</p>'));
    if(!name)return send(response,400,render('<p>সঠিক নাম দিন।</p>'));
    try{
      const changed=await query('SET vidyanidhi.member_editor='+sqlText(String(session.accountId))+'; UPDATE vidyanidhi.members SET full_name='+sqlText(name)+
        ' WHERE (society_id,id) IN (SELECT m.society_id,m.id '+scope+editPolicy+' FOR SHARE OF a) RETURNING id;');
      return changed?redirect(response,path+'&basic_saved=1'):send(response,404,render('<p>সদস্য পাওয়া যায়নি বা অনুমতি বদলেছে।</p>'));
    }catch(error){
      if(error.databaseCode!=='23505') throw error;
      return send(response,409,render('<p>এই সদস্য নম্বরটি ব্যবহৃত হয়েছে।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
    }
  }
  if (url.pathname === '/members/status') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>শুধু অ্যাডমিন সদস্যের অবস্থা বদলাতে পারবেন।</p>'));
    const fields=await readForm(request);
    const next=fields?.get('status');
    if (!Object.hasOwn(memberStatuses,next)) return send(response,400,render('<p>সঠিক সদস্য অবস্থা বেছে নিন।</p>'));
    const changed=await query(
      'WITH actor AS MATERIALIZED (SELECT society_id,id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
      " AND society_id="+singleSociety+" AND role='admin' AND enabled AND NOT password_change_required FOR SHARE),"+
      ' prior AS MATERIALIZED (SELECT m.society_id,m.id,m.status,actor.id AS actor_id FROM vidyanidhi.members m JOIN actor USING (society_id) WHERE m.id='+id+(next==='closed'?" AND coalesce(("+memberLoanRemainingSql('m.society_id','m.id')+")::numeric,0)=0 AND ("+memberSavingsBalanceSql('m.society_id','m.id')+")::numeric=0 AND NOT EXISTS(SELECT 1 FROM vidyanidhi.term_deposit_contracts t WHERE t.society_id=m.society_id AND t.member_id=m.id AND NOT EXISTS(SELECT 1 FROM vidyanidhi.term_deposit_settlements z WHERE z.society_id=t.society_id AND z.contract_id=t.id))":"")+' FOR UPDATE OF m),'+
      ' changed AS (UPDATE vidyanidhi.members m SET status='+sqlText(next)+' FROM prior p WHERE (m.society_id,m.id)=(p.society_id,p.id) AND m.status<>'+sqlText(next)+
      ' RETURNING p.society_id,p.actor_id,p.id,p.status,m.status AS new_status),'+
      " audit AS (INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,actor_id,'member_status_changed',id||':'||status||':'||new_status FROM changed) "+
      'SELECT id FROM prior;');
    if(!changed)return send(response,409,render('<p>সদস্য পাওয়া যায়নি অথবা ঋণ, সঞ্চয় বা আমানত বাকি আছে।</p>'));
    return redirect(response,path+'&status_saved=1');
  }
  if (url.pathname === '/members/nid-image') {
    if(access.role!=='admin') return send(response,403,render('<p>শুধু অ্যাডমিন এই নথি দেখতে পারবেন।</p>'));
    const side=url.searchParams.get('side');
    if(!['front','back'].includes(side)) return send(response,404,'');
    const image=await query('SELECT '+side+"_type,encode("+side+"_bytes,'base64') FROM vidyanidhi.member_identity_documents WHERE society_id="+singleSociety+' AND member_id='+id+';', {maxBuffer:6*1024*1024,timeout:8000});
    if(!image)return send(response,404,'');
    const [type,bytes]=image.split('|');
    return send(response,200,Buffer.from(bytes,'base64'),type);
  }
  if (url.pathname === '/members/photo') {
    const photo = await query("SELECT m.photo_type,encode(m.photo_bytes,'base64') " + scope + ' AND m.photo_bytes IS NOT NULL;');
    if (!photo) return send(response,404,'');
    const [type,encoded] = photo.split('|');
    return send(response,200,Buffer.from(encoded,'base64'),type);
  }
  if (url.pathname === '/members/identity') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>নিবন্ধনের তথ্য বদলাতে অ্যাডমিনের অনুমতি প্রয়োজন।</p>'));
    const fields=await readForm(request);
    if (!fields) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    const entry=memberRegistrationDetails(fields);
    if (!entry) return send(response,400,render('<p>জন্মতারিখ, যোগদানের তারিখ ও দুইটি ঠিকানা যাচাই করুন।</p><p><a href="'+path+'">প্রোফাইলে ফিরুন</a></p>'));
    const area=memberContactText(fields.get('area'),80);
    const guardian=memberContactText(fields.get('guardian_name'),120);
    if(fields.get('guardian_name')?.trim()&&!guardian)return send(response,400,render('<p>পিতা/স্বামীর নাম যাচাই করুন।</p><p><a href="'+path+'">প্রোফাইলে ফিরুন</a></p>'));
    const result=await query('SET vidyanidhi.member_editor='+sqlText(String(session.accountId))+'; UPDATE vidyanidhi.members SET (birth_on,joined_on,current_address,permanent_address,area)=('+
      entry.map((value,index)=>sqlText(value)+(index<2?'::date':'')).concat(area?sqlText(area):'NULL').join(',')+')'+
      (fields.has('guardian_name')?',guardian_name='+(guardian?sqlText(guardian):'NULL'):'')+
      ' WHERE (society_id,id) IN (SELECT m.society_id,m.id '+scope+editPolicy+' FOR SHARE OF a) RETURNING id;');
    if (!result) return send(response,404,render('<p>সদস্য পাওয়া যায়নি অথবা অনুমতি বদলেছে।</p>'));
    return redirect(response,path+'&identity_saved=1');
  }
  if (url.pathname === '/members/contact') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>যোগাযোগের তথ্য বদলাতে অ্যাডমিনের অনুমতি প্রয়োজন।</p>'));
    const fields=await readForm(request);
    if (!fields) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    const mobile=normalizeMemberMobile(fields.get('mobile'));
    const nominee=normalizeMemberMobile(fields.get('nominee_mobile'));
    const nomineeName=memberContactText(fields.get('nominee_name'),100);
    const relationship=memberContactText(fields.get('nominee_relationship'),60);
    if (!nomineeName || !relationship) return send(response,400,render('<p>নমিনির পূর্ণ নাম ও সম্পর্ক দিন।</p><p><a href="'+path+'">প্রোফাইলে ফিরুন</a></p>'));
    if (!mobile || !nominee) return send(response,400,render('<p>সদস্য ও নমিনির সঠিক মোবাইল নম্বর দিন।</p><p><a href="'+path+'">প্রোফাইলে ফিরুন</a></p>'));
    const changed=await query('SET vidyanidhi.member_editor='+sqlText(String(session.accountId))+'; UPDATE vidyanidhi.members SET mobile='+sqlText(mobile)+',nominee_mobile='+sqlText(nominee)+',nominee_name='+sqlText(nomineeName)+',nominee_relationship='+sqlText(relationship)+
      ' WHERE (society_id,id) IN (SELECT m.society_id,m.id '+scope+editPolicy+' FOR SHARE OF a) RETURNING id;');
    if (!changed) return send(response,404,render('<p>সদস্য পাওয়া যায়নি অথবা অনুমতি বদলেছে।</p>'));
    return redirect(response,path+'&contact_saved=1');
  }
  if (request.method === 'POST') {
    if (access.role!=='admin' || !sameOrigin(request)) return send(response,403,render('<p>ছবি বদলানোর অনুমতি নেই।</p>'));
    if(url.searchParams.has('transfer')&&!access.photoSync)return send(response,403,render('<p>QR ছবি সিঙ্কের অনুমতি নেই।</p>'));
    if (url.searchParams.has('transfer')) {
      // Claim and save commit together; a scope failure rolls the claim
      // back so the upload survives for retry, and a duplicate confirm
      // can never save twice.
      const outcome=await claimTransferredPhoto(request,session,'member',id,
        'UPDATE vidyanidhi.members SET photo_type=claimed_type,photo_bytes=claimed_bytes '+
        'WHERE (society_id,id) IN (SELECT m.society_id,m.id '+scope+editPolicy+
        ' FOR SHARE OF a) RETURNING id INTO saved_id;');
      if (outcome==='gone') return send(response,409,render('<p>ছবির লিংকের মেয়াদ শেষ বা ছবি এখনো পৌঁছায়নি। নতুন QR খুলে আবার পাঠান।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
      if (outcome==='scope') return send(response,404,render('<p>'+photoScopeMessage('member')+' ছবি মেয়াদের মধ্যে থাকলে বরাদ্দ/অনুমতি ঠিক করে আবার সংরক্ষণ করুন।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
      return redirect(response,path);
    }
    const {photo,type,status}=await readProfilePhoto(request);
    if (status) return send(response,status,render('<p>৫০০ কিলোবাইটের মধ্যে JPG বা PNG ছবি দিন।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
    const result = await query("UPDATE vidyanidhi.members SET photo_type='" + type + "',photo_bytes=decode('" +
      photo.toString('base64') + "','base64') WHERE (society_id,id) IN (SELECT m.society_id,m.id " +
      scope + editPolicy + ' FOR SHARE OF a) RETURNING id;');
    if (!result) return send(response,404,render('<p>'+photoScopeMessage('member')+' ছবি মেয়াদের মধ্যে থাকলে বরাদ্দ/অনুমতি ঠিক করে আবার সংরক্ষণ করুন।</p><a href="'+path+'">প্রোফাইলে ফিরুন</a>'));
    return redirect(response,path);
  }
  const row = await query("SELECT row_to_json(profile) FROM (SELECT m.full_name,m.guardian_name,m.member_number,m.mobile,m.nominee_mobile,m.nominee_name,m.nominee_relationship,m.birth_on::text,m.joined_on::text,m.current_address,m.permanent_address,m.area,m.status,m.admission_fee_due_bdt::text,m.admission_fee_journal_id::text,right(m.national_id,4) AS nid_suffix,a.display_name AS operator_name,a.photo_bytes IS NOT NULL AS operator_photo,EXISTS (SELECT 1 FROM vidyanidhi.member_identity_documents d WHERE (d.society_id,d.member_id)=(m.society_id,m.id)) AS has_nid_document,m.photo_bytes IS NOT NULL AS photo," + managedMember + " AS can_manage_member," + ownAssignment + " AS own_assignment," + loanAssignmentScope('m','a') + " AS loan_assignment," +
    "(SELECT json_build_object('name',coalesce(o.display_name,o.username),'role',o.role,'manager',supervisor.display_name) FROM vidyanidhi.member_assignments x JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(x.society_id,x.officer_id) " +
    "LEFT JOIN vidyanidhi.staff_accounts supervisor ON (supervisor.society_id,supervisor.id)=(o.society_id,o.supervising_manager_id) "+
    "WHERE (x.society_id,x.member_id)=(m.society_id,m.id) AND x.released_at IS NULL ORDER BY x.id LIMIT 1) AS officer " + scope + ') profile;');
  if (!row) return send(response,404,render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const member = JSON.parse(row);
  const canEdit=access.role==='admin';
  const qrPath=path+'&amp;view=qr';
  if (url.searchParams.get('view')==='qr') {
    const origin=publicOrigin();
    const result=await promisify(execFile)('/usr/bin/qrencode',['-s','5','-m','4','-o','-',new URL(path,origin).href],{encoding:'buffer',timeout:2000});
    return send(response,200,result.stdout,'image/png');
  }
  if (url.searchParams.get('view')==='nid-print') {
    if (access.role!=='admin') return send(response,403,render('<p>শুধু অ্যাডমিন এই নথি প্রিন্ট করতে পারবেন।</p>'));
    if (!member.has_nid_document) return send(response,404,render('<p>NID নথি পাওয়া যায়নি।</p>'));
    const faces = [['front','সামনের দিক'],['back','পেছনের দিক']].map(([side,label])=>
      '<figure><figcaption>'+label+'</figcaption><img alt="'+label+'" src="/members/nid-image?id='+id+'&amp;side='+side+'"></figure>').join('');
    return printPage(response,'জাতীয় পরিচয়পত্র · সদস্য নং '+member.member_number,
      '<section class="nid-sheet">'+faces+'</section>',path);
  }
  if (url.searchParams.get('view')==='id-card') {
    return printPage(response,'সদস্য পরিচয়পত্র',
      '<style>.member-card-print{display:flex;align-items:center;gap:1rem;max-width:25rem;padding:1rem;border:1px solid #89aca7;border-radius:.6rem}.member-card-print img{object-fit:cover;border-radius:.35rem}.member-card-print p{margin:.2rem 0}</style>'+
      '<section class="member-card-print">'+(member.photo?'<img src="'+photoPath+'" alt="সদস্যের ছবি" width="72" height="72">':'')+
      '<div><strong>'+escapeHtml(member.full_name)+'</strong><p>সদস্য নম্বর '+escapeHtml(member.member_number)+'</p><p>'+escapeHtml(memberStatuses[member.status] || '')+
      '</p></div><img src="'+qrPath+'" alt="সদস্য প্রোফাইলের QR" width="66" height="66"></section>',path);
  }
  const savings = await savingsDetails(session,id,'NULL',true);
  if (!savings) return send(response,404,render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const loan = await query([
    'SELECT row_to_json(r) FROM (SELECT d.application_id::text AS id,d.principal_bdt::text AS principal,p.paid::text AS paid,due.installments,due.paid_installments,',
    'round(coalesce(d.legacy_principal_due,d.principal_bdt)+d.profit_bdt-p.paid,2)::text AS balance,',
    'round(greatest(due.past-p.paid,0),2)::text AS overdue,',
    'round(greatest(due.through_today-greatest(due.past,p.paid),0),2)::text AS today,due.late_installments',
    'FROM vidyanidhi.disbursed_loans d CROSS JOIN LATERAL (SELECT coalesce(sum(amount_bdt),0) AS paid',
    "FROM vidyanidhi.loan_receipt_postings WHERE (society_id,application_id)=(d.society_id,d.application_id) AND purpose='repayment') p",
    'CROSS JOIN LATERAL (SELECT coalesce(sum(amount) FILTER (WHERE due_on<current_day),0) AS past,count(*) FILTER (WHERE running>p.paid AND due_on<current_day) AS late_installments,',
    'coalesce(sum(amount) FILTER (WHERE due_on<=current_day),0) AS through_today,count(*) AS installments,count(*) FILTER (WHERE running<=p.paid) AS paid_installments',
    'FROM (SELECT due_on,principal_bdt+profit_bdt AS amount,sum(principal_bdt+profit_bdt) OVER(ORDER BY installment_no) AS running',
    'FROM vidyanidhi.loan_installments WHERE (society_id,application_id)=(d.society_id,d.application_id)) schedule',
    'CROSS JOIN (SELECT (clock_timestamp() AT TIME ZONE \'Asia/Dhaka\')::date AS current_day) t) due',
    'WHERE d.settled_at IS NULL AND (d.society_id,d.member_id) IN (SELECT m.society_id,m.id ' + scope + ')) r;',
  ].join(' '));
  const activeLoan = loan ? JSON.parse(loan) : null;
  const cyclesResult = await query([
    "SELECT coalesce(json_agg(r ORDER BY r.cycle_no DESC),'[]'::json)::text FROM (",
    'SELECT l.id::text AS id, (SELECT count(*) + CASE WHEN d.application_id IS NULL THEN 1 ELSE 0 END',
    'FROM vidyanidhi.disbursed_loans prior WHERE (prior.society_id,prior.member_id)=(l.society_id,l.member_id)',
    'AND prior.application_id<=l.id)::text AS cycle_no, l.requested_bdt::text AS amount, l.purpose, l.decision,',
    "l.submitted_at::date::text AS submitted_on, d.disbursed_on::text AS disbursed_on,(d.settled_at AT TIME ZONE 'Asia/Dhaka')::date::text AS settled_on,",
    'CASE WHEN d.application_id IS NULL THEN NULL ELSE round(greatest(coalesce(d.legacy_principal_due,d.principal_bdt)+d.profit_bdt-',
    "(SELECT coalesce(sum(p.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment'),0),2)::text END AS balance",
    'FROM vidyanidhi.loan_applications l LEFT JOIN vidyanidhi.disbursed_loans d ON (d.society_id,d.application_id)=(l.society_id,l.id)',
    'WHERE (l.society_id,l.member_id) IN (SELECT m.society_id,m.id ' + scope + ') ORDER BY l.id DESC LIMIT 50) r;'
  ].join(' '));
  const cycles = cyclesResult ? JSON.parse(cyclesResult) : [];
  const moneyLabel = amount => '৳' + profileCurrency.format(amount);
  const loanSummary = activeLoan ?
    (access.role === 'manager' ? '<p><a class="profile-link" href="/loans/review?id=' + escapeHtml(activeLoan.id) +
      '">ঋণের হিসাব খুলুন</a></p>' : '') + savingsReserveFacts(savings.reserve) :
    '<p>চলমান ঋণ নেই।</p>';
  const photo = member.photo ? '<img class="member-photo" src="' + photoPath + '" alt="সদস্যের ছবি" width="96" height="96">' :
    '<span class="member-photo profile-photo-empty"><span>📷<br>ছবি নেই</span></span>';
  const canSyncProfile = canEdit && access.photoSync;
  const syncReason = !access.photoSync ? 'QR সিঙ্ক বন্ধ আছে। অ্যাডমিনের কাছে QR অনুমতি যাচাই করুন।'
    : !member.can_manage_member && access.role!=='admin'
      ? 'ছবি ও NID যোগ করতে দায়িত্বপ্রাপ্ত অফিসার বা অ্যাডমিনের অ্যাকাউন্ট ব্যবহার করুন।'
      : 'এই সদস্যের ছবি ও NID যোগ করতে সম্পাদনার অনুমতি প্রয়োজন।';
  const profilePhoto = canSyncProfile
    ? '<button class="profile-photo-trigger" type="submit" form="profile-photo-form" aria-label="QR দিয়ে ছবি">'+photo+'</button>'
    : photo;
  const photoLabel = '▦ QR দিয়ে ছবি'+(member.photo?' বদলান':'');
  const nidLabel = member.has_nid_document?'NID বদলান':'+ NID যোগ করুন';
  const syncActions = '<div class="profile-qr-actions">'+(canSyncProfile
    ? photoQrButton('member',id,photoLabel,true,'profile-photo-form')+photoQrButton('nid',id,nidLabel,true)
    : '<button disabled>'+photoLabel+'</button><button disabled>'+nidLabel+'</button>')+
    '</div>'+(canSyncProfile?'':'<small class="profile-sync-reason">'+syncReason+'</small>');
  const form = canEdit ? '<details class="profile-panel"><summary>' + (member.photo ? 'ছবি বদলান' : 'ছবি যোগ করুন') +
    '</summary><form action="' + path + '" method="post" enctype="multipart/form-data">' +
    '<label for="member-photo">JPG বা PNG, সর্বোচ্চ ৫০০ কিলোবাইট</label><input type="file" id="member-photo" name="photo" accept="image/jpeg,image/png" required>' +
    '<button type="submit">ছবি সংরক্ষণ করুন</button></form></details>' : '';
  const identity = access.role==='credit_officer' && !canEdit?'':'<section class="profile-panel"><h3>নিবন্ধনের তথ্য</h3><dl>'+
    '<dt>পিতা/স্বামীর নাম</dt><dd>'+escapeHtml(member.guardian_name??'দেওয়া হয়নি')+'</dd>'+
    '<dt>জন্মতারিখ</dt><dd>'+memberDate(member.birth_on)+'</dd><dt>যোগদানের তারিখ</dt><dd>'+memberDate(member.joined_on)+'</dd>'+
    '<dt>বর্তমান ঠিকানা</dt><dd>'+escapeHtml(member.current_address??'তথ্য বাকি')+'</dd>'+
    '<dt>স্থায়ী ঠিকানা</dt><dd>'+escapeHtml(member.permanent_address??'তথ্য বাকি')+'</dd><dt>এলাকা</dt><dd>'+escapeHtml(member.area??'দেওয়া হয়নি')+'</dd></dl>'+
    (url.searchParams.get('identity_saved')==='1'?'<p role="status">নিবন্ধনের তথ্য সংরক্ষিত হয়েছে।</p>':'')+
    (canEdit?'<details><summary>তারিখ ও ঠিকানা বদলান</summary><form method="post" action="/members/identity?id='+id+'">'+
      '<label>পিতা/স্বামীর নাম<input name="guardian_name" maxlength="120" value="'+escapeHtml(member.guardian_name??'')+'"></label>'+
      '<label>জন্মতারিখ<input name="birth_on" type="date" value="'+escapeHtml(member.birth_on??'')+'" required></label>'+
      '<label>যোগদানের তারিখ<input name="joined_on" type="date" value="'+escapeHtml(member.joined_on??'')+'" required></label>'+
      '<label>বর্তমান ঠিকানা<input name="current_address" value="'+escapeHtml(member.current_address??'')+'" maxlength="180" required></label>'+
      '<label>স্থায়ী ঠিকানা<input name="permanent_address" value="'+escapeHtml(member.permanent_address??'')+'" maxlength="180" required></label>'+
      '<label>এলাকা (ঐচ্ছিক)<input name="area" maxlength="80" value="'+escapeHtml(member.area??'')+'"></label><button>তারিখ ও ঠিকানা সংরক্ষণ করুন</button></form></details>':'')+'</section>';
  const registered=url.searchParams.get('created')==='1' && !member.photo && canEdit?
    '<p role="status">সদস্য নিবন্ধিত হয়েছে। এখন সদস্যের ছবি যোগ করুন।</p>':'';
  const contact = access.role === 'credit_officer' && !canEdit ? '' :
    '<section class="profile-panel"><h3>যোগাযোগ</h3>'+
    (url.searchParams.get('contact_saved')==='1' ? '<p role="status">যোগাযোগ ও নমিনির তথ্য সংরক্ষিত হয়েছে।</p>' : '')+
    '<dl><dt>সদস্যের নিজের মোবাইল</dt><dd>'+escapeHtml(member.mobile??'তথ্য বাকি')+'</dd>'+
    '<dt>নমিনির নাম</dt><dd>'+escapeHtml(member.nominee_name??'তথ্য বাকি')+'</dd>'+
    '<dt>নমিনির সম্পর্ক</dt><dd>'+escapeHtml(member.nominee_relationship??'তথ্য বাকি')+'</dd>'+
    '<dt>নমিনির মোবাইল</dt><dd>'+escapeHtml(member.nominee_mobile??'তথ্য বাকি')+'</dd></dl>'+
    (canEdit?'<details><summary>যোগাযোগ ও নমিনির তথ্য বদলান</summary><form method="post" action="/members/contact?id='+id+'">'+
      '<label>সদস্যের নিজের সচল মোবাইল<input type="tel" inputmode="tel" name="mobile" maxlength="20" value="'+escapeHtml(member.mobile??'')+'" required></label>'+
      '<label>নমিনির পূর্ণ নাম<input name="nominee_name" maxlength="100" value="'+escapeHtml(member.nominee_name??'')+'" required></label>'+
      '<label>সদস্যের সঙ্গে নমিনির সম্পর্ক<input name="nominee_relationship" maxlength="60" value="'+escapeHtml(member.nominee_relationship??'')+'" required></label>'+
      '<label>নমিনির মোবাইল<input type="tel" inputmode="tel" name="nominee_mobile" maxlength="20" value="'+escapeHtml(member.nominee_mobile??'')+'" required></label>'+
      '<button>তথ্য সংরক্ষণ করুন</button></form></details>':'')+'</section>';
  const accounts = savings.accounts.map(item => '<li>' + escapeHtml(item.label) + ' · ' +
    escapeHtml(moneyLabel(item.balance)) + '</li>').join('');
  const completed = cycles.filter(cycle=>cycle.settled_on).sort((a,b)=>Number(b.cycle_no)-Number(a.cycle_no));
  const currentCycle = cycles.find(cycle=>cycle.id===activeLoan?.id);
  const loanCount = cycles.filter(cycle=>cycle.disbursed_on).reduce((max,cycle)=>Math.max(max,Number(cycle.cycle_no)),0);
  const nextLoan = loanOrdinal(loanCount+1)+' ঋণ';
  const bn = new Intl.NumberFormat('bn-BD');
  const officerName = member.officer ? [officeRoles[member.officer.role],member.officer.name].filter(Boolean).join(' ') : 'বরাদ্দ হয়নি';
  const overdue = activeLoan ? Number(activeLoan.overdue) : 0;
  const metrics = [
    ['মোট সঞ্চয়',moneyLabel(savings.savings_total),''],
    ['ঋণ বাকি',activeLoan?moneyLabel(activeLoan.balance):'নেই',activeLoan?bn.format(activeLoan.paid_installments)+'/'+bn.format(activeLoan.installments)+' কিস্তি পরিশোধিত':'চলমান ঋণ নেই'],
    ['বকেয়া',overdue>0?moneyLabel(activeLoan.overdue):'নেই',overdue>0?bn.format(Number(activeLoan.late_installments||0))+' কিস্তি বকেয়া':activeLoan && Number(activeLoan.today)>0?'আজ বাকি '+moneyLabel(activeLoan.today):'আজ বাকি নেই'],
  ];
  const profileFacts=[
    ['দায়িত্বপ্রাপ্ত অফিসার',officerName,member.officer?.manager?'তত্ত্বাবধানে '+member.officer.manager:''],
    ['চলতি ঋণ',activeLoan?moneyLabel(activeLoan.principal):'নেই',currentCycle?loanOrdinal(currentCycle.cycle_no)+' ঋণ':''],
    ['পরিশোধিত',activeLoan?moneyLabel(activeLoan.paid):'—',''],
    ['ঋণ চক্র',loanCount?loanOrdinal(loanCount)+' ঋণ':'চক্র নেই',completed[0]?loanOrdinal(completed[0].cycle_no)+' ঋণ পরিশোধিত':''],
  ];
  const profileLinks = [];
  if (canCollectFrom(request,access) && member.officer && (member.own_assignment || (access.sharedPc && (access.role==='manager'||access.role==='admin'))) && member.status==='active') profileLinks.push(['/members/collection?id='+id,'＋ কিস্তি ও সঞ্চয় জমা','profile-primary']);
  const feePending=member.admission_fee_due_bdt!==null&&!member.admission_fee_journal_id;
  if (member.status==='active' && !feePending && (access.role==='admin' || member.loan_assignment) && workspaceLinkAllowed(access.role,'/loans/new')) profileLinks.push(['/loans/new?id='+id,'নতুন ঋণ আবেদন ('+nextLoan+')']);
  profileLinks.push([path+'&amp;view=id-card','▣ আইডি কার্ড প্রিন্ট করুন']);
  if (canEdit) profileLinks.push([path+'&amp;tab=documents#documents','✎ প্রোফাইল এডিট']);
  if (access.canAssign && member.status==='active') profileLinks.push(['/members/assignment?id='+id,'কর্মকর্তা বরাদ্দ']);
  const links = '<nav class="profile-actions" aria-label="সদস্যের কাজ">'+
    profileLinks.map(([href,label,style])=>'<a'+(style?' class="'+style+'"':'')+' href="'+href+'">'+label+'</a>').join('')+'</nav>';
  const cycleRows = cycles.map(cycle => {
    const state = cycle.settled_on?'পরিশোধিত':cycle.balance!==null?'চলমান':
      cycle.decision==='approved'?'অনুমোদিত · বিতরণ অপেক্ষমাণ':cycle.decision==='rejected'?'বাতিল':'অনুমোদনের অপেক্ষায়';
    return '<tr><td>'+loanOrdinal(cycle.cycle_no)+' ঋণ</td><td>'+escapeHtml(memberDate(cycle.disbursed_on || cycle.submitted_on))+'</td><td>'+
      moneyLabel(cycle.amount)+'</td><td>'+escapeHtml(cycle.purpose || '—')+'</td><td>'+state+'</td><td>'+
      (cycle.balance===null?'—':moneyLabel(cycle.balance))+'</td></tr>';
  }).join('');
  const loanCycles = '<section id="loan-cycles" class="profile-panel profile-cycle-history"><h3>ঋণ চক্রের ইতিহাস</h3>'+(cycles.length ?
    '<div class="table-scroll"><table><thead><tr><th>চক্র</th><th>তারিখ</th><th>আবেদনের পরিমাণ</th><th>উদ্দেশ্য</th><th>অবস্থা</th><th>অবশিষ্ট</th></tr></thead><tbody>'+
    cycleRows+'</tbody></table></div>':emptyState('♧','ঋণের কোনো আবেদন বা চক্র নেই।'))+'</section>';
  const statusForm=access.role==='admin'?'<details class="profile-panel"><summary>সদস্যের অবস্থা বদলান</summary>'+
    '<form action="/members/status?id='+id+'" method="post"><label for="membership-status">সদস্যের অবস্থা</label>'+
    '<select id="membership-status" name="status">'+Object.entries(memberStatuses).map(([value,label])=>
      '<option value="'+value+'"'+(value===member.status?' selected':'')+'>'+label+'</option>').join('')+
    '</select><button class="decision-submit">অবস্থা সংরক্ষণ করুন</button></form></details>':'';
  const basicForm=canEdit?'<details class="profile-panel"><summary>নাম পরিবর্তন</summary><form method="post" action="/members/basic?id='+id+'">'+
    '<label>পূর্ণ নাম<input name="name" maxlength="100" required value="'+escapeHtml(member.full_name)+'"></label>'+
    '<button>পরিবর্তন সংরক্ষণ করুন</button></form></details>':'';
  const deleteForm=access.canDelete && (access.role==='admin' || member.can_manage_member)?
    '<details class="profile-panel is-danger"><summary>সদস্য স্থায়ীভাবে মুছুন</summary>'+
    '<p>এই কাজ ফেরানো যাবে না। সদস্যের ছবি ও NID নথিও মুছে যাবে। হিসাব বা দায়িত্বের ইতিহাস থাকলে মুছা যাবে না।</p>'+
    '<form method="post" action="/members/delete?id='+id+'"><label>নিশ্চিত করতে সদস্য নম্বর '+escapeHtml(member.member_number)+
    ' লিখুন<input name="confirm_number" required maxlength="32" autocomplete="off"></label><label>সদস্যের পূর্ণ নাম<input name="confirm_name" required maxlength="100"></label>'+pinField('অ্যাডমিন PIN')+'<button class="button-danger">স্থায়ীভাবে মুছুন</button></form></details>':'';
  const hasDetails=Boolean(form || identity || contact || statusForm || basicForm || deleteForm);
  const missingGroups = (canEdit || access.role==='admin' || access.role==='manager')
    ? memberMissingGroups(member) : [];
  const details=hasDetails?'<section id="documents" class="profile-panel profile-details"><h3>ছবি ও সদস্যের তথ্য'+
    (missingGroups.length?' · তথ্য বাকি':'')+'</h3>'+
    (missingGroups.length?'<p class="profile-incomplete">'+missingGroups.join(' এবং ')+' পূরণ করুন।</p>':'')+
    '<div class="profile-detail-grid">'+basicForm+form+identity+contact+statusForm+deleteForm+
    (access.role==='admin' && member.has_nid_document?'<section class="profile-panel"><h3>NID নথি</h3><p><a href="/members/nid-image?id='+id+'&amp;side=front">সামনের ছবি</a> · <a href="/members/nid-image?id='+id+'&amp;side=back">পেছনের ছবি</a></p></section>':'')+
      '</div></section>':'';
  const selectedTab=url.searchParams.get('tab');
  const wasEdited=['status_saved','basic_saved','identity_saved','contact_saved'].some(key=>url.searchParams.has(key));
  const tab=(selectedTab==='cycles'||selectedTab==='ledger'||selectedTab==='savings')?selectedTab:
    (selectedTab==='documents' || wasEdited) && hasDetails?'documents':'overview';
  const tabs = [['overview','সারসংক্ষেপ'],['savings','সঞ্চয়'],['cycles','ঋণ'],['ledger','লেনদেন'],...(tab==='documents'?[['documents','তথ্য ও নথি']]:[])];
  const profileTabs='<nav class="member-profile-tabs liquid-tabs" data-vt="member-profile-tabs" aria-label="সদস্য প্রোফাইল বিভাগ">'+tabs.map(([key,label])=>
    '<a href="'+path+(key==='overview'?'':'&amp;tab='+key)+(key==='documents'?'#documents':'')+'"'+(key===tab?' aria-current="page"':'')+'>'+label+'</a>').join('')+'</nav>';
  const meta = access.role==='credit_officer' && !canEdit ? '' :
    '<p>ফোন: '+(member.mobile?escapeHtml(member.mobile.slice(0,5))+'-XXXXXX':'তথ্য বাকি')+'</p>'+
    '<p>যোগদানের তারিখ: '+escapeHtml(memberDate(member.joined_on))+'</p>'+
    '<p>জাতীয় পরিচয়পত্র: '+(member.nid_suffix?'•••• '+escapeHtml(member.nid_suffix):'ঐচ্ছিক · যোগ করা হয়নি')+'</p>';
  const previous = '<section class="profile-panel"><h3>পূর্ববর্তী ঋণ চক্র</h3>'+
    (completed.length?'<ul>'+completed.map(cycle=>'<li>'+loanOrdinal(cycle.cycle_no)+' ঋণ ('+moneyLabel(cycle.amount)+
      ') · সম্পূর্ণ পরিশোধিত '+escapeHtml(memberDate(cycle.settled_on))+'</li>').join('')+'</ul>':emptyState('♧','পরিশোধিত ঋণ চক্র নেই।'))+'</section>';
  const savingsPanel = accounts?'<section class="profile-panel"><h3>সঞ্চয় হিসাব</h3><ul>'+accounts+'</ul><a href="/members/savings?id='+id+'&amp;view=statement">প্রিন্টযোগ্য বিবরণী</a></section>':emptyState('♧','সঞ্চয় হিসাব নেই।');
  const loanPanel = activeLoan?'<section class="profile-panel"><h3>চলমান ঋণ</h3>'+loanSummary+'</section>':'';
  const ledger=tab==='ledger'||tab==='overview'?memberLedgerTable(await memberLedger(scope,access.role!=='credit_officer'),moneyLabel,tab==='overview'):'';
  const totalInstallments=Number(activeLoan?.installments)||0;
  const paidInstallments=Number(activeLoan?.paid_installments)||0;
  const lateInstallments=Number(activeLoan?.late_installments)||0;
  const firstInstallment=Math.max(0,Math.min(totalInstallments,paidInstallments+lateInstallments+1)-12);
  const recentInstallments=totalInstallments?'<section class="video-installment-strip"><h3>সাম্প্রতিক কিস্তির অবস্থা</h3><ol>'+Array.from({length:Math.min(12,totalInstallments-firstInstallment)},(_,offset)=>{
    const index=firstInstallment+offset;
    const status=index<paidInstallments?'paid':index<paidInstallments+lateInstallments?'late':'upcoming';
    const label={paid:'পরিশোধিত',late:'বকেয়া',upcoming:'অপেক্ষমাণ'}[status];
    return '<li class="'+status+'" title="কিস্তি '+bn.format(index+1)+' · '+label+'" aria-label="কিস্তি '+bn.format(index+1)+' '+label+'">'+bn.format(index+1)+'</li>';
  }).join('')+'</ol><p><span>● পরিশোধিত</span><span>● বকেয়া</span><span>● অপেক্ষমাণ</span></p></section>':'';
  const role=access.role;
  const operatorPath='/admin/officer?id='+session.accountId;
  const deskSession='<details class="desk-header-pop"><summary aria-label="অফিসের বিজ্ঞপ্তি">🔔</summary><div><a href="/office">অফিস ডেস্ক</a></div></details>'+
    '<a class="desk-identity" href="'+operatorPath+'">'+(member.operator_photo?'<img src="/admin/officer/photo?id='+session.accountId+'" alt="">':'<span class="desk-avatar" aria-hidden="true">●</span>')+
    '<span><strong>'+escapeHtml(member.operator_name || officeRoles[role])+'</strong><small>'+officeRoles[role]+'</small></span></a>'+
    '<form method="post" action="/logout"><button>লগ আউট</button></form>';
  const breadcrumb='<nav class="profile-breadcrumb" aria-label="বর্তমান অবস্থান"><a href="/members">সদস্য তালিকা</a><span aria-hidden="true">/</span><span>সদস্য প্রোফাইল</span></nav>';
  const canCollectHere=profileLinks.some(([, ,style])=>style==='profile-primary');
  const focus=memberProfileFocus({status:member.status,overdue,today:activeLoan?.today,missing:missingGroups,canCollect:canCollectHere,canEdit});
  const focusHref=focus.target==='collect'?'/members/collection?id='+id:focus.target==='documents'?path+'&amp;tab=documents#documents':path+'&amp;tab=ledger';
  const focusPanel = focus.title==='সব ঠিক আছে'?'':'<section class="profile-attention"><strong>'+escapeHtml(focus.title)+'</strong><p>'+escapeHtml(focus.detail)+'</p>'+(focus.target==='collect'?'':'<a href="'+focusHref+'">'+escapeHtml(focus.action)+' →</a>')+'</section>';
  const factsPanel='<details class="dashboard-more profile-facts"><summary>আরও তথ্য দেখুন</summary><dl class="profile-metrics profile-facts-grid">'+profileFacts.map(([label,value,note])=>'<div><dt>'+escapeHtml(label)+'</dt><dd>'+escapeHtml(value)+'</dd>'+(note?'<small>'+escapeHtml(note)+'</small>':'')+'</div>').join('')+'</dl></details>';
  return send(response,200,renderWorkspace('সদস্য প্রোফাইল — '+escapeHtml(member.member_number),'members',role,
    admissionFeePanel(member,id,access.role)+registered+(url.searchParams.has('status_saved')?'<p role="status">সদস্যের অবস্থা সংরক্ষিত হয়েছে।</p>':'')+
    '<div class="member-profile video-member-profile"><section class="member-profile-overview"><div class="member-identity" data-motion="flip-target">'+profilePhoto+'<div class="profile-identity-body"><h2>'+escapeHtml(member.full_name)+'</h2>'+
    '<p>সদস্য নং <bdi>'+escapeHtml(member.member_number)+'</bdi> · '+escapeHtml(member.area||'এলাকা দেওয়া হয়নি')+' · '+escapeHtml(officerName)+' '+memberStatusBadge(member.status)+'</p>'+
    syncActions+
    '<dl class="profile-summary-balances">'+metrics.slice(0,2).map(([label,value])=>'<div><dt>'+escapeHtml(label)+'</dt><dd>'+escapeHtml(value)+'</dd></div>').join('')+'</dl>'+
    (overdue>0?'<small class="profile-overdue">বকেয়া '+escapeHtml(metrics[2][1])+'</small>':'')+
    '<details class="profile-code-details"><summary>যোগাযোগ ও প্রোফাইল লিংক</summary>'+meta+'<p class="profile-member-qr">প্রোফাইল খুলতে স্ক্যান করুন <a href="'+qrPath+'"><img src="'+qrPath+'" alt="সদস্য প্রোফাইলের QR"></a></p></details></div></div>'+
    '<div class="profile-overview-main">'+
    profileRingPanel({paidInstallments,totalInstallments,savingsLabel:moneyLabel(savings.savings_total),percentage:true})+'</div></section>'+
    '<div class="video-profile-content"><section class="video-profile-main">'+profileTabs+
    (tab==='cycles'?loanPanel+loanCycles:tab==='documents'?details:tab==='savings'?savingsPanel:recentInstallments+ledger+(tab==='overview'&&completed.length?previous:''))+'</section>'+
    '<aside class="video-profile-side">'+(access.role==='admin'&&member.has_nid_document?
      '<section class="video-nid-card" data-nid-flip><h3>জাতীয় পরিচয়পত্র</h3><div class="nid-stage"><div class="nid-rotor">'+
      '<a class="nid-face" data-nid-side="front" href="/members/nid-image?id='+id+'&amp;side=front"><img loading="eager" src="/members/nid-image?id='+id+'&amp;side=front" alt="NID সামনের ছবি"></a>'+
      '<a class="nid-face" data-nid-side="back" href="/members/nid-image?id='+id+'&amp;side=back" hidden><img loading="eager" src="/members/nid-image?id='+id+'&amp;side=back" alt="NID পেছনের ছবি"></a>'+
      '</div></div><span role="status" hidden>ছবি লোড হচ্ছে…</span>'+
      '<a class="nid-print" href="'+path+'&amp;view=nid-print">দুই পাশ প্রিন্ট / PDF</a>'+
      '<button type="button" class="nid-flip-button" aria-pressed="false" hidden>পেছনের দিক দেখুন</button>'+
      '<noscript><a href="/members/nid-image?id='+id+'&amp;side=back">পেছনের দিক দেখুন</a></noscript></section>':'')+focusPanel+'<section class="profile-quick-actions"><h3>দ্রুত কাজ</h3>'+links+(hasDetails&&!canEdit?'<a class="profile-link" href="'+path+'&amp;tab=documents#documents">তথ্য ও নথি</a>':'')+'</section></aside></div>'+factsPanel+
    '</div>',{directory:{action:'',breadcrumb},deskSession}));
}

// M3 profile ring: the installment fraction is real (paid/total from the
// server loan query). Savings has no denominator, so it is shown as a plain
// number next to the ring, never as an invented percentage.
function profileRingPanel({paidInstallments=0,totalInstallments=0,savingsLabel='',percentage=false}={}) {
  const bn=new Intl.NumberFormat('bn-BD');
  const total=Math.max(0,Number(totalInstallments)||0);
  const paid=Math.min(total,Math.max(0,Number(paidInstallments)||0));
  const savings='<div class="profile-ring-savings"><small>মোট সঞ্চয়</small><strong>'+escapeHtml(savingsLabel)+'</strong></div>';
  if (!total) return '<section class="profile-ring-panel" aria-label="কিস্তি ও সঞ্চয়">'+
    '<p class="profile-ring-none">চলমান ঋণের কিস্তি নেই।</p>'+savings+'</section>';
  const circumference=2*Math.PI*34;
  const filled=(circumference*paid/total).toFixed(2);
  const label='কিস্তি '+bn.format(paid)+'/'+bn.format(total)+' পরিশোধিত';
  return '<section class="profile-ring-panel" aria-label="কিস্তি ও সঞ্চয়">'+
    '<figure class="profile-ring" role="img" aria-label="'+label+'। মোট সঞ্চয় '+escapeHtml(savingsLabel)+'">'+
    '<svg viewBox="0 0 84 84" aria-hidden="true" focusable="false">'+
    '<circle class="profile-ring-track" cx="42" cy="42" r="34"/>'+
    '<circle class="profile-ring-value" cx="42" cy="42" r="34" style="--ring-filled:'+filled+';--ring-c:'+circumference.toFixed(2)+'" stroke-dasharray="'+filled+' '+circumference.toFixed(2)+'"/>'+
    '<text class="profile-ring-count" x="42" y="47" text-anchor="middle">'+(percentage?bn.format(Math.round(paid/total*100))+'%':bn.format(paid)+'/'+bn.format(total))+'</text></svg>'+
    '<figcaption>'+label+'</figcaption></figure>'+savings+'</section>';
}

function memberProfileFocus({status,overdue=0,today=0,missing=[],canCollect=false,canEdit=false}) {
  if (status!=='active') return {title:'সদস্যপদ সক্রিয় নয়',detail:'আদায়ের আগে সদস্যের অবস্থা যাচাই করুন।',action:'অবস্থা দেখুন',target:'documents'};
  if (Number(overdue)>0) return {title:'বকেয়া কিস্তিতে নজর দিন',detail:'বকেয়া আগে মেটালে ঋণের ডাল সুস্থ থাকবে।',action:canCollect?'আদায় নিন':'লেনদেন দেখুন',target:canCollect?'collect':'ledger'};
  if (Number(today)>0) return {title:'আজকের কিস্তি বাকি',detail:'আজই আদায় নিলে বকেয়া হবে না।',action:canCollect?'আদায় নিন':'লেনদেন দেখুন',target:canCollect?'collect':'ledger'};
  if (missing.length && canEdit) return {title:'সদস্যের তথ্য পূর্ণ করুন',detail:missing.join(' এবং ')+' এখনো বাকি।',action:'তথ্য পূর্ণ করুন',target:'documents'};
  return {title:'সব ঠিক আছে',detail:'বকেয়া নেই, জরুরি কাজও নেই।',action:'লেনদেন দেখুন',target:'ledger'};
}

function normalizeMemberMobile(value) {
  const mobile = (value ?? '').trim().replace(/[০-৯]/g, digit => String('০১২৩৪৫৬৭৮৯'.indexOf(digit)))
    .replace(/[ -]/g, '').replace(/^(?:\+88|88)(?=01)/, '');
  return /^01[3-9][0-9]{8}$/.test(mobile) ? mobile : null;
}

function memberContactText(value,max) {
  const text=(value??'').trim().normalize('NFC');
  return text && text.length<=max && !/[\u0000-\u001f\u007f-\u009f]/u.test(text) ? text : null;
}

function memberRegistrationDetails(fields) {
  const birth=reportDate(fields.get('birth_on'));
  const joined=reportDate(fields.get('joined_on'));
  const address=memberContactText(fields.get('current_address'),180);
  const permanent=memberContactText(fields.get('permanent_address'),180);
  return birth && joined && birth<joined && joined<=localReportDate.format(new Date()) && address && permanent?
    [birth,joined,address,permanent]:null;
}

let nidReads=0;
const latinDigits=value=>value.replace(/[০-৯]/g,digit=>String('০১২৩৪৫৬৭৮৯'.indexOf(digit)));
function normalizeNid(value){
  const number=latinDigits((value??'').trim()).replace(/[ -]/g,'');
  return /^(?:[0-9]{10}|[0-9]{13}|[0-9]{17})$/.test(number)?number:number===''?'':null;
}
function nidDraft(raw){
  const values=new URLSearchParams();
  const name=raw.match(/^(?:নাম|Name)\s*[:：]\s*(.+)$/imu)?.[1]?.trim();
  const number=normalizeNid(raw.match(/(?:NID(?: No\.?| Number)?|আইডি নং|জাতীয় পরিচয়পত্র নং)\s*[:：]?\s*([০-৯0-9][০-৯0-9 -]*)/iu)?.[1]);
  const birth=latinDigits(raw).match(/(?:Date of Birth|জন্ম তারিখ|জন্মতারিখ)\s*[:：]?\s*(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})/iu);
  if (name && name.length<=100) values.set('name',name);
  if (number) values.set('nid',number);
  if (birth){
    const [,first,month,last]=birth;
    const day=first.length===4?last:first, year=first.length===4?first:last;
    const date=reportDate(year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0'));
    if (date) values.set('birth_on',date);
  }
  return values;
}
// The binary can exist while the Bengali language pack does not; tesseract
// then fails on stderr and the form must say so instead of coming back empty.
function tesseractUnavailable(error) {
  return error?.code==='ENOENT' ||
    /Failed loading language|Couldn.t load any languages|Error opening data file[^\n]*ben/i.test(error?.stderr || '');
}
async function memberNid(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!access.canRegister) return send(response,403,render('<p>সদস্য নিবন্ধনের অনুমতি প্রয়োজন।</p>'));
  const form='<form method="post" enctype="multipart/form-data" action="/members/nid"><label>NID-এর সামনের ছবি · JPG বা PNG<input type="file" name="photo" accept="image/jpeg,image/png" required></label><button>ছবি থেকে তথ্য পড়ুন</button></form>'+
    (access.photoSync?photoQrButton('nid',''):'<p role="status">QR সিঙ্ক বন্ধ আছে — অফিসের মাস্টার সুইচ ও আপনার QR অনুমতি, দুটোই চালু থাকতে হবে। ততক্ষণ ছবি আপলোড করুন বা হাতে তথ্য লিখুন।</p>')+'<p><a href="/members?register=1">হাতে তথ্য লিখুন</a></p>';
  const page=(status,message='')=>send(response,status,renderWorkspace('NID ছবি দিয়ে নিবন্ধন','members',access.role,message+form));
  if (request.method==='GET') return page(200);
  if (!sameOrigin(request)) return page(403,'<p role="alert">অনুমোদন যাচাই করা যায়নি।</p>');
  if (nidReads>=2) return page(429,'<p role="alert">এখন ছবি পড়া হচ্ছে। একটু পরে আবার চেষ্টা করুন।</p>');
  nidReads++;
  try {
    if(url.searchParams.has('transfer')&&!access.photoSync)return page(403,'<p role="alert">QR ছবি সিঙ্কের অনুমতি নেই।</p>');
    const {photo,type,status,back,backType}=url.searchParams.has('transfer')?((await transferredPhoto(request,session,'nid',''))??{status:409}):await readProfilePhoto(request,4000000);
    if (status===409) return page(409,'<p role="alert">ছবির লিংকের মেয়াদ শেষ বা ছবিটি ইতিমধ্যে ব্যবহার হয়েছে। নতুন QR খুলুন।</p>');
    if (status) return page(status,'<p role="alert">৪ মেগাবাইটের মধ্যে JPG বা PNG ছবি দিন।</p>');
    const read=bytes=>new Promise((resolve,reject)=>{
      const child=execFile('/usr/bin/tesseract',['stdin','stdout','-l','ben+eng','--psm','11'],{timeout:10000,maxBuffer:65536,env:{...process.env,OMP_THREAD_LIMIT:'1'}},
        (error,stdout,stderr)=>{ if(error){ error.stderr=stderr; reject(error); } else resolve(stdout); });
      child.stdin.on('error',reject); child.stdin.end(bytes);
    });
    const draft=new URLSearchParams();
    if(back) {
      const key=randomBytes(24).toString('hex');
      session.nidDocument={key,photo,type,back,backType,expires:Date.now()+10*60*1000};
      setTimeout(()=>{if(session.nidDocument?.key===key) delete session.nidDocument;},10*60*1000).unref();
      draft.set('nid_document',key);
    }
    let frontText;
    try { frontText=await read(photo); } catch (error) {
      if (tesseractUnavailable(error)) return page(503,'<p role="alert">NID ছবি পড়ার সফটওয়্যার (tesseract, বাংলা+English) সার্ভারে নেই। হাতে তথ্য লিখুন বা অ্যাডমিনকে জানান।</p>');
      frontText='';
    }
    const extracted=nidDraft(frontText);
    for(const [field,value] of extracted) draft.set(field,value);
    if(back){
      const backText=await read(back).catch(error=>{
        if (tesseractUnavailable(error)) throw Object.assign(new Error('tesseract missing'),{code:'ENOENT'});
        return '';
      });
      const address=backText.match(/(?:ঠিকানা|Address)\s*[:：]\s*([^\n]+)/iu)?.[1];
      if(address && memberContactText(address,180)) draft.set('permanent_address',address.trim());
    }
    // Consume only after a successful read. If a duplicate OCR already
    // consumed this transfer, discard the draft document and say so
    // instead of handing out the same NID twice.
    if (url.searchParams.has('transfer') && !(await consumeTransferredPhoto(request,session,'nid',''))) {
      if (session.nidDocument?.key===draft.get('nid_document')) delete session.nidDocument;
      return page(409,'<p role="alert">ছবির লিংকের মেয়াদ শেষ বা ছবিটি ইতিমধ্যে ব্যবহার হয়েছে। নতুন QR খুলুন।</p>');
    }
    return send(response,200,memberPage([], '',true,'',1,false,access.role,access.canAssign,false,draft,false,false,false,
      [...draft.keys()].some(key=>key!=='nid_document')?'ছবি থেকে পাওয়া তথ্য মিলিয়ে নিন এবং ফাঁকা ঘর পূরণ করুন।':'ছবির তথ্য পড়া যায়নি। ঘরগুলো হাতে পূরণ করুন।','',await assignableOfficers(session,access)));
  } catch (error) {
    if (tesseractUnavailable(error)) return page(503,'<p role="alert">NID ছবি পড়ার সফটওয়্যার (tesseract, বাংলা+English) সার্ভারে নেই। হাতে তথ্য লিখুন বা অ্যাডমিনকে জানান।</p>');
    return page(422,'<p role="alert">ছবিটি পড়া যায়নি। পরিষ্কার ছবি দিন বা হাতে লিখুন।</p>');
  } finally { nidReads--; }
}

async function assignableOfficers(session, access) {
  if (!access.canAssign) return [];
  const scope = access.role === 'manager'
    ? "AND s.role='credit_officer' AND s.supervising_manager_id=" + session.accountId
    : "AND s.role IN ('manager','credit_officer')";
  return JSON.parse(await query(
    "SELECT coalesce(json_agg(o ORDER BY o.display_name NULLS LAST,o.username),'[]'::json) FROM (" +
    'SELECT s.id::text,s.username,s.display_name,s.role,s.password_change_required ' +
    'FROM vidyanidhi.staff_accounts s WHERE s.society_id=' + singleSociety +
    ' AND s.enabled AND NOT s.password_change_required ' + scope + ') o;'));
}

async function createMember(request, response, session, access) {
  if (!access.canRegister) return send(response, 403, render('<p>সদস্য যোগ করতে অ্যাডমিনের অনুমতি প্রয়োজন।</p>'));
  const officers = await assignableOfficers(session, access);
  const regPage = (error = '', draft = new URLSearchParams(), errors = {}) =>
    memberPage([], '', true, error, 1, false, access.role, access.canAssign, false, draft,
      false, false, false, '', '', officers, errors);
  if (!isFormPost(request)) return send(response, 403, regPage('অনুমোদন যাচাই করা যায়নি।'));
  const fields = await readForm(request);
  if (!fields) return send(response, 413, regPage('ফর্মের তথ্য অনেক বড়।'));
  const name = fields.get('name')?.trim().normalize('NFC') ?? '';
  const number = fields.get('number')?.trim().normalize('NFC') ?? '';
  const nid=normalizeNid(fields.get('nid'));
  const documentKey=fields.get('nid_document');
  const document=session.nidDocument;
  if(documentKey && !access.photoSync) {
    delete session.nidDocument;
    fields.delete('nid_document');
    return send(response,403,regPage('QR সিঙ্ক বন্ধ আছে। তথ্য যাচাই করে হাতে নিবন্ধন সম্পন্ন করতে পারেন।',fields));
  }
  if(documentKey && (!document || document.key!==documentKey || document.expires<=Date.now())){
    fields.delete('nid_document');
    return send(response,409,regPage('NID ছবির মেয়াদ শেষ। নতুন করে QR খুলুন অথবা তথ্য মিলিয়ে হাতে সংরক্ষণ করুন।',fields));
  }
  const area=memberContactText(fields.get('area'),80);
  const invalid=(message,errors)=>send(response,400,regPage(message,fields,errors));
  const guardian=memberContactText(fields.get('guardian_name'),120);
  if(fields.get('guardian_name')?.trim()&&!guardian)return invalid('পিতা/স্বামীর নাম যাচাই করুন।',{});
  if (nid===null) return invalid('NID নম্বরটি যাচাই করুন।',{nid:'NID নম্বর ১০, ১৩ বা ১৭ অঙ্কে দিন।'});
  if (!name || name.length > 100 || /[\u0000-\u001f\u007f-\u009f]/u.test(name) ||
      !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u.test(number)) {
    return send(response, 400, regPage('সঠিক সদস্য নম্বর ও পূর্ণ নাম দিন।', fields));
  }
  const registration=memberRegistrationDetails(fields);
  if (!registration) return send(response,400,memberPage([], '', true, 'জন্মতারিখ, যোগদানের তারিখ ও দুইটি ঠিকানা যাচাই করুন।', 1, false, access.role, false, false, fields));
  const mobile = normalizeMemberMobile(fields.get('mobile'));
  const nomineeMobile = normalizeMemberMobile(fields.get('nominee_mobile'));
  const nomineeName=memberContactText(fields.get('nominee_name'),100);
  const relationship=memberContactText(fields.get('nominee_relationship'),60);
  if (!nomineeName || !relationship) return send(response,400,memberPage([], '', true, 'নমিনির পূর্ণ নাম ও সম্পর্ক দিন।', 1, false, access.role, false, false, fields));
  if (!mobile || !nomineeMobile) {
    return invalid('মোবাইল নম্বর যাচাই করুন।',{mobile:!mobile?'সদস্যের সচল মোবাইল নম্বর লিখুন।':'',nominee_mobile:!nomineeMobile?'নমিনির মোবাইল নম্বর লিখুন।':''});
  }
  const officerId = fields.get('officer_id') || '';
  if (officerId && !validRecordId(officerId)) {
    return send(response, 400, regPage('আদায়ের অফিসার আবার বেছে নিন।', fields));
  }
  let result;
  try { result=await query(
    (fields.get('admission_payment')==='now'?"SET vidyanidhi.pay_registration_fee='yes'; ":'')+
    'WITH actor AS MATERIALIZED (SELECT staff.society_id,staff.role,staff.can_manage_assignments FROM vidyanidhi.staff_accounts staff JOIN vidyanidhi.societies office ON office.id=staff.society_id '+
    'WHERE staff.enabled AND NOT staff.password_change_required AND staff.id = ' +
    session.accountId + " AND (staff.role = 'admin' OR vidyanidhi.has_permission(staff.society_id,staff.id,'member.create')) AND staff.society_id = " + singleSociety +
    (documentKey?' AND staff.allow_photo_sync AND office.mobile_photo_sync FOR SHARE OF staff,office':' FOR SHARE OF staff')+'), ' +
    // Optional collection officer, validated with the same scope as
    // saveAssignment (admin: manager/CO; manager with assignment permission:
    // own supervised CO only). An invalid choice creates nobody.
    (officerId
      ? 'officer AS (SELECT s.id,s.role FROM vidyanidhi.staff_accounts s JOIN actor ON actor.society_id=s.society_id ' +
        'WHERE s.id=' + officerId + ' AND s.enabled AND NOT s.password_change_required ' +
        "AND ((actor.role='admin' AND s.role IN ('manager','credit_officer')) " +
        "OR (actor.role='manager' AND actor.can_manage_assignments AND s.role='credit_officer' " +
        'AND s.supervising_manager_id=' + session.accountId + ')) FOR SHARE OF s), ' +
        'stamp AS MATERIALIZED (SELECT clock_timestamp() AS at), '
      : '') +
    'created AS (INSERT INTO vidyanidhi.members (society_id, member_number, full_name, mobile, nominee_mobile, nominee_name, nominee_relationship, birth_on, joined_on, current_address, permanent_address, registered_by, national_id, area,guardian_name) ' +
    'SELECT society_id, ' + [number,name,mobile,nomineeMobile,nomineeName,relationship].map(sqlText).concat(registration.map((value,index)=>sqlText(value)+(index<2?'::date':''))).join(', ') + ', ' + session.accountId + ', '+(nid?sqlText(nid):'NULL')+','+(area?sqlText(area):'NULL')+','+(guardian?sqlText(guardian):'NULL')+' FROM actor ' +
    (officerId ? 'WHERE EXISTS(SELECT 1 FROM officer) ' : '') +
    'ON CONFLICT DO NOTHING RETURNING society_id,id) ' +
    (officerId
      ? ', assigned AS (INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id,assigned_at,assigned_role) ' +
        'SELECT created.society_id,created.id,officer.id,stamp.at,officer.role FROM created CROSS JOIN officer CROSS JOIN stamp), ' +
        'assignment_log AS (INSERT INTO vidyanidhi.assignment_audit(society_id,member_id,actor_id,prior_officer_id,new_officer_id,changed_at) ' +
        'SELECT created.society_id,created.id,' + session.accountId + ',NULL,officer.id,stamp.at FROM created CROSS JOIN officer CROSS JOIN stamp) '
      : '') +
    (documentKey?', documents AS (INSERT INTO vidyanidhi.member_identity_documents(society_id,member_id,front_type,front_bytes,back_type,back_bytes) '+
      'SELECT society_id,id,'+sqlText(document.type)+",decode('"+document.photo.toString('base64')+"','base64'),"+sqlText(document.backType)+
      ",decode('"+document.back.toString('base64')+"','base64') FROM created) ":'')+
    "SELECT CASE WHEN EXISTS(SELECT 1 FROM created) THEN (SELECT id::text FROM created) " +
    (officerId ? "WHEN EXISTS(SELECT 1 FROM actor) AND NOT EXISTS(SELECT 1 FROM officer) THEN 'officer_invalid' " : '') +
    "WHEN EXISTS(SELECT 1 FROM actor) THEN 'duplicate' ELSE 'forbidden' END;"
    , documentKey?{timeout:8000}:undefined);
  } catch(error){
    if(fields.get('admission_payment')==='now' && ['42501','22023','23514'].includes(error.databaseCode))return send(response,409,regPage('আজ নগদ ভর্তি ফি নেওয়া যাচ্ছে না। কর্মদিবস ও অনুমতি যাচাই করুন অথবা পরে নেব বাছুন।',fields));
    throw error;
  }
  if (result === 'forbidden') return send(response, 403, render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
  if (result === 'officer_invalid') return send(response, 400, regPage('বেছে নেওয়া অফিসার এখন বরাদ্দ নেওয়ার জন্য সক্রিয় নন, অথবা বরাদ্দের অনুমতি নেই। সদস্য তৈরি হয়নি — অফিসার বদলে বা বরাদ্দ ছাড়া আবার চেষ্টা করুন।', fields));
  if (result === 'duplicate') return send(response, 409, regPage('এই সদস্য নম্বর বা NID আগে ব্যবহার হয়েছে।', fields));
  if (!validRecordId(result)) throw new Error('Member creation did not return an ID');
  if(documentKey) delete session.nidDocument;
  return redirect(response, '/members/profile?id=' + result + '&created=1');
}

const directoryPageSize = 10;
const memberDirectoryPageSize = 25; // Guide M3: 25 members per page

function staffLabel(staff, roleLabel=officeRoles[staff.role] || 'কর্মকর্তা') {
  return staff.display_name || 'নাম দেওয়া হয়নি ('+roleLabel+' #'+staff.id+')';
}

function renderMemberDirectory(rows, access, options) {
  const {role, canRegister, canCollect} = access;
  const {page, filters, officers, operator, accountId, qrReady, todayRegistrations = 0, todayNidRegistrations = 0, tabCounts = {}} = options;
  const savingsView = filters.view === 'savings';
  const number = new Intl.NumberFormat('bn-BD');
  const money = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const total = Number(rows[0]?.total_count || 0);
  const last = Math.max(1, Math.ceil(total/memberDirectoryPageSize));
  const href = (change = {}) => {
    const params = new URLSearchParams(Object.entries({...filters,...change}).filter(([,value]) => value));
    return '/members'+(params.size ? '?'+escapeHtml(params) : '');
  };
  const stat = (icon,label,value) => '<div><span class="directory-stat-icon" aria-hidden="true">'+icon+
    '</span><span><small>'+label+'</small><strong>'+value+'</strong></span></div>';
  // Officer totals cover the entire status group, never a narrower selection.
  const narrowed = Boolean(filters.q || filters.today || filters.loan || filters.incomplete || filters.mine || filters.officer);
  const hasFilter = narrowed || filters.former || filters.unassigned;
  const showUnassignedToggle = role==='admin' && !filters.officer &&
    (!filters.unassigned || narrowed || filters.former);
  const stats = stat('♧','এই তালিকায় মোট সদস্য',number.format(total)+' জন')+
    (narrowed || filters.unassigned ? [] : officers).filter(item => Number(item.member_count)>0).map(item => stat(item.role==='manager'?'◎':'♧',escapeHtml(item.display_name?.trim() || officeRoles[item.role]+' #'+item.id),number.format(item.member_count)+' জন সদস্য')).join('')+
    (savingsView ? '' : stat('▣','আজকের নিবন্ধন',number.format(todayRegistrations)+' জন'+
      (qrReady?'<span class="photo-desktop-label"> ('+number.format(todayNidRegistrations)+' NID QR) · QR প্রস্তুত</span>':'')));
  // Rendering never creates a transfer (the raw key cannot be recovered
  // from its stored hash); opening a QR is an explicit POST button.
  const qr = !savingsView && canRegister && access.photoSync ? '<details class="directory-qr"><summary><span class="photo-desktop-label">মোবাইল দিয়ে QR স্ক্যান করুন</span><span class="photo-mobile-label">ক্যামেরায় NID তুলুন</span></summary><div class="directory-qr-body">'+
    '<div><p><span class="photo-desktop-label">ফোনে NID-এর দুই পাশ পাঠান।</span><span class="photo-mobile-label">NID-এর সামনে ও পেছনের ছবি তুলুন।</span></p>'+photoQrButton('nid','','নতুন QR খুলুন')+'</div></div></details>' : '';
  const registrationAction = canRegister && !savingsView ?
    '<a class="directory-primary member-add-action" href="/members?register=1">＋ নতুন সদস্য যোগ করুন</a>' : '';
  const action=registrationAction;
  const statusFilters = [['','সব'],['regular','নিয়মিত'],['overdue','বকেয়া']];
  const tabCount = key => tabCounts[key]==null ? '' : ' <span class="tab-count">'+number.format(Number(tabCounts[key]))+'</span>';
  const tabs = statusFilters.map(([value,label])=>'<a href="'+href({loan:value,former:'',incomplete:'',page:''})+'"'+
    (!filters.former && !filters.incomplete && (filters.loan||'')===value?' aria-current="true"':'')+'>'+label+'</a>').join('')+
    (role!=='credit_officer'?'<a href="'+href({former:'1',loan:'',incomplete:'',page:''})+'"'+(filters.former?' aria-current="true"':'')+'>নিষ্ক্রিয়</a>':'');
  const moreFilters = '<nav class="member-extra-filters" aria-label="অন্যান্য সদস্য ফিল্টার">'+
    '<a href="'+href({loan:'no_loan',incomplete:'',page:''})+'"'+(filters.loan==='no_loan'?' aria-current="page"':'')+'>ঋণহীন'+tabCount('no_loan')+'</a>'+
    '<a href="'+href({incomplete:'1',loan:'',page:''})+'"'+(filters.incomplete?' aria-current="page"':'')+'>অসম্পূর্ণ'+tabCount('incomplete')+'</a></nav>';
  const officerSelect = role==='credit_officer' ? '' : '<select name="officer" aria-label="দায়িত্বপ্রাপ্ত অফিসার"><option value="">অফিসার: সবাই</option>'+
    officers.map(item => '<option value="'+escapeHtml(item.id)+'"'+(item.id===filters.officer?' selected':'')+'>'+
      escapeHtml(staffLabel(item))+' ('+number.format(item.member_count)+' জন)</option>').join('')+'</select>';
  const retainedFields = Object.entries(filters).filter(([key,value]) => key!=='q' && key!=='officer' && key!=='unassigned' && value)
    .map(([key,value]) => '<input type="hidden" name="'+key+'" value="'+escapeHtml(value)+'">').join('');
  const canEnter = row => canCollect && row.status==='active' && row.officer_id &&
    (row.officer_id===accountId || (access.sharedPc && (role==='manager'||role==='admin')));
  const showActions = rows.some(canEnter);
  const tableRows = rows.map((row,rowIndex) => {
    const id = escapeHtml(row.id);
    const profile = '/members/profile?id='+id;
    const photo = row.has_photo ? '<img class="directory-photo" loading="lazy" decoding="async" src="/members/photo?id='+id+'" alt="" width="36" height="36">' :
      '<span class="directory-photo" aria-hidden="true">'+escapeHtml(new Intl.Segmenter('bn').segment(row.full_name)[Symbol.iterator]().next().value?.segment ?? '')+'</span>';
    const officer = row.officer_name ? escapeHtml([...new Set([officeRoles[row.officer_role],row.officer_name.trim()].filter(Boolean))].join(' ')) : 'বরাদ্দ হয়নি';
    const active = row.status==='active';
    const status = active ? ({regular:'নিয়মিত',overdue:'বকেয়া',no_loan:'ঋণহীন'}[row.loan_state]) : memberStatuses[row.status];
    const cycles = Number(row.loan_cycles);
    const ordinal = ['', '১ম', '২য়', '৩য়', '৪র্থ'][cycles] || number.format(cycles)+'তম';
    const cycle = cycles ? ordinal+' ঋণ'+(row.loan_state==='no_loan'?' শেষ':'') : 'ঋণ নেই';
    const totalDots=Math.min(24,Number(row.installments)||0);
    const dots=totalDots?'<span class="installment-dots" aria-label="'+number.format(row.paid_installments)+'টি কিস্তি পরিশোধিত">'+Array.from({length:totalDots},(_,i)=>'<i class="'+(i<Number(row.paid_installments)?'paid':i<Number(row.paid_installments)+Number(row.late_installments||0)?'late':'')+'"></i>').join('')+'</span>':'';
    const progress = row.installments ? '<small>'+number.format(row.paid_installments)+'/'+number.format(row.installments)+' কিস্তি'+
      (row.late_installments?' · বকেয়া '+number.format(row.late_installments):'')+'</small>'+dots : '';
    const collectHref = canEnter(row) ? '/members/collection?id='+id : '';
    return '<tr data-motion="waterfall" style="--row-i:'+Math.min(rowIndex,14)+'" data-member-name="'+escapeHtml(row.full_name)+'" data-member-number="'+escapeHtml(row.member_number)+
      '" data-member-summary="'+escapeHtml(status+' · '+cycle+' · সঞ্চয় ৳'+money.format(Number(row.savings_balance)||0))+'" data-profile-href="'+profile+'"'+
      (collectHref?' data-collect-href="'+collectHref+'"':'')+'><td class="member-number-cell" data-label="সদস্য নম্বর">'+escapeHtml(row.member_number)+'</td><td data-label="নাম"><div class="directory-person">'+photo+'<div><a data-motion="flip-profile" href="'+profile+'">'+escapeHtml(row.full_name)+'</a>'+
       '<small>সদস্য নম্বর: '+escapeHtml(row.member_number)+(row.mobile_prefix?' · '+escapeHtml(row.mobile_prefix)+'-XXXXXX':'')+'</small>'+
      (row.officer_name?'<small>'+officer+'</small>':'')+'</div></div></td>'+
      '<td data-label="এলাকা"><div>'+escapeHtml(row.area||'—')+'<small class="member-officer-detail">'+officer+'</small></div></td>'+
      '<td data-label="সঞ্চয় স্থিতি"><a class="member-balance-link" aria-label="সঞ্চয় হিসাব · '+escapeHtml(row.full_name)+' · ৳'+money.format(Number(row.savings_balance))+'" href="/members/savings?id='+id+'">৳'+money.format(Number(row.savings_balance))+'</a></td>'+
      '<td data-label="ঋণ বাকি">'+(row.loan_balance==null?'—':bnTaka(row.loan_balance))+'<div class="member-loan-detail"><small>'+cycle+'</small>'+progress+'</div></td>'+
      '<td data-label="অবস্থা"><span class="directory-status '+(active?row.loan_state:'')+'">'+status+'</span>'+
      (active && row.fee_pending && (role==='admin'||row.officer_id===accountId||(role==='manager'&&row.supervising_manager_id===accountId)) && workspaceLinkAllowed(role,'/loans/new')?'<small>ভর্তি ফি বাকি</small>':'')+'</td>'+
      (collectHref?'<td class="member-row-actions" data-label="কাজ"><div class="directory-actions"><a class="directory-primary" href="'+collectHref+'">＋ এন্ট্রি করুন</a></div></td>':
        showActions?'<td class="member-row-actions" hidden style="display:none"></td>':'')+'</tr>';
  }).join('');
  const pages = [...new Set([1,2,3,4,page-1,page,page+1,last])].filter(value => value>=1 && value<=last).sort((a,b)=>a-b);
  const pageLink = (value,label) => '<a href="'+href({page:value})+'"'+(value===page?' aria-current="page"':'')+'>'+label+'</a>';
  const pagination = '<div class="directory-pagination"><span>'+(total?number.format((page-1)*memberDirectoryPageSize+1)+'–'+number.format((page-1)*memberDirectoryPageSize+rows.length)+' / '+number.format(total):'কোনো সদস্য পাওয়া যায়নি।')+
    '</span>'+(last>1?'<nav aria-label="সদস্য তালিকার পৃষ্ঠা">'+(page>1?pageLink(page-1,'‹'):'')+
    pages.map((value,i)=>(i && value-pages[i-1]>1?'<span>…</span>':'')+pageLink(value,number.format(value))).join('')+(page<last?pageLink(page+1,'পরের ›'):'')+'</nav>':'')+'</div>';
  const misc = [
    canRegister && !savingsView && '<a href="/members/nid">NID ফাইল আপলোড</a>',
    role==='admin' && !savingsView && '<a href="/members/import">পুরোনো সদস্য যোগ</a>',
    showUnassignedToggle && '<a href="'+href({unassigned:filters.unassigned?'':'1',page:''})+'">'+
      (filters.unassigned?'বরাদ্দ ফিল্টার সরান':'বরাদ্দ হয়নি'+tabCount('unassigned'))+'</a>',
    role==='manager' && '<a href="'+href({mine:filters.mine?'':'1'})+'">'+(filters.mine?'সকল সদস্য':'আমার বরাদ্দ')+'</a>',
  ].filter(Boolean).join(' · ');
  const headers = ['সদস্য নং','নাম','এলাকা','সঞ্চয়','ঋণ বাকি','অবস্থা'];
  if (showActions) headers.push('কাজ');
  const profile = '/admin/officer?id='+escapeHtml(accountId);
  const deskSession = '<a class="desk-identity" href="'+profile+'">'+(operator.has_photo?'<img src="/admin/officer/photo?id='+escapeHtml(accountId)+'" alt="">':'<span class="desk-avatar" aria-hidden="true">●</span>')+
    '<span><strong>'+escapeHtml(operator.display_name?.trim() || officeRoles[role])+'</strong>'+
    (operator.display_name?.trim() && operator.display_name.trim()!==officeRoles[role]?'<small>'+officeRoles[role]+'</small>':'')+'</span></a>'+
    '<form method="post" action="/logout"><button>লগ আউট</button></form>';
  const title = filters.view ? 'সঞ্চয় হিসাব — সদস্যভিত্তিক' : 'সদস্য';
  return renderWorkspace(title,'members',role,
    '<div class="video-member-directory"><div class="directory-filters"><nav class="directory-segments liquid-tabs" data-motion="liquid-tab" data-vt="member-tabs" aria-label="ঋণের অবস্থা">'+tabs+'</nav>'+
    (officerSelect?'<form class="member-officer-filter" action="/members" method="get">'+retainedFields+officerSelect+
      '<input type="hidden" name="q" value="'+escapeHtml(filters.q || '')+'"><noscript><button>ফিল্টার করুন</button></noscript></form>':'')+
    (filters.today?'<strong>আজকের নতুন সদস্য নিবন্ধন</strong>':'')+
    (hasFilter?
      '<a class="profile-link member-clear-filters" href="/members'+(filters.view?'?view=savings':'')+'">✕ সব ফিল্টার সরান</a>':'')+
    (action?'<div class="member-directory-action">'+action+'</div>':'')+'</div>'+
    '<section class="directory-frame">'+(tableRows?'<div class="directory-table-wrap"><table class="directory-table"><thead><tr>'+headers.map((label,index)=>'<th scope="col"'+(index===6?' class="member-row-actions"':'')+'>'+label+'</th>').join('')+
      '</tr></thead><tbody>'+tableRows+'</tbody></table></div>':'')+pagination+'</section>'+
    '<details class="directory-extra"><summary>সদস্যের পরিসংখ্যান ও অন্যান্য কাজ</summary>'+moreFilters+
    '<div class="member-directory-stats">'+stats+'</div>'+qr+
    (misc?'<p class="member-meta">'+misc+'</p>':'')+'</details></div>',
    {directory:{action:'',subtitle:'মোট '+number.format(total)+' জন সদস্য',memberSearch:filters},deskSession,navActive:filters.view?'savings':''});
}

async function members(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (request.method === 'POST') return await createMember(request, response, session, access);
  if (url.searchParams.has('register')) {
    if(!access.canRegister)return send(response,403,render('<p>সদস্য নিবন্ধনের অনুমতি প্রয়োজন।</p><p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>'));
    return send(response,200,memberPage([], '',true,'',1,false,access.role,access.canAssign,false,undefined,false,false,false,'সদস্যের তথ্য হাতে লিখুন।','',await assignableOfficers(session,access)));
  }

  const term = (url.searchParams.get('q') ?? '').replace(/\u0000/g, '').trim().normalize('NFC').slice(0, 100);
  const termSql = sqlText(term);
  const mine = access.role==='manager' && url.searchParams.get('mine')==='1';
  const unassigned = access.role==='admin' && url.searchParams.get('unassigned')==='1';
  const former = ['admin','manager'].includes(access.role) && url.searchParams.get('former')==='1';
  const incomplete = url.searchParams.get('incomplete')==='1';
  const statusClause = former ? "AND m.status<>'active' " : "AND m.status='active' ";
  const requestedOfficer=url.searchParams.get('officer');
  const requestedState=url.searchParams.get('loan');
  const loanState=['regular','overdue','no_loan'].includes(requestedState)?requestedState:'';
  const savingsOnly=url.searchParams.get('view')==='savings';
  const officerScope=access.role==='manager'?'AND (s.id='+session.accountId+" OR (s.role='credit_officer' AND s.supervising_manager_id="+session.accountId+'))':"AND s.role IN ('manager','credit_officer')";
  const officerOptions=(access.role==='admin'||access.role==='manager')?JSON.parse(await query("SELECT coalesce(json_agg(o ORDER BY o.display_name NULLS LAST,o.username),'[]'::json) FROM (SELECT s.id::text,s.username,s.display_name,s.role,(SELECT count(*)::text FROM vidyanidhi.member_assignments a JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id) WHERE (a.society_id,a.officer_id)=(s.society_id,s.id) AND a.released_at IS NULL "+statusClause+") AS member_count FROM vidyanidhi.staff_accounts s WHERE s.society_id="+singleSociety+" AND s.enabled "+officerScope+') o;')):[];
  const officerFilter=!unassigned && officerOptions.some(item=>item.id===requestedOfficer)?requestedOfficer:'';
  const rawPage = url.searchParams.get('page') ?? '1';
  const page = /^[1-9][0-9]{0,5}$/.test(rawPage) ? Number(rawPage) : 1;
  const todayOnly=!former && ['admin','manager'].includes(access.role) && url.searchParams.get('today')==='1';
  const todayClause=todayOnly?"AND m.status='active' AND (m.created_at AT TIME ZONE 'Asia/Dhaka')::date=(now() AT TIME ZONE 'Asia/Dhaka')::date ":"";
  const filters = {today:todayOnly?'1':'',q:term,officer:officerFilter,loan:loanState,view:savingsOnly?'savings':'',mine:mine?'1':'',former:former?'1':'',
    unassigned:unassigned?'1':'',incomplete:incomplete?'1':''};
  const phoneTerm=latinDigits(term).replace(/[+\s-]/g,'');
  const mobileSearch=/^[0-9]{4,15}$/.test(phoneTerm) ? " OR strpos(translate(coalesce(m.mobile,''),'০১২৩৪৫৬৭৮৯','0123456789'),"+sqlText(phoneTerm)+")>0" : '';
  const operator = JSON.parse(await query("SELECT json_build_object('display_name',s.display_name,'has_photo',s.photo_bytes IS NOT NULL) FROM vidyanidhi.staff_accounts s WHERE s.id="+session.accountId+" AND s.society_id="+singleSociety+" AND s.enabled AND NOT s.password_change_required;") || '{}');
  const rows = JSON.parse(await query(
    "SELECT coalesce(json_agg(m ORDER BY m.sort_number NULLS LAST,m.sort_label,m.sort_id), '[]'::json) FROM (" +
    "SELECT m.id::text AS id,m.id AS sort_id,m.member_number,m.full_name,m.area,m.status,m.photo_bytes IS NOT NULL AS has_photo,coalesce(o.display_name,o.username) AS officer_name," +
    "CASE WHEN translate(m.member_number,'০১২৩৪৫৬৭৮৯','0123456789') ~ '^[0-9]+$' THEN translate(m.member_number,'০১২৩৪৫৬৭৮৯','0123456789')::numeric END AS sort_number," +
    "translate(m.member_number,'০১২৩৪৫৬৭৮৯','0123456789') AS sort_label," +
    "assigned.officer_id::text,o.role AS officer_role,o.supervising_manager_id::text,m.registered_by::text,left(m.mobile,5) AS mobile_prefix, m.admission_fee_due_bdt IS NOT NULL AND m.admission_fee_journal_id IS NULL AS fee_pending, " +
    '(SELECT count(*)::text FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(m.society_id,m.id)) AS loan_cycles, ' +
    'stats.installments, stats.paid_installments, stats.late_installments, state.loan_state, ' +
    'CASE WHEN loan.application_id IS NOT NULL THEN round(greatest(coalesce(loan.legacy_principal_due,loan.principal_bdt)+loan.profit_bdt-paid.amount,0),2)::text END AS loan_balance, ' +
     '(SELECT round(coalesce(sum(s.opening_bdt+coalesce((SELECT sum(l.amount_bdt) FROM vidyanidhi.savings_receipt_postings p ' +
      'JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(p.society_id,p.journal_id) AND j.posted_at IS NOT NULL ' +
      'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id) AND l.side=\'credit\' AND l.account_code=\'member_savings_payable\' ' +
     'WHERE (p.society_id,p.savings_account_id)=(s.society_id,s.id)),0)-coalesce((SELECT sum(w.amount_bdt) FROM vidyanidhi.savings_withdrawals w ' +
      'WHERE (w.society_id,w.account_id)=(s.society_id,s.id)),0)),0),2)::text FROM vidyanidhi.savings_accounts s WHERE (s.society_id,s.member_id)=(m.society_id,m.id)) AS savings_balance ' +
     ',count(*) OVER()::text AS total_count FROM vidyanidhi.members AS m ' +
    'LEFT JOIN vidyanidhi.member_assignments AS assigned ON (assigned.society_id,assigned.member_id)=(m.society_id,m.id) AND assigned.released_at IS NULL ' +
    'LEFT JOIN vidyanidhi.staff_accounts AS o ON (o.society_id,o.id)=(assigned.society_id,assigned.officer_id) ' +
    'JOIN vidyanidhi.staff_accounts AS actor ON actor.society_id = m.society_id ' +
    'LEFT JOIN vidyanidhi.disbursed_loans loan ON (loan.society_id,loan.member_id)=(m.society_id,m.id) AND loan.settled_at IS NULL ' +
    "LEFT JOIN LATERAL (SELECT coalesce(sum(amount_bdt),0) AS amount FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(loan.society_id,loan.application_id) AND p.purpose='repayment') paid ON loan.application_id IS NOT NULL " +
    'LEFT JOIN LATERAL (SELECT count(*) AS installments,count(*) FILTER(WHERE running<=paid.amount) AS paid_installments,'+
    "count(*) FILTER(WHERE running>paid.amount AND due_on<(current_timestamp AT TIME ZONE 'Asia/Dhaka')::date) AS late_installments FROM ("+
    'SELECT due_on,sum(principal_bdt+profit_bdt) OVER(ORDER BY installment_no) AS running FROM vidyanidhi.loan_installments i '+
    'WHERE (i.society_id,i.application_id)=(loan.society_id,loan.application_id)) schedule) stats ON loan.application_id IS NOT NULL '+
    "CROSS JOIN LATERAL (SELECT CASE WHEN loan.application_id IS NULL THEN 'no_loan' WHEN stats.late_installments>0 THEN 'overdue' ELSE 'regular' END AS loan_state) state " +
    'WHERE actor.id = ' + session.accountId + ' AND actor.enabled AND NOT actor.password_change_required ' +
    'AND actor.society_id = ' + singleSociety +
    " AND (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND EXISTS (" +
    'SELECT 1 FROM vidyanidhi.member_assignments AS a WHERE a.society_id = m.society_id ' +
    'AND a.member_id = m.id AND a.officer_id = actor.id AND a.released_at IS NULL))) ' +
     (mine ? 'AND EXISTS (SELECT 1 FROM vidyanidhi.member_assignments own WHERE (own.society_id,own.member_id,own.officer_id)=(m.society_id,m.id,actor.id) AND own.released_at IS NULL) ' : '') +
    statusClause+
    todayClause + (unassigned ? 'AND NOT EXISTS (SELECT 1 FROM vidyanidhi.member_assignments current_assignment WHERE (current_assignment.society_id,current_assignment.member_id)=(m.society_id,m.id) AND current_assignment.released_at IS NULL) ' : '') +
    (incomplete ? 'AND '+memberIncompleteSql+' ' : '')+
    (officerFilter ? 'AND assigned.officer_id='+officerFilter+' ' : '')+
    (loanState ? 'AND state.loan_state='+sqlText(loanState)+' ' : '')+
    'AND (strpos(lower(normalize(m.full_name)), lower(normalize(' + termSql + '))) > 0 ' +
    "OR strpos(translate(lower(m.member_number),'০১২৩৪৫৬৭৮৯','0123456789'), translate(lower(" + termSql + "),'০১২৩৪৫৬৭৮৯','0123456789')) > 0"+mobileSearch+") " +
    'ORDER BY sort_number NULLS LAST,sort_label,m.id LIMIT '+memberDirectoryPageSize+' OFFSET ' + ((page - 1)*memberDirectoryPageSize) + ') AS m;'
  ));
  if (!rows.length && page>1) {
    const params=new URLSearchParams(Object.entries(filters).filter(([,value])=>value));
    return redirect(response,'/members'+(params.size?'?'+params:''));
  }
  // Tab counts: one count(*) FILTER query under the same role scope and
  // search/officer filters as the list, without the loan/incomplete tab itself.
  const tabCounts = JSON.parse(await query(
    "SELECT json_build_object('all',count(*)," +
    "'unassigned',count(*) FILTER (WHERE assigned.officer_id IS NULL " +
    (incomplete ? 'AND '+memberIncompleteSql+' ' : '') +
    (loanState ? 'AND state.loan_state='+sqlText(loanState)+' ' : '') + ")," +
    "'regular',count(*) FILTER (WHERE state.loan_state='regular')," +
    "'overdue',count(*) FILTER (WHERE state.loan_state='overdue')," +
    "'no_loan',count(*) FILTER (WHERE state.loan_state='no_loan')," +
    "'incomplete',count(*) FILTER (WHERE " + memberIncompleteSql + ")) " +
    'FROM vidyanidhi.members AS m ' +
    'LEFT JOIN vidyanidhi.member_assignments AS assigned ON (assigned.society_id,assigned.member_id)=(m.society_id,m.id) AND assigned.released_at IS NULL ' +
    'JOIN vidyanidhi.staff_accounts AS actor ON actor.society_id = m.society_id ' +
    'LEFT JOIN vidyanidhi.disbursed_loans loan ON (loan.society_id,loan.member_id)=(m.society_id,m.id) AND loan.settled_at IS NULL ' +
    "LEFT JOIN LATERAL (SELECT coalesce(sum(amount_bdt),0) AS amount FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(loan.society_id,loan.application_id) AND p.purpose='repayment') paid ON loan.application_id IS NOT NULL " +
    'LEFT JOIN LATERAL (SELECT count(*) FILTER(WHERE running>paid.amount AND due_on<(current_timestamp AT TIME ZONE \'Asia/Dhaka\')::date) AS late_installments FROM (' +
    'SELECT due_on,sum(principal_bdt+profit_bdt) OVER(ORDER BY installment_no) AS running FROM vidyanidhi.loan_installments i ' +
    'WHERE (i.society_id,i.application_id)=(loan.society_id,loan.application_id)) schedule) stats ON loan.application_id IS NOT NULL ' +
    "CROSS JOIN LATERAL (SELECT CASE WHEN loan.application_id IS NULL THEN 'no_loan' WHEN stats.late_installments>0 THEN 'overdue' ELSE 'regular' END AS loan_state) state " +
    'WHERE actor.id = ' + session.accountId + ' AND actor.enabled AND NOT actor.password_change_required ' +
    'AND actor.society_id = ' + singleSociety +
    " AND (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND EXISTS (" +
    'SELECT 1 FROM vidyanidhi.member_assignments AS a WHERE a.society_id = m.society_id ' +
    'AND a.member_id = m.id AND a.officer_id = actor.id AND a.released_at IS NULL))) ' +
    (mine ? 'AND EXISTS (SELECT 1 FROM vidyanidhi.member_assignments own WHERE (own.society_id,own.member_id,own.officer_id)=(m.society_id,m.id,actor.id) AND own.released_at IS NULL) ' : '') +
    statusClause +
    todayClause + (unassigned ? 'AND NOT EXISTS (SELECT 1 FROM vidyanidhi.member_assignments current_assignment WHERE (current_assignment.society_id,current_assignment.member_id)=(m.society_id,m.id) AND current_assignment.released_at IS NULL) ' : '') +
    (officerFilter ? 'AND assigned.officer_id='+officerFilter+' ' : '') +
    'AND (strpos(lower(normalize(m.full_name)), lower(normalize(' + termSql + '))) > 0 ' +
    "OR strpos(translate(lower(m.member_number),'০১২৩৪৫৬৭৮৯','0123456789'), translate(lower(" + termSql + "),'০১২৩৪৫৬৭৮৯','0123456789')) > 0"+mobileSearch+");"
  ) || '{}');
  const regStats = JSON.parse(await query(
    "SELECT json_build_object(" +
    "'today', (SELECT count(*) FROM vidyanidhi.members m WHERE m.society_id=" + singleSociety + " AND (m.created_at AT TIME ZONE 'Asia/Dhaka')::date=(now() AT TIME ZONE 'Asia/Dhaka')::date)," +
    "'today_nid', (SELECT count(*) FROM vidyanidhi.members m JOIN vidyanidhi.member_identity_documents d ON (d.society_id,d.member_id)=(m.society_id,m.id) WHERE m.society_id=" + singleSociety + " AND (m.created_at AT TIME ZONE 'Asia/Dhaka')::date=(now() AT TIME ZONE 'Asia/Dhaka')::date)" +
    ");"
  ) || '{"today":0,"today_nid":0}');
  return send(response,200,renderMemberDirectory(rows,{...access,canCollect:canCollectFrom(request,access)},{
    page,filters,officers:officerOptions,operator,accountId:String(session.accountId),
    qrReady:access.canRegister&&access.photoSync,
    tabCounts,
    todayRegistrations: Number(regStats.today || 0),
    todayNidRegistrations: Number(regStats.today_nid || 0),
  }));
}


function validRecordId(value) {
  return /^[1-9][0-9]{0,18}$/.test(value ?? '') && BigInt(value) <= 9223372036854775807n;
}

function assignmentPage(member, officers, notice, role, history) {
  const options = officers.map(officer => '<option value="' + escapeHtml(officer.id) + '"' +
    (officer.id === member.current_officer_id ? ' selected' : '') + '>' + escapeHtml(officer.email) + ' · ' + officeRoles[officer.role] + '</option>').join('') +
    (member.current_officer_id ? '<option value="release">বরাদ্দ তুলে নিন (কোনো অফিসার নয়)</option>' : '');
  return renderWorkspace('সদস্যের দায়িত্ব বণ্টন', 'members', role,
    '<p><strong>' + escapeHtml(member.full_name) + '</strong> · ' + escapeHtml(member.member_number) + '</p>' +
    (member.current_officer_email ? '<p>বর্তমান দায়িত্বে: ' + escapeHtml(member.current_officer_email) + '</p>' : '<p>এখনো দায়িত্ব দেওয়া হয়নি।</p>') +
    (notice ? '<p role="status">' + notice + '</p>' : '') +
    (officers.length || member.current_officer_id ? '<form method="post" action="/members/assignment?id=' + escapeHtml(member.id) + '">' +
      '<label for="officer">দায়িত্বপ্রাপ্ত কর্মকর্তা</label><select id="officer" name="officer" required>' +
      '<option value="">অফিসার বেছে নিন</option>' + options + '</select><button type="submit">দায়িত্ব সংরক্ষণ করুন</button></form>'
      : '<p>দায়িত্ব দেওয়ার জন্য সক্রিয় কর্মকর্তা নেই।</p>') +
    (history.length ? '<h3>বরাদ্দ পরিবর্তনের ইতিহাস</h3><ul>' + history.map(event => '<li>' +
      bnDateTime(event.changed) + ' · ' + escapeHtml(event.actor) + ' · ' +
      escapeHtml(event.prior ?? 'বরাদ্দ ছিল না') + ' → ' + escapeHtml(event.next ?? 'বরাদ্দ নেই') + '</li>').join('') + '</ul>' : '') +
    '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>');
}

async function saveAssignment(session, memberId, officerId, quick = null) {
  const members = quick ? quick.map(row=>row.member) : Array.isArray(memberId) ? memberId : [memberId];
  const plan=quick || members.map(member=>({member,officer:officerId,expected:null}));
  const values=plan.map(row=>'('+row.member+'::bigint,'+(row.officer??'NULL')+'::bigint,'+(row.expected??'NULL')+'::bigint)').join(',');
  const targets='(VALUES '+values+') AS targets(member_id,officer_id,expected_id)';
  // All interpolated IDs are either validated numeric inputs or database-issued session IDs.
  const statements = [
    'BEGIN;',
    'DO $assignment$',
    'DECLARE',
    '    society bigint;',
    '    actor_role text;',
    '    current_assignment bigint;',
    '    current_officer bigint;',
    '    target_role text;',
    '    target_officer bigint;',
    '    new_assignment bigint;',
    "    changes jsonb := '[]'::jsonb;",
    '    selected_member bigint;',
    '    locked_count integer;',
    '    transition_time timestamptz;',
    'BEGIN',
    "    PERFORM set_config('vidyanidhi.assignment_result', 'missing', true);",
    '    SELECT society_id, role INTO society, actor_role FROM vidyanidhi.staff_accounts WHERE id = ' + session.accountId +
      " AND enabled AND NOT password_change_required AND (role = 'admin' OR (role = 'manager' AND can_manage_assignments)) AND society_id = " + singleSociety + ' FOR SHARE;',
    "    IF NOT FOUND THEN PERFORM set_config('vidyanidhi.assignment_result', 'forbidden', true); RETURN; END IF;",
    '    SELECT count(*) INTO locked_count FROM (SELECT id FROM vidyanidhi.members WHERE id IN ('+members.join(',')+") AND society_id = society AND status='active' ORDER BY id FOR UPDATE) locked;",
    '    IF locked_count <> '+members.length+' THEN RETURN; END IF;',
    "    IF actor_role='manager' THEN",
    '      PERFORM 1 FROM vidyanidhi.staff_accounts s JOIN vidyanidhi.member_assignments a ON (s.society_id,s.id)=(a.society_id,a.officer_id) WHERE a.society_id=society AND a.member_id IN ('+members.join(',')+') AND a.released_at IS NULL ORDER BY s.id FOR SHARE OF s;',
    '      IF EXISTS (SELECT 1 FROM vidyanidhi.members m JOIN '+targets+' ON targets.member_id=m.id WHERE m.society_id=society AND (NOT '+managerAssignmentScope('m',session.accountId)+' OR (targets.officer_id IS NULL AND m.registered_by IS DISTINCT FROM '+session.accountId+'::bigint))) THEN',
    "        PERFORM set_config('vidyanidhi.assignment_result', 'forbidden', true); RETURN; END IF;",
    '    END IF;',
    '    SELECT count(*) INTO locked_count FROM (SELECT s.id FROM vidyanidhi.staff_accounts s WHERE s.id IN (SELECT targets.officer_id FROM '+targets+')'+
      " AND s.society_id=society AND s.enabled AND NOT s.password_change_required AND ((actor_role='admin' AND s.role IN ('manager','credit_officer')) OR (actor_role='manager' AND (s.id="+session.accountId+" OR (s.role='credit_officer' AND s.supervising_manager_id="+session.accountId+")))) ORDER BY s.id FOR SHARE) locked;",
    '    IF locked_count <> (SELECT count(DISTINCT targets.officer_id) FROM '+targets+") THEN PERFORM set_config('vidyanidhi.assignment_result', 'invalid_officer', true); RETURN; END IF;",
    ...(quick?[
      '    IF EXISTS (SELECT 1 FROM '+targets+' LEFT JOIN vidyanidhi.member_assignments a ON a.society_id=society AND a.member_id=targets.member_id AND a.released_at IS NULL',
      '      WHERE a.id IS DISTINCT FROM targets.expected_id AND (targets.officer_id IS NULL OR a.officer_id IS DISTINCT FROM targets.officer_id))',
      "    THEN PERFORM set_config('vidyanidhi.assignment_result','changed',true); RETURN; END IF;",
    ]:[]),
    '    FOR selected_member,target_officer,target_role IN SELECT targets.member_id,targets.officer_id,s.role FROM '+targets+
      ' LEFT JOIN vidyanidhi.staff_accounts s ON s.society_id=society AND s.id=targets.officer_id ORDER BY targets.member_id LOOP',
    '    SELECT id, officer_id INTO current_assignment, current_officer FROM vidyanidhi.member_assignments ' +
      'WHERE society_id = society AND member_id = selected_member AND released_at IS NULL FOR UPDATE;',
    '    IF current_officer IS DISTINCT FROM target_officer THEN',
    '        transition_time := clock_timestamp();',
    '        UPDATE vidyanidhi.member_assignments SET released_at = transition_time WHERE id = current_assignment;',
    '        new_assignment := NULL;',
    '        IF target_officer IS NOT NULL THEN',
    '            INSERT INTO vidyanidhi.member_assignments (society_id, member_id, officer_id, assigned_at, assigned_role) VALUES (society, selected_member, target_officer, transition_time, target_role) RETURNING id INTO new_assignment;',
    '        END IF;',
    '        INSERT INTO vidyanidhi.assignment_audit (society_id, member_id, actor_id, prior_officer_id, new_officer_id, changed_at) VALUES (society, selected_member, ' + session.accountId + ', current_officer, target_officer, transition_time);',
    ...(quick?["        changes := changes || jsonb_build_array(jsonb_build_object('member',selected_member::text,'expected',new_assignment::text,'officer',current_officer::text));"]:[]),
    '    END IF;',
    '    END LOOP;',
    "    PERFORM set_config('vidyanidhi.assignment_result', "+(quick?'changes::text':"'saved'")+", true);",
    'END;',
    '$assignment$;',
    "SELECT current_setting('vidyanidhi.assignment_result');",
    'COMMIT;',
  ];
  return query(statements.join('\n'));
}

async function memberAssignment(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!access.canAssign) return send(response, 403, render('<p>দায়িত্ব বণ্টনের অনুমতি প্রয়োজন।</p>'));

  const memberId = url.searchParams.get('id');
  if (!validRecordId(memberId)) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  let notice = url.searchParams.get('saved') === '1' ? 'দায়িত্ব সংরক্ষণ হয়েছে।'
    : url.searchParams.get('released') === '1' ? 'বরাদ্দ তুলে নেওয়া হয়েছে। সদস্য এখন কোনো অফিসারের বরাদ্দে নেই।' : '';
  let status = 200;

  if (request.method === 'POST') {
    if (!isFormPost(request)) return send(response, 403, render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    const fields = await readForm(request);
    const officerId = fields?.get('officer');
    if (officerId !== 'release' && !validRecordId(officerId)) {
      notice = 'একজন সক্রিয় কর্মকর্তা বেছে নিন।';
      status = 400;
    } else {
      const result = await saveAssignment(session, memberId, officerId === 'release' ? null : officerId);
      if (result === 'saved') return redirect(response,
        '/members/assignment?id=' + memberId + (officerId === 'release' ? '&released=1' : '&saved=1'));
      if (result === 'forbidden') return send(response, 403, render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
      if (result === 'missing') return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
      notice = officerId === 'release' ? 'বরাদ্দ তোলা যায়নি। আবার চেষ্টা করুন।'
        : 'বেছে নেওয়া অফিসার এখন দায়িত্ব নেওয়ার জন্য সক্রিয় নেই।';
      status = 400;
    }
  }

  const details = await query(
    'SELECT row_to_json(details) FROM (SELECT m.id::text, m.member_number, m.full_name, ' +
    'a.officer_id::text AS current_officer_id, o.username AS current_officer_email ' +
    'FROM vidyanidhi.members m LEFT JOIN vidyanidhi.member_assignments a ' +
    'ON a.society_id = m.society_id AND a.member_id = m.id AND a.released_at IS NULL ' +
    'LEFT JOIN vidyanidhi.staff_accounts o ON o.id = a.officer_id AND o.society_id = m.society_id ' +
    'WHERE m.id = ' + memberId + ' AND m.society_id = ' + singleSociety +
    (access.role === 'manager' ? ' AND o.supervising_manager_id=' + session.accountId : '') + ') details;'
  );
  if (!details) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const officers = JSON.parse(await query(
    "SELECT coalesce(json_agg(o ORDER BY o.email), '[]'::json) FROM (" +
    'SELECT id::text, username AS email, role FROM vidyanidhi.staff_accounts WHERE enabled AND NOT password_change_required ' +
    'AND society_id = ' + singleSociety +
    (access.role === 'manager' ? " AND role='credit_officer' AND supervising_manager_id=" + session.accountId : " AND role IN ('manager','credit_officer')") + ') o;'
  ));
  const history = JSON.parse(await query(
    "SELECT coalesce(json_agg(recent),'[]'::json) FROM (SELECT to_char(a.changed_at AT TIME ZONE 'Asia/Dhaka','YYYY-MM-DD HH24:MI') AS changed," +
    ' actor.username AS actor, prior.username AS prior, next.username AS next FROM vidyanidhi.assignment_audit a ' +
    'JOIN vidyanidhi.staff_accounts actor ON (actor.society_id,actor.id)=(a.society_id,a.actor_id) ' +
    'LEFT JOIN vidyanidhi.staff_accounts next ON (next.society_id,next.id)=(a.society_id,a.new_officer_id) ' +
    'LEFT JOIN vidyanidhi.staff_accounts prior ON (prior.society_id,prior.id)=(a.society_id,a.prior_officer_id) ' +
    'WHERE a.society_id=' + singleSociety + ' AND a.member_id=' + memberId +
    (access.role === 'manager' ? ' AND a.actor_id=' + session.accountId : '') + ' ORDER BY a.id DESC LIMIT 20) recent;'
  ));
  return send(response, status, assignmentPage(JSON.parse(details), officers, notice, access.role, history));
}


function normalizedAmount(value, allowZero = false) {
  let amount = (value ?? '').trim().replace(/[০-৯]/g, digit => String('০১২৩৪৫৬৭৮৯'.indexOf(digit)));
  if (/^[1-9][0-9]?(?:,[0-9]{2})*,[0-9]{3}(?:\.[0-9]{1,2})?$/.test(amount)) amount = amount.replaceAll(',','');
  if (!/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,2})?$/.test(amount) || (!allowZero && Number(amount) === 0)) return null;
  return amount;
}

function collectionSuccess(receipt, amount, message, next) {
  const money = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  return '<section class="collection-success" data-notice="জমা হয়েছে ৳'+money.format(Number(amount))+' · রসিদ নং '+escapeHtml(bnNum(receipt))+'" data-motion="receipt-print" aria-label="সফল আদায়"><span class="success-particles" aria-hidden="true">'+'<i></i>'.repeat(12)+'</span><p role="status"><strong><span class="collection-success-icon" aria-hidden="true">✓</span> ৳'+
    money.format(Number(amount))+' আদায় সংরক্ষিত</strong> · '+escapeHtml(message)+'</p><div>'+
    '<a href="/print/receipt?id='+escapeHtml(receipt)+'&amp;from=desk">রসিদ প্রিন্ট</a>'+
    '<a href="'+next+'">পরের সদস্য বাছুন</a></div></section>';
}

// Real reason a collection was refused, from facts the server can check.
// Allocation itself is unchanged: D1 one full installment, surplus to savings;
// D2 less than one installment goes entirely to savings.
function collectionDenialMessage(facts = {}) {
  if (!facts.member_exists) return 'এই সদস্য পাওয়া যায়নি। সদস্য তালিকা থেকে আবার বেছে নিন।';
  if (facts.member_status && facts.member_status !== 'active') return 'এই সদস্য এখন সক্রিয় নেই, তাই আদায় নেওয়া যাচ্ছে না।';
  if (!facts.current_assignment_id) return 'এই সদস্যের এখনো কোনো অফিসারের কাছে বরাদ্দ হয়নি। আগে সদস্য বরাদ্দ করুন, তারপর আদায় নিন।';
  if (facts.assignment_id && String(facts.assignment_id) !== String(facts.current_assignment_id)) {
    return 'এই সদস্যের বরাদ্দ বদলে গেছে। আদায়ের ফর্মটি আবার খুলে বর্তমান অফিসার যাচাই করে জমা দিন।';
  }
  const own = String(facts.current_officer_id) === String(facts.actor_id);
  if (!own && facts.actor_role === 'credit_officer') {
    return 'এই সদস্য অন্য অফিসারের দায়িত্বে আছেন, তাই আপনার অ্যাকাউন্ট থেকে তাঁর আদায় নেওয়া যাবে না। দায়িত্বপ্রাপ্ত অফিসারকে দিয়ে এন্ট্রি করান।';
  }
  if (!own && (facts.actor_role === 'manager' || facts.actor_role === 'admin') && !facts.shared_pc_mode) {
    return 'মাল্টি-অফিসার মোড বন্ধ আছে, তাই অন্য অফিসারের সদস্যের আদায় ' +
      (facts.actor_role === 'manager' ? 'ম্যানেজার' : 'অ্যাডমিন') +
      ' হিসেবে নেওয়া যাচ্ছে না। অ্যাডমিনকে ১টি পিসি মাল্টি-অফিসার মোড চালু করতে বলুন, অথবা দায়িত্বপ্রাপ্ত অফিসারকে দিয়ে এন্ট্রি করান।';
  }
  if (facts.actor_role === 'manager' && facts.can_collect_members === false) {
    return 'ম্যানেজারের আদায় নেওয়ার অনুমতি বন্ধ আছে। অ্যাডমিনকে অফিসার পারমিশন থেকে অনুমতি চালু করতে বলুন।';
  }
  if (facts.device_allowed === false) {
    return 'এই মাধ্যম থেকে আদায় নেওয়ার অনুমতি বন্ধ আছে। অ্যাডমিনকে অফিসার পারমিশন থেকে ' +
      (facts.device === 'mobile' ? 'মোবাইল' : 'ডেস্কটপ') + ' আদায়ের অনুমতি চালু করতে বলুন।';
  }
  return 'সদস্যের বরাদ্দ বা আদায়ের অনুমতি বদলে গেছে। আদায়ের ফর্মটি আবার খুলে যাচাই করে জমা দিন।';
}

function collectionPermissionMessage(request, access) {
  if (access.canCollect && !access[collectionDevice(request)]) {
    return collectionDenialMessage({member_exists:true,current_assignment_id:'1',current_officer_id:'1',actor_id:'1',
      actor_role:access.role,device_allowed:false,device:collectionDevice(request)});
  }
  if (access.role === 'admin' && !access.sharedPc) {
    return 'মাল্টি-অফিসার মোড বন্ধ আছে, তাই অ্যাডমিন সরাসরি আদায় নিতে পারবেন না। সেটিংস থেকে ১টি পিসি মাল্টি-অফিসার মোড চালু করুন, অথবা দায়িত্বপ্রাপ্ত অফিসারকে দিয়ে এন্ট্রি করান।';
  }
  if (access.role === 'manager') {
    return 'ম্যানেজারের আদায় নেওয়ার অনুমতি বন্ধ আছে। অ্যাডমিনকে অফিসার পারমিশন থেকে অনুমতি চালু করতে বলুন।';
  }
  return 'এই অ্যাকাউন্টে আদায় নেওয়ার অনুমতি নেই। অ্যাডমিনকে অফিসার পারমিশন যাচাই করতে বলুন।';
}

async function collectionDenial(session, request, memberId, assignmentId) {
  const device = collectionDevice(request);
  const channel = device === 'mobile' ? 'allow_mobile_collection' : 'allow_desktop_collection';
  const raw = await query(
    "SELECT json_build_object('member_exists',m.id IS NOT NULL,'member_status',m.status," +
    "'current_assignment_id',a.id::text,'current_officer_id',a.officer_id::text,'assignment_id'," +
    (validRecordId(assignmentId) ? "'" + assignmentId + "'" : 'NULL') +
    ",'actor_id',actor.id::text,'actor_role',actor.role,'shared_pc_mode',soc.shared_pc_mode," +
    "'can_collect_members',actor.can_collect_members,'device_allowed',actor." + channel + ",'device','" + device + "') " +
    'FROM vidyanidhi.staff_accounts actor JOIN vidyanidhi.societies soc ON soc.id=actor.society_id ' +
    'LEFT JOIN vidyanidhi.members m ON (m.society_id,m.id)=(actor.society_id,' + memberId + ') ' +
    'LEFT JOIN vidyanidhi.member_assignments a ON (a.society_id,a.member_id)=(m.society_id,m.id) AND a.released_at IS NULL ' +
    'WHERE actor.id=' + session.accountId + ' AND actor.society_id=' + singleSociety + ';');
  return collectionDenialMessage(raw ? JSON.parse(raw) : {});
}

function allocationConfirmed(fields) {
  return fields.getAll('allocation_confirmed').some(value => value === '1' || value === 'on');
}

// True when the D1 split needs explicit confirmation: amount >= 2 x next due.
async function allocationConfirmationNeeded(memberId, amount) {
  const due = await query(
    'SELECT (SELECT greatest(least(r.total-r.paid,r.amount),0)::text FROM (' +
    'SELECT i.installment_no,i.principal_bdt+i.profit_bdt AS amount,' +
    'sum(i.principal_bdt+i.profit_bdt) OVER (ORDER BY i.installment_no) AS total,' +
    "(SELECT coalesce(sum(p.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment') AS paid " +
    'FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.loan_installments i ON (i.society_id,i.application_id)=(d.society_id,d.application_id) ' +
    'WHERE (d.society_id,d.member_id)=(' + singleSociety + ',' + memberId + ') AND d.settled_at IS NULL) r ' +
    'WHERE r.total>r.paid ORDER BY r.installment_no LIMIT 1);');
  const duePaisa = Math.round(Number(due || 0) * 100);
  return duePaisa > 0 && Math.round(Number(amount) * 100) >= duePaisa * 2;
}

// Member figures shown before taking money: arrears count, loan remaining, savings.
function memberArrearsCountSql(society, member) {
  return "(SELECT count(*) FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.loan_installments i " +
    "ON (i.society_id,i.application_id)=(d.society_id,d.application_id) " +
    "WHERE (d.society_id,d.member_id)=(" + society + "," + member + ") AND d.settled_at IS NULL " +
    "AND i.due_on<(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date " +
    "AND (SELECT sum(j.principal_bdt+j.profit_bdt) FROM vidyanidhi.loan_installments j " +
    "WHERE (j.society_id,j.application_id)=(i.society_id,i.application_id) AND j.installment_no<=i.installment_no) " +
    "> (SELECT coalesce(sum(p.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings p " +
    "WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment'))";
}
function memberLoanRemainingSql(society, member) {
  return "(SELECT CASE WHEN EXISTS(SELECT 1 FROM vidyanidhi.disbursed_loans x WHERE (x.society_id,x.member_id)=(" +
    society + "," + member + ") AND x.settled_at IS NULL) THEN round(coalesce(sum(greatest(sched.total-sched.paid,0)),0),2)::text END " +
    "FROM (SELECT sum(i.principal_bdt+i.profit_bdt) AS total," +
    "(SELECT coalesce(sum(p.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings p " +
    "WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment') AS paid " +
    "FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.loan_installments i " +
    "ON (i.society_id,i.application_id)=(d.society_id,d.application_id) " +
    "WHERE (d.society_id,d.member_id)=(" + society + "," + member + ") AND d.settled_at IS NULL " +
    "GROUP BY d.society_id,d.application_id) sched)";
}
function memberSavingsBalanceSql(society, member) {
  return "(SELECT round(coalesce(sum(s.opening_bdt+coalesce((SELECT sum(l.amount_bdt) " +
    "FROM vidyanidhi.savings_receipt_postings p " +
    "JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(p.society_id,p.journal_id) AND j.posted_at IS NOT NULL " +
    "JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id) " +
    "AND l.side='credit' AND l.account_code='member_savings_payable' " +
    "WHERE (p.society_id,p.savings_account_id)=(s.society_id,s.id)),0)" +
    "-coalesce((SELECT sum(w.amount_bdt) FROM vidyanidhi.savings_withdrawals w " +
    "WHERE (w.society_id,w.account_id)=(s.society_id,s.id)),0)),0),2)::text " +
    "FROM vidyanidhi.savings_accounts s WHERE (s.society_id,s.member_id)=(" + society + "," + member + "))";
}

function collectionPage(member, records = [], requestId = randomUUID(), message = '', failed = false, role = 'credit_officer', purpose = 'regular', saved = null, draftAmount = '', amountError = '') {
  const amountFeedback = fieldError('amount',amountError);
  const bnCount = new Intl.NumberFormat('bn-BD');
  const bnMoney = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const memberInfo = '<dl class="collection-member-info" aria-label="সদস্যের বর্তমান হিসাব">' +
    '<div><dt>বকেয়া কিস্তি</dt><dd>' + (Number(member.arrears_count)>0 ? bnCount.format(Number(member.arrears_count))+' কিস্তি' : 'নেই') + '</dd></div>' +
    '<div><dt>ঋণ বাকি</dt><dd>' + (member.loan_remaining==null ? 'নেই' : '৳'+bnMoney.format(Number(member.loan_remaining))) + '</dd></div>' +
    '<div><dt>সঞ্চয়</dt><dd>' + (member.savings_balance==null ? 'তথ্য নেই' : '৳'+bnMoney.format(Number(member.savings_balance))) + '</dd></div></dl>';
  const history = records.length ? '<h3>সাম্প্রতিক আদায়</h3><ul>' + records.map(item =>
    '<li><a href="/print/receipt?id=' + escapeHtml(item.id) + '">রসিদ ' + bnNum(item.id) + '</a> · ' + bnTaka(item.amount) + ' · ' + bnDay(item.day) + '</li>').join('') +
    '</ul>' : emptyState('▤','এখনো কোনো আদায় দেখা যাচ্ছে না।');
  const operatorIdentity = member.operator_name
    ? '<p class="collection-operator">এখন সক্রিয় অফিসার: <strong>' + escapeHtml(member.operator_name) +
      '</strong> · ' + escapeHtml(officeRoles[role] || '') + '</p>' : '';
  const deskSession = member.operator_name
    ? '<a class="desk-identity" href="/admin/officer?id=' + escapeHtml(member.operator_id || '') + '">' +
      (member.operator_photo ? '<img src="/admin/officer/photo?id=' + escapeHtml(member.operator_id || '') + '" alt="">'
        : '<span class="desk-avatar" aria-hidden="true">●</span>') +
      '<span><strong>' + escapeHtml(member.operator_name) + '</strong><small>' + escapeHtml(officeRoles[role] || '') +
      '</small></span></a><form method="post" action="/logout"><button>লগ আউট</button></form>' : '';
  const entry =
    '<form action="/members/collection?id=' + escapeHtml(member.id) + '" method="post">' +
    '<input type="hidden" name="request_id" value="' + escapeHtml(requestId) + '"><input type="hidden" name="assignment_id" value="'+escapeHtml(member.assignment_id)+'">' +
    (member.fund_due?'<label for="collection-purpose">আদায়ের খাত</label><select id="collection-purpose" name="purpose">'+
      '<option value="regular">কিস্তি / সঞ্চয়</option><option value="fund"'+(purpose==='fund'?' selected':'')+'>ঝুঁকি/বীমা তহবিল</option></select>':'')+
    '<label for="amount">আদায়ের পরিমাণ (৳)</label><input id="amount" name="amount" inputmode="decimal" autocomplete="off" maxlength="20" value="'+escapeHtml(draftAmount)+'" required'+amountFeedback.attributes+'>'+amountFeedback.text+
    '<div class="amount-presets" role="group" aria-label="দ্রুত পরিমাণ">' +
    (Number(member.installment_due)>0?'<button type="button" data-preset-amount="'+escapeHtml(member.installment_due)+'">কিস্তি ৳'+bnMoney.format(Number(member.installment_due))+'</button>':'') +
    [500,1000].filter(amount=>amount!==Number(member.installment_due)).map(amount=>
      '<button type="button" data-preset-amount="'+amount+'">৳'+bnMoney.format(amount)+'</button>').join('')+'</div>'+
    '<span class="aday-vessels" data-motion="money-flow" aria-hidden="true"><span class="vessel vessel-in"><i data-vessel="installment" style="--fill:0"></i></span><span class="vessel vessel-save"><i data-vessel="savings" style="--fill:0"></i></span></span>'+
    '<output class="collection-allocation" id="allocation-preview" aria-live="polite" data-due="'+escapeHtml(member.installment_due??'0')+'" data-arrears="'+escapeHtml(member.arrears_count??'0')+'"></output>'+
    '<p class="member-meta">টাকার ভাগ: এক রসিদে সর্বোচ্চ একটি পূর্ণ কিস্তি কাটবে — একাধিক কিস্তি বকেয়া থাকলেও বাকি টাকা সঞ্চয়ে যাবে। ' +
    'কিস্তির চেয়ে কম জমা দিলে পুরো টাকাই সঞ্চয়ে যাবে। জমা কিস্তির দ্বিগুণ বা বেশি হলে নিচের ঘরে টিক দিয়ে এই ভাগ নিশ্চিত করুন।</p>' +
    '<label class="allocation-confirm"><input type="checkbox" name="allocation_confirmed" value="1"> আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি</label>'+
    '<button type="submit" data-motion="drag-confirm">আদায় সংরক্ষণ করুন</button></form><script>'+allocationPreviewScript+'</script>';
  const content = saved
    ? collectionSuccess(saved.id,saved.amount,message,'/collection?focus=search#collection-member-search')
    : memberInfo+operatorIdentity+
      (message ? '<p role="' + (failed ? 'alert' : 'status') + '">' + message + '</p>' : '')+
      entry+history+'<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>';
  return renderWorkspace('সদস্যের টাকা আদায়', 'collection', role,
    '<header class="collection-member-heading"><div><h2>' + escapeHtml(member.full_name) + '</h2><p>সদস্য নম্বর · ' + escapeHtml(member.member_number) + '</p></div>' +
    (Number(member.installment_due)>0?'<span class="collection-due">পরের কিস্তির বাকি · ৳' + bnMoney.format(Number(member.installment_due)) + '</span>':'<span class="collection-due">বর্তমানে কিস্তির বকেয়া নেই</span>')+'</header>'+((member.admission_fee_due_bdt&&!member.admission_fee_journal_id)?admissionFeePanel(member,member.id,role):'')+content, {deskSession});
}

function recordOfficeCollection(session, memberId, assignmentId, requestId, amount, purpose, source) {
  const channel=source==='mobile'?'allow_mobile_collection':'allow_desktop_collection';
  return query([
    'BEGIN;',
    "SELECT pg_advisory_xact_lock(hashtextextended('member_collection:' || "+singleSociety+" || ':' || '"+requestId+"'::uuid::text, 0));",
    'WITH actor AS MATERIALIZED (SELECT a.society_id,a.id,a.role,s.shared_pc_mode FROM vidyanidhi.staff_accounts a JOIN vidyanidhi.societies s ON s.id=a.society_id',
    'WHERE a.id='+session.accountId+' AND a.society_id='+singleSociety+' AND a.enabled AND NOT a.password_change_required AND a.'+channel,
    "AND (a.role='credit_officer' OR (a.role='manager' AND a.can_collect_members) OR (a.role='admin' AND s.shared_pc_mode)) FOR SHARE OF a,s),",
    'retry AS MATERIALIZED (SELECT c.id::text FROM actor JOIN vidyanidhi.member_collections c USING(society_id)',
    'JOIN vidyanidhi.member_assignments ma ON (ma.society_id,ma.id)=(c.society_id,c.assignment_id)',
    "WHERE c.request_id='"+requestId+"'::uuid AND c.assignment_id="+assignmentId+' AND ma.member_id='+memberId,
    'AND coalesce(c.recorded_by,ma.officer_id)=actor.id AND c.amount_bdt='+amount+' AND c.purpose='+sqlText(purpose)+' AND c.entry_source='+sqlText(source)+'),',
    "active_member AS MATERIALIZED (SELECT m.society_id,m.id FROM actor JOIN vidyanidhi.members m USING(society_id) WHERE m.id="+memberId+" AND m.status='active' FOR SHARE OF m),",
    'target AS MATERIALIZED (SELECT ma.officer_id,actor.society_id,actor.id FROM active_member JOIN actor USING(society_id)',
    'JOIN vidyanidhi.member_assignments ma ON (ma.society_id,ma.member_id)=(active_member.society_id,active_member.id)',
    'WHERE ma.id='+assignmentId+' AND ma.released_at IS NULL',
    "AND NOT EXISTS(SELECT 1 FROM vidyanidhi.member_collections c WHERE c.society_id=actor.society_id AND c.request_id='"+requestId+"'::uuid)",
    "AND (ma.officer_id=actor.id OR (actor.shared_pc_mode AND actor.role IN ('manager','admin'))) FOR SHARE OF ma)",
    'SELECT id FROM retry UNION ALL SELECT vidyanidhi.record_member_collection(society_id,officer_id,'+
    memberId+",'"+requestId+"'::uuid,"+amount+','+sqlText(purpose)+','+sqlText(source)+',id)::text FROM target;',
    'COMMIT;',
  ].join(' '));
}

async function memberCollection(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!canCollectFrom(request,access)) return send(response,403,render('<p>'+collectionPermissionMessage(request,access)+'</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a> · <a href="/members">সদস্য তালিকা</a></p>'));

  const memberId = url.searchParams.get('id');
  if (!validRecordId(memberId)) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));

  if (request.method === 'POST' && !isFormPost(request)) {
    return send(response, 403, render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
  }
  const fields = request.method === 'POST' ? await readForm(request) : null;
  if (request.method === 'POST' && !fields) return send(response, 413, render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
  const requestId = fields?.get('request_id');
  const assignmentId = fields?.get('assignment_id');
  const returnToDesk=fields?.get('return_to')==='desk';
  const purpose = fields?.get('purpose') ?? 'regular';
  const amount = fields && normalizedAmount(fields.get('amount'));
  const validRequest = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId ?? '');
  let status = 200;
  let message = '';

  if (request.method === 'POST') {
    if(!validRecordId(assignmentId))return send(response,409,render('<p>আদায়ের ফর্মটি আবার খুলে সদস্যের বর্তমান অফিসার যাচাই করুন।</p><p><a href="/members/collection?id='+memberId+'">আদায়ের ফর্ম খুলুন</a></p>'));
    if (!amount || !validRequest || !['regular','fund'].includes(purpose)) {
      status = 400;
      message = 'টাকার পরিমাণ সঠিকভাবে লিখুন। দশমিকের পরে সর্বোচ্চ দুই ঘর দিন।';
    } else if (purpose === 'regular' && !allocationConfirmed(fields) &&
        await allocationConfirmationNeeded(memberId, amount)) {
      status = 400;
      message = 'জমার পরিমাণ কিস্তির দ্বিগুণ বা বেশি। একটি কিস্তি কেটে বাকি টাকা সঞ্চয়ে যাবে — সদস্যকে এই ভাগ জানিয়ে নিশ্চিতকরণের ঘরে টিক দিন, তারপর আবার জমা দিন।';
    } else {
      let receipt;
      try {
        receipt = await recordOfficeCollection(session,memberId,assignmentId,requestId,amount,purpose,collectionDevice(request));
      } catch (error) {
        if (error.databaseCode === '42501') return send(response, 403, render('<p>'+await collectionDenial(session,request,memberId,assignmentId)+'</p><p><a href="/members/collection?id='+memberId+'">আদায়ের ফর্ম খুলুন</a> · <a href="/collection">দৈনিক আদায়</a></p>'));
        if (error.databaseCode === '23514') return send(response, 409, render('<p>আজ ছুটি অথবা দিনের হিসাব বন্ধ। নতুন আদায় নেওয়া যাচ্ছে না।</p>'));
        if (!['22023','P0001'].includes(error.databaseCode)) throw error;
        status = 409;
        message = error.databaseCode==='P0001'?'আপৎকালীন তহবিলের বকেয়া বা আদায়ের পরিমাণ যাচাই করুন।':'এই ফর্ম থেকে ভিন্ন তথ্য দিয়ে আগে আদায় হয়েছে। নতুন ফর্মে আবার দিন।';
      }
      if (status === 200) {
        if (!validRecordId(receipt)) return send(response,409,render('<p>'+await collectionDenial(session,request,memberId,assignmentId)+'</p><p><a href="/members/collection?id='+memberId+'">আদায়ের ফর্ম খুলুন</a> · <a href="/collection">দৈনিক আদায়</a></p>'));
        return redirect(response, returnToDesk?'/collection?receipt='+receipt:'/members/collection?id=' + memberId + '&receipt=' + receipt);
      }
    }
  }

  const member = await query(
    'SELECT row_to_json(m) FROM (SELECT m.id::text, m.full_name, m.member_number,m.admission_fee_due_bdt::text,m.admission_fee_journal_id::text,a.id::text AS assignment_id,actor.id::text AS operator_id,coalesce(actor.display_name,actor.username) AS operator_name,actor.photo_bytes IS NOT NULL AS operator_photo, (SELECT greatest(least(r.total-r.paid,r.amount),0)::text FROM ('+
    'SELECT i.installment_no,i.principal_bdt+i.profit_bdt AS amount,sum(i.principal_bdt+i.profit_bdt) OVER (ORDER BY i.installment_no) AS total,'+
    "(SELECT coalesce(sum(p.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='repayment') AS paid "+
    'FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.loan_installments i ON (i.society_id,i.application_id)=(d.society_id,d.application_id) '+
    'WHERE (d.society_id,d.member_id)=(m.society_id,m.id) AND d.settled_at IS NULL) r WHERE r.total>r.paid ORDER BY r.installment_no LIMIT 1) AS installment_due, '+
    memberArrearsCountSql('m.society_id','m.id')+' AS arrears_count, '+
    memberLoanRemainingSql('m.society_id','m.id')+' AS loan_remaining, '+
    memberSavingsBalanceSql('m.society_id','m.id')+' AS savings_balance, EXISTS ('+
    'SELECT 1 FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(m.society_id,m.id) '+
    "AND d.insurance_collected_at IS NULL AND d.emergency_fund_bdt>(SELECT coalesce(sum(p.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id) AND p.purpose='fund')) AS fund_due FROM vidyanidhi.members m "+
    'JOIN vidyanidhi.member_assignments a ON a.society_id = m.society_id AND a.member_id = m.id ' +
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id = m.society_id AND actor.id = ' + session.accountId + ' ' +
    'JOIN vidyanidhi.societies soc ON soc.id = m.society_id ' +
    'WHERE m.id = ' + memberId + ' AND m.society_id = ' + singleSociety + " AND m.status='active' AND a.released_at IS NULL " +
    "AND (a.officer_id = actor.id OR (soc.shared_pc_mode AND actor.role IN ('manager','admin')))) m;"
  );
  if (!member) return send(response, 404, render('<p>আপনার দায়িত্বে এই সদস্য পাওয়া যায়নি। '+(access.role==='admin'?'সদস্য বরাদ্দ না থাকলে আগে বরাদ্দ করুন।':'সদস্য বরাদ্দ না থাকলে অ্যাডমিনকে বরাদ্দ করতে বলুন।')+'</p><p>'+(access.role==='admin'?'<a href="/members/quick-assignment">সদস্য বরাদ্দ</a> · ':'')+'<a href="/collection">দৈনিক আদায়</a> · <a href="/members">সদস্য তালিকা</a></p>'));
  const records = JSON.parse(await query(
    "SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC), '[]'::json) FROM (" +
    "SELECT c.id::text, c.amount_bdt::text AS amount, EXISTS (SELECT 1 FROM vidyanidhi.savings_receipt_postings p WHERE (p.society_id,p.collection_id)=(c.society_id,c.id)) AS savings_posted, l.purpose AS loan_purpose,l.amount_bdt::text AS loan_amount, to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day, c.recorded_at " +
    'FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments a ON a.society_id = c.society_id AND a.id = c.assignment_id ' +
    'LEFT JOIN vidyanidhi.loan_receipt_postings l ON (l.society_id,l.collection_id)=(c.society_id,c.id) '+
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id = a.society_id AND actor.id = ' + session.accountId + ' ' +
    'JOIN vidyanidhi.societies soc ON soc.id = a.society_id ' +
    "WHERE a.member_id = " + memberId + " AND a.society_id = " + singleSociety + " AND (a.officer_id = actor.id OR (soc.shared_pc_mode AND actor.role IN ('manager','admin')))" +
    ' ORDER BY c.recorded_at DESC LIMIT 12) r;'
  ));
  const receipt = url.searchParams.get('receipt');
  const saved = status === 200 && validRecordId(receipt) ? records.find(record => record.id === receipt) : null;
  if (saved) {
      const money=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
      const loan=Number(saved.loan_amount);
      const breakdown = saved.loan_purpose==='fund'?'আপৎকালীন তহবিলে জমা হয়েছে।':
        loan>0?'কিস্তিতে ৳'+money.format(loan)+(saved.savings_posted?' এবং সঞ্চয়ে ৳'+money.format((Math.round(Number(saved.amount)*100)-Math.round(loan*100))/100):'')+' জমা হয়েছে।':
        saved.savings_posted?'সঞ্চয়ে জমা হয়েছে।':'আদায় সংরক্ষণ হয়েছে।';
      message=breakdown+' রসিদ নম্বর '+saved.id+'।';
  }
  return send(response, status, collectionPage(JSON.parse(member), records,
    status === 400 && validRequest ? requestId : randomUUID(), message, status >= 400, access.role, purpose,saved, fields?.get('amount')?.slice(0,20),
    fields && !amount ? message : ''));
}


const localReportDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
});

function reportDate(input) {
  if (!/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(input ?? '')) return null;
  const date = new Date(input + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === input ? input : null;
}

function reportTabs(role, current, date) {
  const day = '?day=' + encodeURIComponent(date);
  const tabs = [['daily','/reports/daily'+day,'দৈনিক']];
  if(workspaceLinkAllowed(role,'/reports/cashbook'))tabs.push(['ledger','/reports/cashbook'+day+'&amp;view=ledger','খাতার স্থিতি']);
  if(workspaceLinkAllowed(role,'/reports/loan-arrears'))tabs.push(['arrears','/reports/loan-arrears'+day,'বকেয়া ঋণ']);
  if (tabs.length === 1) return '';
  return '<nav class="report-view-tabs" aria-label="রিপোর্টের ধরন">'+tabs.map(([id,href,label])=>
    '<a href="'+href+'"'+(current===id?' aria-current="page"':'')+'>'+label+'</a>').join('')+'</nav>';
}

function dailyReportPage(date, report, role, error = '', pending = false, page = 1) {
  const bn = new Intl.NumberFormat('bn-BD');
  const currency = new Intl.NumberFormat('bn-BD', {maximumFractionDigits: 2});
  const taka = v => '৳' + currency.format(Number(v || 0));
  const icon = (glyph, style='') => '<span class="admin-icon '+style+'" aria-hidden="true">'+glyph+'</span>';

  const receipts = report.receipts.map(row => '<li><a href="/print/receipt?id=' + escapeHtml(row.receipt) + '">রসিদ ' + escapeHtml(row.receipt) + '</a> · ' +
    escapeHtml(row.full_name) + ' (' + escapeHtml(row.member_number) + ') · <strong>' +
    taka(row.amount) + '</strong> <small>· ' + escapeHtml(row.time) +
    (row.entered_by ? ' · এন্ট্রি: ' + escapeHtml(row.entered_by) : '') + '</small></li>').join('');

  if (pending) {
    const href=value=>'/reports/daily?pending=1&amp;page='+value;
    return renderWorkspace('খাতায় যোগের অপেক্ষায় রসিদ','reports',role,
      '<p><a href="/reports/daily">দৈনিক আদায় ও অডিট দেখুন</a></p>'+
      '<div class="metric">অপেক্ষমাণ মোট<strong>'+taka(report.total)+'</strong><p>রসিদ: '+bn.format(Number(report.count||0))+'</p></div>'+
      (receipts?'<ul class="items">'+receipts+'</ul>':'<p>অপেক্ষমাণ রসিদ নেই।</p>')+
      '<nav class="member-list-pagination" aria-label="রসিদের পৃষ্ঠা">'+
      (page>1?'<a href="'+href(page-1)+'">আগের পৃষ্ঠা</a>':'')+
      (Number(report.count)>page*50?'<a href="'+href(page+1)+'">পরের পৃষ্ঠা</a>':'')+'</nav>',{navActive:'alert-pending'});
  }

  const cashbookUrl = '/reports/cashbook?day=' + escapeHtml(date) + '#daily-cash-closing';
  const pendingCount=Number(report.pending_count||0);
  const pendingTotal=Number(report.pending_total||0);
  const unknownTotal=Number(report.unknown_total||0);
  const closingLabel=report.closed?'হিসাব বন্ধ':pendingCount?'পোস্ট অপেক্ষমাণ':Number(report.count)?'রসিদ খাতায় পোস্ট হয়েছে':'আদায় নেই';
  const kpiCards = [
    ['↗','green',role==='credit_officer'?'নির্বাচিত দিনের আমার আদায়':'নির্বাচিত দিনের মোট আদায়',taka(report.total),bn.format(Number(report.count||0))+'টি রসিদ'],
    ['●','','মোবাইল থেকে আদায়',taka(report.mobile_total),'মোবাইল সিঙ্ক'],
    ['●','','ডেস্কটপ থেকে আদায় (পিসি)',taka(report.desktop_total),'পিসি এন্ট্রি'],
    ['●',unknownTotal?'gold':'','মাধ্যম জানা নেই',taka(unknownTotal),'পুরোনো রসিদে মাধ্যম নথিভুক্ত নেই'],
    ['✓','','মোট আদায়কৃত সদস্য',bn.format(Number(report.members_count||0))+' জন','সক্রিয় সংগ্রহ'],
    ['✓',pendingCount?'gold':'green','খাতার অবস্থা',closingLabel,pendingCount?bn.format(pendingCount)+'টি রসিদ বাকি · '+taka(pendingTotal):''],
  ];
  const kpis = '<dl class="admin-kpis">' + kpiCards.map(([g,s,lbl,val,note]) =>
    '<div class="admin-card">' + icon(g,s) + '<dt>' + lbl + '</dt><dd>' + val + '</dd><small>' + note + '</small></div>'
  ).join('') + '</dl>';

  const officerRows = report.officers.map(row => {
    const roleBadge = row.role === 'credit_officer' ? 'ক্রেডিট অফিসার' : (officeRoles[row.role] || 'অফিসার');
    const verified = Number(row.pending_count || 0) === 0;
    const statusHtml = Number(row.total || 0) === 0
      ? '<span class="directory-status">আদায় নেই</span>'
      : verified
        ? '<span class="directory-status regular">খাতায় পোস্ট হয়েছে</span>'
        : '<span class="directory-status overdue">পোস্ট বাকি (' + bn.format(Number(row.pending_count)) + ')</span>';
    return '<tr>' +
      '<td data-label="অফিসার নাম ও পদবি"><span class="directory-pill">' + escapeHtml(roleBadge) + '</span> <strong>' + escapeHtml(row.email) + '</strong></td>' +
      '<td data-label="সদস্য সংখ্যা">' + bn.format(Number(row.member_count || 0)) + ' জন সদস্য</td>' +
      '<td data-label="মোবাইল এন্ট্রি (৳)">' + taka(row.mobile_total) + '</td>' +
      '<td data-label="ডেস্কটপ এন্ট্রি (৳)">' + taka(row.desktop_total) + '</td>' +
      '<td data-label="মাধ্যম জানা নেই (৳)">' + taka(row.unknown_total) + '</td>' +
      '<td data-label="মোট আদায় (৳)"><strong>' + taka(row.total) + '</strong></td>' +
      '<td data-label="সঞ্চয় জমা (৳)">' + taka(row.savings_total) + '</td>' +
      '<td data-label="কিস্তি আদায় (৳)">' + taka(row.installment_total) + '</td>' +
      '<td data-label="আপৎকালীন তহবিল (৳)">' + taka(row.emergency_total) + '</td>' +
      '<td data-label="পোস্ট বাকি (৳)">' + taka(row.pending_total) + '</td>' +
      '<td data-label="অডিট স্ট্যাটাস">' + statusHtml + '</td>' +
      '</tr>';
  }).join('');

  const columns=[['installment_total','কিস্তি'],['savings_total','সঞ্চয়']];
  if(report.officers.some(row=>Number(row.emergency_total)))columns.push(['emergency_total','আপৎকালীন তহবিল']);
  if(pendingCount||pendingTotal)columns.push(['pending_total','পোস্ট বাকি']);
  columns.push(['total','মোট']);
  const summaryRow=(name,row)=>'<tr><th scope="row">'+escapeHtml(name)+'</th><td>'+bnNum(row.count||0)+'</td>'+
    columns.map(([key])=>'<td class="amount">'+taka(row[key])+'</td>').join('')+'</tr>';
  const dailyTable='<section class="report-sheet"><h2>দৈনিক আদায় · অফিসারভিত্তিক</h2><p>'+bnDay(date)+'</p>'+
    '<div class="table-scroll"><table><thead><tr><th scope="col">অফিসার</th><th scope="col">রসিদ</th>'+
    columns.map(([,label])=>'<th scope="col">'+label+'</th>').join('')+'</tr></thead><tbody>'+
    report.officers.filter(row=>Number(row.count)||Number(row.total)).map(row=>summaryRow(row.email,row)).join('')+
    '</tbody><tfoot>'+summaryRow('মোট',report)+'</tfoot></table></div></section>';
  const filters =
    '<div class="directory-filters report-audit-filters">' +
    '<form class="report-audit-form" method="get" action="/reports/daily"><label class="report-audit-label" for="report-day">হিসাবের তারিখ</label>' +
    '<input id="report-day" name="day" type="date" value="' + escapeHtml(date) + '" required>' +
    '<button type="submit">রিপোর্ট দেখুন</button></form>' +
    (workspaceLinkAllowed(role,'/reports/cashbook') ? '<div class="directory-actions"><a class="directory-primary" href="' + cashbookUrl + '">▣ '+(report.closed?'সমাপনী দেখুন':'নির্বাচিত দিনের সমাপনী')+'</a></div>' : '') +
    '</div>';
  const auditTable = '<section class="directory-frame report-audit-frame">' +
    '<div class="directory-table-wrap"><table class="directory-table"><thead><tr>' +
    ['অফিসার নাম ও পদবি','সদস্য সংখ্যা','মোবাইল এন্ট্রি (৳)','ডেস্কটপ এন্ট্রি (৳)','মাধ্যম জানা নেই (৳)','মোট আদায় (৳)','সঞ্চয় জমা (৳)','কিস্তি আদায় (৳)','আপৎকালীন তহবিল (৳)','পোস্ট বাকি (৳)','অডিট স্ট্যাটাস']
      .map(h => '<th scope="col">' + h + '</th>').join('') +
    '</tr></thead><tbody>' + officerRows + '</tbody></table>' +
    (officerRows ? '' : '<p class="approval-empty">এই দিনে কোনো অফিসার আদায় তথ্য পাওয়া যায়নি।</p>') +
    '<p class="member-meta">হিসাব মেলানো: মোবাইল + ডেস্কটপ + মাধ্যম জানা নেই = মোট আদায়; সঞ্চয় + কিস্তি + আপৎকালীন তহবিল + পোস্ট বাকি = মোট আদায়। ' +
    'পোস্ট বাকি রসিদের টাকা মোটে আছে, কিন্তু খাতায় পোস্ট না হওয়া পর্যন্ত সঞ্চয়/কিস্তি/তহবিলে ভাগ হয়নি। ' +
    'অফিসার অনুযায়ী মোট বরাদ্দপ্রাপ্ত অফিসারের নামে ধরা হয়েছে; অন্য কেউ এন্ট্রি দিলে নিচের রসিদ লগে “এন্ট্রি:” বলে তাঁর নাম দেখাবে।</p>' +
    '</div></section>';

  const activityLog = '<section class="admin-card"><h2>সিস্টেম অ্যাক্টিভিটি ও সিঙ্ক লগ <small>(সর্বশেষ রসিদ)</small></h2>' +
    (receipts ? '<ul class="items">' + receipts + '</ul>' : '<p>এই দিনে কোনো লেনদেন লগ নেই।</p>') + '</section>';

  return renderWorkspace('দৈনিক আদায় ও অডিট', 'reports', role,admissionReceiptSummary(report.feeReceipts)+
    (error ? '<p role="alert">' + error + '</p>' : '') +
    reportTabs(role,'daily',date) +
    filters + dailyTable + '<details class="report-breakdown"><summary>আদায় ও অডিটের বিস্তারিত</summary>' + kpis + auditTable + activityLog + '</details>',{adminSection:'reports'});
}

async function dailyReport(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');

  const pending = url.searchParams.get('pending')==='1';
  const rawPage=url.searchParams.get('page')??'';
  const page=pending && /^[1-9][0-9]{0,5}$/.test(rawPage)?Number(rawPage):1;
  const requested = pending?null:url.searchParams.get('day');
  const date = requested === null ? localReportDate.format(new Date()) : reportDate(requested);
  if (!date || (!pending && url.searchParams.getAll('day').length>1)) {
    return send(response,400,renderWorkspace('দৈনিক আদায় ও অডিট','reports',access.role,
      '<p role="alert">সঠিক তারিখ বেছে নিন।</p><a href="/reports/daily">আজকের রিপোর্ট দেখুন</a>'));
  }
  const daySql = "'" + date + "'::date";
  const report = JSON.parse(await query([
    'WITH actor AS (',
    '  SELECT id, society_id, role FROM vidyanidhi.staff_accounts',
    '  WHERE id = ' + session.accountId + ' AND enabled AND NOT password_change_required AND society_id = ' + singleSociety,
    '), scope AS (',
    '  SELECT c.id, c.amount_bdt, c.recorded_at, c.entry_source, a.officer_id, a.member_id,',
    '    o.role, coalesce(o.display_name,o.username) AS email, m.full_name, m.member_number,',
    '    NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(c.society_id,c.id) AND j.posted_at IS NOT NULL) AS is_pending,',
    '    coalesce((SELECT sum(lp.amount_bdt) FROM vidyanidhi.loan_receipt_postings lp WHERE (lp.society_id,lp.collection_id)=(c.society_id,c.id) AND lp.purpose=\'repayment\'),0) AS installment_bdt,',
    '    coalesce((SELECT sum(lp.amount_bdt) FROM vidyanidhi.loan_receipt_postings lp WHERE (lp.society_id,lp.collection_id)=(c.society_id,c.id) AND lp.purpose=\'fund\'),0) AS fund_bdt,',
    '    coalesce((SELECT sum(l.amount_bdt) FROM vidyanidhi.journal_entries j JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id) WHERE (j.society_id,j.collection_id)=(c.society_id,c.id) AND j.posted_at IS NOT NULL AND l.side=\'credit\' AND l.account_code=\'member_savings_payable\'),0) AS savings_bdt',
    '  FROM vidyanidhi.member_collections c',
    '  JOIN vidyanidhi.member_assignments a ON a.id = c.assignment_id AND a.society_id = c.society_id',
    '  JOIN vidyanidhi.members m ON m.id = a.member_id AND m.society_id = a.society_id',
    '  JOIN vidyanidhi.staff_accounts o ON o.id = a.officer_id AND o.society_id = a.society_id',
    '  JOIN actor ON actor.society_id = c.society_id',
    "  WHERE (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND a.officer_id = actor.id))",
    pending?'  AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(c.society_id,c.id) AND j.posted_at IS NOT NULL)':
      '  AND c.recorded_at >= ('+daySql+"::timestamp AT TIME ZONE 'Asia/Dhaka') AND c.recorded_at < (("+daySql+" + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    '), staff_list AS (',
    '  SELECT s.id, s.role, coalesce(s.display_name,s.username) AS email,',
    '    (SELECT count(*) FROM vidyanidhi.member_assignments ma JOIN vidyanidhi.members mm ON (mm.society_id,mm.id)=(ma.society_id,ma.member_id) WHERE (ma.society_id,ma.officer_id)=(s.society_id,s.id) AND ma.released_at IS NULL AND mm.status=\'active\') AS member_count',
    '  FROM vidyanidhi.staff_accounts s JOIN actor ON actor.society_id = s.society_id',
    "  WHERE (actor.role IN ('admin','manager') OR s.id = actor.id) AND ((s.enabled AND s.role IN ('manager','credit_officer')) OR EXISTS(SELECT 1 FROM scope c WHERE c.officer_id=s.id))",
    '), by_officer AS (',
    '  SELECT st.email, st.role, st.member_count::text,',
    '    coalesce(sum(sc.amount_bdt),0)::text AS total,',
    "    coalesce(sum(sc.amount_bdt) FILTER (WHERE sc.entry_source='mobile'),0)::text AS mobile_total,",
    "    coalesce(sum(sc.amount_bdt) FILTER (WHERE sc.entry_source='desktop'),0)::text AS desktop_total,",
    "    coalesce(sum(sc.amount_bdt) FILTER (WHERE sc.entry_source IS NULL OR sc.entry_source NOT IN ('mobile','desktop')),0)::text AS unknown_total,",
    '    coalesce(sum(sc.savings_bdt),0)::text AS savings_total,',
    '    coalesce(sum(sc.installment_bdt),0)::text AS installment_total,',
    '    coalesce(sum(sc.fund_bdt),0)::text AS emergency_total,',
    '    coalesce(sum(sc.amount_bdt-sc.savings_bdt-sc.installment_bdt-sc.fund_bdt) FILTER (WHERE sc.is_pending),0)::text AS pending_total,',
    '    count(sc.id)::text AS count,',
    '    count(sc.id) FILTER (WHERE sc.is_pending)::text AS pending_count',
    '  FROM staff_list st LEFT JOIN scope sc ON sc.officer_id = st.id',
    '  GROUP BY st.id, st.email, st.role, st.member_count',
    '), recent AS (',
    "  SELECT sc.id::text AS receipt, sc.amount_bdt::text AS amount, to_char(sc.recorded_at AT TIME ZONE 'Asia/Dhaka', '"+(pending?'YYYY-MM-DD HH24:MI':'HH24:MI')+"') AS time,",
    '    sc.full_name, sc.member_number, sc.recorded_at, sc.id,',
    '    CASE WHEN c.recorded_by IS NOT NULL AND c.recorded_by <> sc.officer_id THEN coalesce(rec.display_name, rec.username) ELSE NULL END AS entered_by',
    '  FROM scope sc JOIN vidyanidhi.member_collections c ON (c.society_id,c.id)=('+singleSociety+',sc.id)',
    '  LEFT JOIN vidyanidhi.staff_accounts rec ON (rec.society_id,rec.id)=(c.society_id,c.recorded_by)',
    '  ORDER BY sc.recorded_at DESC, sc.id DESC LIMIT 50 OFFSET '+((page-1)*50),
    ')',
    "SELECT json_build_object('total', coalesce(sum(amount_bdt)::text, '0.00'), 'count', count(*)::text,",
    "  'mobile_total', coalesce(sum(amount_bdt) FILTER (WHERE entry_source='mobile'), 0)::text,",
    "  'desktop_total', coalesce(sum(amount_bdt) FILTER (WHERE entry_source='desktop'), 0)::text,",
    "  'unknown_total', coalesce(sum(amount_bdt) FILTER (WHERE entry_source IS NULL OR entry_source NOT IN ('mobile','desktop')), 0)::text,",
    "  'installment_total',coalesce(sum(installment_bdt),0)::text,'savings_total',coalesce(sum(savings_bdt),0)::text,",
    "  'emergency_total',coalesce(sum(fund_bdt),0)::text,",
    "  'members_count', count(DISTINCT member_id)::text,",
    "  'pending_count', count(*) FILTER (WHERE is_pending)::text,",
    "  'pending_total', coalesce(sum(amount_bdt-savings_bdt-installment_bdt-fund_bdt) FILTER (WHERE is_pending), 0)::text,",
    "  'closed', EXISTS(SELECT 1 FROM vidyanidhi.cash_closings cc JOIN actor ON actor.society_id=cc.society_id WHERE cc.business_day>="+daySql+"),",
    "  'officers', (SELECT coalesce(json_agg(by_officer ORDER BY by_officer.total::numeric DESC, by_officer.email), '[]'::json) FROM by_officer),",
    "  'receipts', (SELECT coalesce(json_agg(recent ORDER BY recorded_at DESC,id DESC), '[]'::json) FROM recent)) FROM scope;",
  ].join('\n'),reportQueryOptions));
  if(!pending&&access.role!=='credit_officer')report.feeReceipts=await admissionReceipts(date);
  return send(response, 200, dailyReportPage(date, report, access.role, '', pending, page));
}
function collectionDevice(request) {
  const client = String(request.headers['user-agent'] || '');
  return request.headers['sec-ch-ua-mobile']==='?1' || /Android|iPhone|iPad|Mobile/i.test(client) ? 'mobile' : 'desktop';
}

function collectionDeskPage(date, report, access, accountId, filters) {
  const {role,canCollect} = access;
  const {today,officer,term,device,notice} = filters;
  const bn = new Intl.NumberFormat('bn-BD');
  const amounts = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const taka = amount => '৳'+amounts.format(Number(amount || 0));
  const entryDay = date===today;
  const route = (change = {}) => {
    const params = new URLSearchParams(Object.entries({day:date,q:term,officer,...change}).filter(([,v])=>v));
    return '/collection?'+escapeHtml(params);
  };
  const profile = '/admin/officer?id='+accountId;
  const operator = '<details class="desk-header-pop"><summary aria-label="দৈনিক আদায়ের বিজ্ঞপ্তি">🔔</summary><div><a href="/reports/daily?pending=1">হিসাবভুক্তির অপেক্ষায় রসিদ</a></div></details>'+
    '<a class="desk-identity" href="'+profile+'">'+(report.has_photo?'<img src="/admin/officer/photo?id='+accountId+'" alt="">':'<span class="desk-avatar" aria-hidden="true">●</span>')+
    '<span><strong>'+escapeHtml(report.display_name || officeRoles[role])+'</strong><small>'+officeRoles[role]+'</small></span></a>'+
    '<form method="post" action="/logout"><button>লগ আউট</button></form>';
  const officerLabel = row => {
    const roleName = row.role==='credit_officer'?'CO':officeRoles[row.role] || 'কর্মকর্তা';
    return escapeHtml(row.display_name ? roleName+' '+row.display_name : staffLabel(row,roleName));
  };
  const collectedCount = report.rows.filter(row=>row.receipt_id).length;
  const remainingCount = report.rows.filter(row=>row.eligible && !row.receipt_id).length;
  const tile = (icon,label,value) => '<div><span class="directory-stat-icon" aria-hidden="true">'+icon+'</span><span><small>'+label+'</small><strong>'+value+'</strong></span></div>';
  const summary = '<div class="collection-desk-banner collection-status-strip" aria-label="আদায়ের বর্তমান অবস্থা">'+
    tile('↗',entryDay?'আজকের মোট আদায়':'নির্বাচিত দিনের আদায়',taka(report.total))+
    tile('✓','এই তালিকায় জমা হয়েছে',bn.format(collectedCount)+' জন')+
    tile('◷','এই তালিকায় জমা বাকি',bn.format(remainingCount)+' জন')+'</div>';
  const officerTab = (id,label) => '<a href="'+route({officer:id})+'"'+(officer===id?' aria-current="true"':'')+'>'+label+'</a>';
  const officerTabs = role==='credit_officer'?'':'<nav class="directory-segments" aria-label="অফিসার দ্বারা ফিল্টার">'+officerTab('','সকল')+
    report.officers.map(row=>officerTab(row.id,officerLabel(row))).join('')+'</nav>';
  const dueLabel = row => row.due ? loanOrdinal(row.loan_cycles)+' ঋণ ('+bn.format(row.due.number)+'/'+bn.format(row.due.count)+' কিস্তি)' : 'ঋণহীন · শুধু সঞ্চয়';
  const person = (row,link=true) => {
    const photo = row.has_photo?'<img class="directory-photo" loading="lazy" decoding="async" src="/members/photo?id='+escapeHtml(row.id)+'" alt="" width="36" height="36">':
      '<span class="directory-photo" aria-hidden="true">'+escapeHtml(new Intl.Segmenter('bn').segment(row.full_name)[Symbol.iterator]().next().value?.segment ?? '')+'</span>';
    const name = link?'<a href="/members/profile?id='+escapeHtml(row.id)+'">'+escapeHtml(row.full_name)+'</a>':'<strong>'+escapeHtml(row.full_name)+'</strong>';
    const officerName = role==='credit_officer'?'':'<small>দায়িত্বে: '+escapeHtml(row.officer_name || '')+'</small>';
    return '<div class="directory-person">'+photo+'<div>'+name+'<small>সদস্য নম্বর: '+escapeHtml(row.member_number)+'</small>'+officerName+'</div></div>';
  };
  const postFields = () => '<input type="hidden" name="request_id" value="'+randomUUID()+'"><input type="hidden" name="purpose" value="regular">';
  const part = (key,value) => '<output data-collection-part="'+key+'" data-original="'+taka(value)+'">'+taka(value)+'</output>';
  const inputs = (id,due) => '<label class="collection-total-label" for="'+id+'">মোট টাকা (৳)</label><input id="'+id+'" name="amount" data-collection-total data-due="'+
    escapeHtml(due || '0')+'" inputmode="decimal" autocomplete="off" maxlength="20" placeholder="টাকার পরিমাণ" required>';
  const canEnterForRow = row => canCollect && (row.officer_id===accountId || (access.sharedPc && (role==='manager' || role==='admin')));
  const lines = report.rows.slice(0,100).map(row => {
    const id=escapeHtml(row.id);
    const rowAllowed = canEnterForRow(row);
    const source = row.receipt_id ? ({desktop:'ডেস্কটপ এন্ট্রি',mobile:'মোবাইল এন্ট্রি'}[row.entry_source] || 'মাধ্যম নথিভুক্ত নেই') : '';
    const submit = entryDay && rowAllowed && row.eligible && !row.receipt_id ? '<form class="collection-entry-form" action="/collection/quick" method="post">'+postFields()+
      '<input type="hidden" name="member_id" value="'+id+':'+escapeHtml(row.assignment_id)+'">'+inputs('collection-'+id,row.due?.amount)+
      '<p class="member-meta">এক রসিদে একটি পূর্ণ কিস্তি কাটবে, বাকি টাকা সঞ্চয়ে যাবে; কিস্তির কম জমা পুরোটাই সঞ্চয়ে যাবে।</p>'+
      '<label class="allocation-confirm"><input type="checkbox" name="allocation_confirmed" value="1" required> আমি সদস্যকে কিস্তি/সঞ্চয়ের ভাগটি জানিয়েছি</label><button class="directory-primary">জমা করুন</button></form>' : '';
    const receipt = row.receipt_id ? '<a class="collection-receipt" href="/print/receipt?id='+escapeHtml(row.receipt_id)+'">▤ রসিদ দেখুন</a><small>'+source+'</small>' : '';
    const state = entryDay ? dueLabel(row) : row.receipt_cycle ? loanOrdinal(row.receipt_cycle)+' ঋণ' : 'আদায় নেই';
    const vesselTotal=Math.max(1,Number(row.installment_total||0)+Number(row.savings_total||0)+Number(row.fund_total||0));
    const account = '<span class="aday-vessels" data-motion="money-flow" aria-hidden="true"><span class="vessel vessel-in"><i data-vessel="installment" style="--fill:'+(Number(row.installment_total||0)/vesselTotal).toFixed(3)+'"></i></span><span class="vessel vessel-save"><i data-vessel="savings" style="--fill:'+(Number(row.savings_total||0)/vesselTotal).toFixed(3)+'"></i></span></span>'+
      '<span class="collection-account-line">কিস্তি '+part('installment',row.installment_total)+'</span>'+
      '<span class="collection-account-line">সঞ্চয় '+part('savings',row.savings_total)+'</span>'+
      (Number(row.fund_total||0)>0?'<span class="collection-account-line">আপৎকালীন তহবিল '+part('fund',row.fund_total)+'</span>':'')+
      (entryDay && !row.receipt_id && row.due ? '<small>বাকি কিস্তি '+taka(row.due.amount)+'</small>' : '')+
      '<span class="collection-member-info-line">বকেয়া '+(Number(row.arrears_count)>0?bn.format(Number(row.arrears_count))+' কিস্তি':'নেই')+
      ' · ঋণ বাকি '+(row.loan_remaining==null?'নেই':taka(row.loan_remaining))+
      ' · সঞ্চয় '+(row.savings_balance==null?'তথ্য নেই':taka(row.savings_balance))+'</span>';
    const entryState=submit||receipt?'':'<span class="entry-disabled" aria-disabled="true">'+(!row.eligible?'বরাদ্দ নেই · এন্ট্রি বন্ধ':!entryDay?'পুরোনো দিন · এন্ট্রি বন্ধ':!canCollect?'এন্ট্রির অনুমতি নেই':'অন্য অফিসারের বরাদ্দ · এন্ট্রি বন্ধ')+'</span>';
    return '<tr data-member-name="'+escapeHtml(row.full_name)+'" data-member-number="'+escapeHtml(row.member_number)+
      '" data-member-summary="'+escapeHtml(state+' · বকেয়া '+(Number(row.arrears_count)>0?bn.format(Number(row.arrears_count))+' কিস্তি':'নেই')+' · সঞ্চয় '+(row.savings_balance==null?'তথ্য নেই':taka(row.savings_balance)))+
      '"><td data-label="সদস্য">'+person(row)+'</td><td data-label="অবস্থা">'+escapeHtml(state)+'</td>'+
      '<td data-label="আজকের হিসাব">'+account+'</td><td data-label="কাজ">'+submit+receipt+entryState+'</td></tr>';
  }).join('');
  const entryNotice = entryDay && canCollect ? '' :
    '<p class="collection-one-path">'+(!entryDay?'পুরোনো দিনের আদায় শুধু দেখা যাবে। নতুন জমা আজকের তারিখে করুন।':
      !canCollect?(role==='admin'?'অ্যাডমিন হিসেবে সরাসরি আদায় নেওয়া যায় না। সদস্য বরাদ্দ করুন, তারপর দায়িত্বপ্রাপ্ত অফিসার আদায় নেবেন। <a href="/members/quick-assignment">সদস্য বরাদ্দ করুন</a> · <a href="/reports/daily">আজকের রসিদ দেখুন</a>':'এই অ্যাকাউন্টে আদায় এন্ট্রির অনুমতি নেই। অ্যাডমিনকে অনুমতি চালু করতে বলুন। <a href="/reports/daily">রসিদ দেখুন</a>'):'')+'</p>';
  const headers = ['সদস্য','অবস্থা','আজকের হিসাব','কাজ'];
  const table = lines ? '<div class="directory-table-wrap"><table class="directory-table collection-desk-table"><thead><tr>'+
    headers.map(label=>'<th scope="col">'+label+'</th>').join('')+
    '</tr></thead><tbody>'+lines+'</tbody></table></div>' : '';
  const listUrl = '/collection?day='+date+(officer?'&officer='+encodeURIComponent(officer):'');
  const emptyList = lines ? '' : term
    ? emptyState('♧','এই খোঁজে কোনো সদস্য পাওয়া যায়নি।',listUrl,'খোঁজ মুছুন')
    : !entryDay
      ? emptyState('♧','এই তারিখে কোনো আদায় পাওয়া যায়নি।')
      : !canCollect
        ? emptyState('♧','দেখানোর মতো কোনো সদস্য নেই।')
        : emptyState('♧', Number(report.unassigned)>0
          ? bn.format(report.unassigned)+' জন সদস্য বরাদ্দ হয়নি। বরাদ্দ না হলে আদায় এন্ট্রি খুলবে না। অ্যাডমিনকে সদস্য বরাদ্দ করতে বলুন।'
          : 'এই তালিকায় আপনার বরাদ্দের কোনো সক্রিয় সদস্য নেই। অ্যাডমিনকে সদস্য বরাদ্দ করতে বলুন।',
          '/members','সদস্য তালিকা দেখুন');
  const todayAside = '<aside class="collection-col collection-today-card"><h2>আজকের তালিকা</h2><nav class="video-collection-members" aria-label="আদায়ের সদস্য বাছাই" hidden></nav></aside>';
  return renderWorkspace('আদায় নিন','collection',role,summary+
    entryNotice+(notice||'')+
    '<div class="collection-3col video-collection-desk">'+todayAside+
    '<section class="directory-frame collection-desk-single collection-col-main"><div class="directory-filters collection-reference-filters">'+officerTabs+
    '<form method="get" action="/collection">'+(officer?'<input type="hidden" name="officer" value="'+escapeHtml(officer)+'">':'')+
    '<input id="collection-member-search" type="search" name="q" aria-label="সদস্যের নাম বা নম্বর" placeholder="নাম বা সদস্য নম্বর" maxlength="100" value="'+escapeHtml(term)+'"'+(filters.focusSearch?' autofocus':'')+'>'+
    '<label for="collection-day">তারিখ</label><input id="collection-day" type="date" name="day" value="'+date+'" max="'+today+'" required><button>দেখুন</button></form></div>'+
    table+emptyList+(report.rows.length>100?'<p class="approval-empty">প্রথম ১০০ জন দেখানো হয়েছে। নির্দিষ্ট সদস্যের নাম বা নম্বর দিয়ে খুঁজুন।</p>':'')+
    '<div class="directory-pagination"><a href="/reports/daily?day='+date+'">দিনের সব রসিদ দেখুন</a></div></section></div><script>'+allocationPreviewScript+'</script>',
    {directory:{action:''},deskSession:operator});
}
async function collectionDesk(request,response,url) {
  const session=activeSession(request);
  if(!session)return redirect(response,'/login');
  const access=await officerAccess(session);
  if(!access)return redirect(response,'/login');
  if(session.temporary||access.temporary)return redirect(response,'/password/change');
  const today = localReportDate.format(new Date());
  const date = url.searchParams.has('day') ? reportDate(url.searchParams.get('day')) : today;
  if (!date || date>today) return send(response,400,render('<p>আজকের বা আগের সঠিক তারিখ বাছুন।</p><a href="/collection">দৈনিক আদায়ে ফিরুন</a>'));
  const term=(url.searchParams.get('q') ?? '').replace(/\u0000/g,'').trim().normalize('NFC').slice(0,100);
  const search=sqlText(term);
  const requestedOfficer=url.searchParams.get('officer');
  const officer=access.role!=='credit_officer' && validRecordId(requestedOfficer)?requestedOfficer:'';
  const day=sqlText(date)+'::date';
  const report=JSON.parse(await query([
    'WITH actor AS (SELECT id,society_id,role,display_name,photo_bytes IS NOT NULL AS has_photo FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+' AND enabled AND NOT password_change_required AND society_id='+singleSociety+'),',
    'roster AS (SELECT a.society_id,a.member_id,a.officer_id,a.id AS assignment_id FROM actor JOIN vidyanidhi.member_assignments a USING(society_id) JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id)',
    "WHERE a.released_at IS NULL AND m.status='active' AND (actor.role IN ('admin','manager') OR actor.id=a.officer_id)),",
    'day_receipts AS (SELECT c.society_id,c.id,c.amount_bdt,c.recorded_at,c.entry_source,a.member_id,a.officer_id FROM actor',
    'JOIN vidyanidhi.member_collections c USING(society_id) JOIN vidyanidhi.member_assignments a ON (a.society_id,a.id)=(c.society_id,c.assignment_id)',
    "WHERE (actor.role IN ('admin','manager') OR actor.id=a.officer_id) AND c.recorded_at>=("+day+"::timestamp AT TIME ZONE 'Asia/Dhaka') AND c.recorded_at<(("+day+"+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),",
    'staff AS (SELECT o.id::text,o.display_name,coalesce(o.display_name,o.username) AS name,o.role,',
    '(SELECT count(*) FROM roster r WHERE r.officer_id=o.id) AS members FROM actor JOIN vidyanidhi.staff_accounts o USING(society_id)',
    "WHERE (actor.role IN ('admin','manager') OR o.id=actor.id) AND ((o.enabled AND o.role IN ('manager','credit_officer')) OR EXISTS(SELECT 1 FROM day_receipts c WHERE c.officer_id=o.id))),",
    'selected_receipts AS (SELECT c.* FROM day_receipts c',
    officer?'WHERE c.officer_id='+officer:'',
    '), receipt_parts AS (SELECT c.*,p.application_id,coalesce(CASE WHEN p.purpose=\'repayment\' THEN p.amount_bdt END,0) AS installment,coalesce(CASE WHEN p.purpose=\'fund\' THEN p.amount_bdt END,0) AS fund,',
    'coalesce((SELECT sum(l.amount_bdt) FROM vidyanidhi.journal_entries j JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)',
    "WHERE (j.society_id,j.collection_id)=(c.society_id,c.id) AND j.posted_at IS NOT NULL AND l.side='credit' AND l.account_code='member_savings_payable'),0) AS savings",
    'FROM selected_receipts c LEFT JOIN vidyanidhi.loan_receipt_postings p ON (p.society_id,p.collection_id)=(c.society_id,c.id)),',
    'receipt_totals AS (SELECT society_id,member_id,officer_id,sum(installment) AS installment_total,sum(savings) AS savings_total,sum(fund) AS fund_total FROM receipt_parts GROUP BY 1,2,3),',
    'latest AS (SELECT DISTINCT ON (society_id,member_id,officer_id) society_id,member_id,officer_id,id,entry_source,application_id FROM receipt_parts ORDER BY society_id,member_id,officer_id,recorded_at DESC,id DESC),',
    'participants AS (SELECT society_id,member_id,officer_id FROM receipt_totals'+
      (date===today?' UNION SELECT society_id,member_id,officer_id FROM roster'+(officer?' WHERE officer_id='+officer:''):'')+'),',
    'visible AS (SELECT m.id::text,m.id AS sort_id,m.full_name,m.member_number,m.joined_on::text,m.photo_bytes IS NOT NULL AS has_photo,',
    'p.officer_id::text,r.assignment_id::text,o.role AS officer_role,coalesce(o.display_name,o.username) AS officer_name,r.member_id IS NOT NULL AS eligible,',
    'last.id::text AS receipt_id,last.entry_source,t.installment_total,t.savings_total,t.fund_total,',
    '(SELECT count(*) FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(p.society_id,p.member_id)) AS loan_cycles,',
    '(SELECT count(*) FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(p.society_id,p.member_id) AND d.application_id<=last.application_id AND last.application_id IS NOT NULL) AS receipt_cycle,',
    "(SELECT json_build_object('number',q.installment_no,'count',q.installment_count,'amount',greatest(least(q.cumulative-q.paid,q.amount),0)) FROM (SELECT i.installment_no,i.principal_bdt+i.profit_bdt AS amount,count(*) OVER() AS installment_count,sum(i.principal_bdt+i.profit_bdt) OVER(ORDER BY i.installment_no) AS cumulative,(SELECT coalesce(sum(lp.amount_bdt),0) FROM vidyanidhi.loan_receipt_postings lp WHERE (lp.society_id,lp.application_id)=(d.society_id,d.application_id) AND lp.purpose='repayment') AS paid FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.loan_installments i ON (i.society_id,i.application_id)=(d.society_id,d.application_id) WHERE (d.society_id,d.member_id)=(p.society_id,p.member_id) AND d.settled_at IS NULL) q WHERE q.cumulative>q.paid ORDER BY q.installment_no LIMIT 1) AS due, "+
    memberArrearsCountSql('p.society_id','p.member_id')+" AS arrears_count, "+
    memberLoanRemainingSql('p.society_id','p.member_id')+" AS loan_remaining, "+
    memberSavingsBalanceSql('p.society_id','p.member_id')+" AS savings_balance",
    'FROM participants p JOIN vidyanidhi.members m ON (m.society_id,m.id)=(p.society_id,p.member_id) JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(p.society_id,p.officer_id)',
    'LEFT JOIN roster r ON (r.society_id,r.member_id,r.officer_id)=(p.society_id,p.member_id,p.officer_id)',
    'LEFT JOIN receipt_totals t ON (t.society_id,t.member_id,t.officer_id)=(p.society_id,p.member_id,p.officer_id)',
    'LEFT JOIN latest last ON (last.society_id,last.member_id,last.officer_id)=(p.society_id,p.member_id,p.officer_id)',
    "WHERE strpos(lower(normalize(m.full_name)),lower("+search+"))>0 OR strpos(translate(lower(m.member_number),'০১২৩৪৫৬৭৮৯','0123456789'),translate(lower("+search+"),'০১২৩৪৫৬৭৮৯','0123456789'))>0 ORDER BY m.full_name,m.id,p.officer_id LIMIT 101)",
    "SELECT json_build_object('rows',(SELECT coalesce(json_agg(visible ORDER BY full_name,sort_id,officer_id),'[]'::json) FROM visible),",
    "'officers',(SELECT coalesce(json_agg(staff ORDER BY name),'[]'::json) FROM staff),",
    "'mobile',count(*) FILTER(WHERE entry_source='mobile'),'members',count(DISTINCT member_id),'total',coalesce(sum(amount_bdt),0),",
    "'display_name',(SELECT display_name FROM actor),'has_photo',(SELECT has_photo FROM actor),",
    "'unassigned',(SELECT count(*) FROM actor JOIN vidyanidhi.members m USING(society_id) WHERE actor.role IN ('admin','manager') AND m.status='active' AND NOT EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id)=(m.society_id,m.id) AND a.released_at IS NULL))) FROM selected_receipts;"
  ].join(' ')));
  if (officer && !report.officers.some(item=>item.id===officer)) return redirect(response,'/collection?'+new URLSearchParams({day:date,q:term}));
  const receipt = url.searchParams.get('receipt');
  let notice = '';
  if (validRecordId(receipt)) {
    const saved=await query('SELECT c.amount_bdt::text FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments a ON (a.society_id,a.id)=(c.society_id,c.assignment_id) JOIN vidyanidhi.staff_accounts actor ON actor.society_id=c.society_id AND actor.id='+session.accountId+' WHERE actor.enabled AND NOT actor.password_change_required AND c.id='+receipt+' AND c.society_id='+singleSociety+' AND (actor.role IN (\'admin\',\'manager\') OR a.officer_id=actor.id)');
    if(saved) notice=collectionSuccess(receipt,saved,'রসিদ নম্বর '+receipt+'।','/collection?focus=search#collection-member-search');
  }
  return send(response,200,collectionDeskPage(date,report,{...access,canCollect:canCollectFrom(request,access)},String(session.accountId),{
    today,officer,term,device:collectionDevice(request),notice,focusSearch:url.searchParams.get('focus')==='search',
  }));
}

async function quickCollection(request,response) {
  const session=activeSession(request);
  if(!session)return redirect(response,'/login');
  const access=await officerAccess(session);
  if(!access)return redirect(response,'/login');
  if(session.temporary||access.temporary)return redirect(response,'/password/change');
  if(request.method!=='POST'||!isFormPost(request))return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
  if(!canCollectFrom(request,access))return send(response,403,render('<p>'+collectionPermissionMessage(request,access)+'</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
  const fields=await readForm(request);
  if(!fields)return send(response,413,render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
  const [memberId,assignmentId,extra]=(fields.get('member_id')??'').split(':');
  const requestId=fields.get('request_id');
  const amount=normalizedAmount(fields.get('amount'));
  if(!validRecordId(memberId)||!amount||fields.get('purpose')!=='regular'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId??''))return send(response,400,render('<p>সদস্য ও আদায়ের অঙ্ক যাচাই করুন।</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
  if(extra!==undefined||!validRecordId(assignmentId))return send(response,409,render('<p>আদায়ের ফর্মটি আবার খুলে সদস্যের বর্তমান অফিসার যাচাই করুন।</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
  if(!allocationConfirmed(fields))return send(response,400,render('<p>কিস্তি/সঞ্চয়ের ভাগ নিশ্চিত করা হয়নি। এক রসিদে একটি পূর্ণ কিস্তি কেটে বাকি টাকা সঞ্চয়ে যাবে, আর কিস্তির কম জমা পুরোটাই সঞ্চয়ে যাবে — সদস্যকে জানিয়ে নিশ্চিতকরণের ঘরে টিক দিন।</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
  try {
    const receipt=await recordOfficeCollection(session,memberId,assignmentId,requestId,amount,'regular',collectionDevice(request));
    if(!validRecordId(receipt))return send(response,409,render('<p>'+await collectionDenial(session,request,memberId,assignmentId)+'</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
    return redirect(response,'/collection?receipt='+receipt);
  } catch(error) {
    if(error.databaseCode==='42501')return send(response,403,render('<p>'+await collectionDenial(session,request,memberId,assignmentId)+'</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
    if(error.databaseCode==='23514')return send(response,409,render('<p>শুক্রবার, ঘোষিত ছুটি অথবা দিনের হিসাব বন্ধ। নতুন আদায় নেওয়া যাচ্ছে না।</p>'));
    if(['22023','P0001'].includes(error.databaseCode))return send(response,409,render('<p>আদায়ের তথ্য বা হিসাব যাচাই হয়নি। সদস্য ও টাকার অঙ্ক মিলিয়ে আবার চেষ্টা করুন।</p><p><a href="/collection">দৈনিক আদায়ে ফিরুন</a></p>'));
    throw error;
  }
}


function savingsReserveFacts(reserve) {
  if (!reserve) return '';
  return '<h3>চলমান ঋণের জন্য সংরক্ষিত সঞ্চয়</h3>' + printFacts([
    ['মূল ঋণ',bnTaka(reserve.principal)],
    ['ন্যূনতম রাখতে হবে (মূল ঋণের ১৫%)',bnTaka(reserve.required)],
        ['ন্যূনতমের চেয়ে বেশি সঞ্চয়',bnTaka(reserve.excess)],
    ['ন্যূনতম পূরণে আরও প্রয়োজন',bnTaka(reserve.shortfall)],
  ]);
}

function memberSavingsPage(data, role, notice = '', failed = false) {
  const member = data.member;
  const accounts = data.accounts;
  const openAccounts = accounts.filter(account => !account.closed);
  const entries = accounts.map(account => '<li><strong>' + escapeHtml(account.label) + '</strong> · ' +
    bnTaka(account.balance) + ' বর্তমান ব্যালেন্স' + (account.closed ? ' · বন্ধ' : '') +
    '<span class="member-meta"> · দৈনিক লক্ষ্য ' + bnTaka(account.target) + '</span></li>').join('');
  const url = '/members/savings?id=' + escapeHtml(member.id);
  const create = role === 'admin' ? '<details' + (failed ? ' open' : '') + '><summary>সঞ্চয় হিসাব খুলুন</summary>' +
    '<form method="post" action="' + url + '"><input type="hidden" name="action" value="open">' +
    '<label for="savings-label">হিসাবের নাম</label><input id="savings-label" name="label" maxlength="80" required>' +
    '<button type="submit">হিসাব খুলুন</button></form></details>' : '';
  const receiptOptions = data.receipts.map(receipt => '<option value="' + escapeHtml(receipt.id) + '">রসিদ ' +
    bnNum(receipt.id) + ' · ' + bnTaka(receipt.amount) + ' · ' + bnDay(receipt.day) + '</option>').join('');
  const accountOptions = openAccounts.map(account => '<option value="' + escapeHtml(account.id) + '">' +
    escapeHtml(account.label) + '</option>').join('');
  const withdrawal = role === 'admin' && accountOptions ? '<details><summary>সঞ্চয় উত্তোলন</summary>' +
    '<form method="post" action="' + url + '"><input type="hidden" name="action" value="withdraw">' +
    '<input type="hidden" name="request" value="' + randomUUID() + '">' +
    '<input type="hidden" name="day" value="' + localReportDate.format(new Date()) + '">' +
    '<label for="withdraw-account">সঞ্চয় হিসাব</label><select id="withdraw-account" name="account" required>' +
    '<option value="">হিসাব বাছুন</option>' + accountOptions + '</select>' +
    '<label for="withdraw-amount">টাকার পরিমাণ (৳)</label><input id="withdraw-amount" name="amount" inputmode="decimal" autocomplete="off" maxlength="15" required>' +
    '<label for="withdraw-reason">উত্তোলনের কারণ</label><input id="withdraw-reason" name="reason" maxlength="200" required>' +
    '<p>নগদ উত্তোলন হলে খাতায় পোস্ট করুন।</p><button type="submit">উত্তোলন খাতায় পোস্ট করুন</button></form></details>' : '';
  const post = role !== 'admin' ? '' : receiptOptions && accountOptions
    ? '<h2>রসিদ সঞ্চয়ে পোস্ট করুন</h2><form method="post" action="' + url + '">' +
      '<input type="hidden" name="action" value="post"><label for="receipt">আদায়ের রসিদ</label>' +
      '<select id="receipt" name="receipt" required><option value="">রসিদ বাছুন</option>' + receiptOptions + '</select>' +
      '<label for="savings-account">সঞ্চয় হিসাব</label><select id="savings-account" name="account" required>' +
      '<option value="">হিসাব বাছুন</option>' + accountOptions +
      '</select><button type="submit">সঞ্চয়ে পোস্ট করুন</button></form>'
    : '<p>' + (openAccounts.length ? 'পোস্ট করার মতো নতুন আদায়ের রসিদ নেই।' : 'জমা পোস্টের আগে একটি সঞ্চয় হিসাব খুলুন।') + '</p>';
  return renderWorkspace('সদস্যের সঞ্চয়', 'members', role,
    '<p><strong>' + escapeHtml(member.full_name) + '</strong> · ' + escapeHtml(member.member_number) + '</p>' +
    (notice ? '<p role="' + (failed ? 'alert' : 'status') + '">' + escapeHtml(notice) + '</p>' : '') +
    (entries ? '<ul class="items">' + entries + '</ul>' : '<p>এই সদস্যের সঞ্চয় হিসাব নেই।</p>') +
    '<p><a href="' + url + '&amp;view=statement">সঞ্চয় ও আদায়ের বিবরণী</a></p>' +
    savingsReserveFacts(data.reserve) + withdrawal + create + post + '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>', {navActive:'savings'});
}

async function savingsDetails(session, memberId, journalId, statement = false) {
  const activitySql = statement ? [
    "SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC, r.id DESC), '[]'::json) FROM (",
    "SELECT c.id, c.id::text AS receipt, c.amount_bdt::text AS amount, c.recorded_at,",
    "to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day,",
    "CASE WHEN p.journal_id IS NOT NULL AND j.posted_at IS NOT NULL THEN 'savings'",
    "WHEN j.posted_at IS NOT NULL THEN 'posted' ELSE 'pending' END AS status",
    'FROM member_scope m JOIN vidyanidhi.member_assignments a ON (a.society_id, a.member_id) = (m.society_id, m.id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id, c.assignment_id) = (a.society_id, a.id)',
    'LEFT JOIN vidyanidhi.journal_entries j ON (j.society_id, j.collection_id) = (c.society_id, c.id)',
    'LEFT JOIN vidyanidhi.savings_receipt_postings p ON (p.society_id, p.journal_id) = (j.society_id, j.id)',
    "WHERE m.role IN ('admin','manager') OR (m.role = 'credit_officer' AND a.officer_id = " + session.accountId + ')',
    'ORDER BY c.recorded_at DESC, c.id DESC LIMIT 51) r',
  ].join(' ') : "SELECT '[]'::json";
  const withdrawalSql = statement ? [
    "SELECT coalesce(json_agg(w ORDER BY w.day DESC,w.sort_id DESC), '[]'::json) FROM (",
    "SELECT j.id AS sort_id,j.id::text AS journal,j.entry_day::text AS day,s.label,round(w.amount_bdt,2)::text AS amount",
    'FROM member_scope m JOIN vidyanidhi.savings_accounts s ON (s.society_id,s.member_id)=(m.society_id,m.id)',
    'JOIN vidyanidhi.savings_withdrawals w ON (w.society_id,w.account_id)=(s.society_id,s.id)',
    'JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(w.society_id,w.journal_id)',
    "WHERE m.role IN ('admin','manager') AND j.posted_at IS NOT NULL",
    'ORDER BY j.entry_day DESC,j.id DESC LIMIT 51) w',
  ].join(' ') : "SELECT '[]'::json";
  const recentReceiptSql = [
    "SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC, r.id DESC), '[]'::json) FROM (",
    'SELECT c.id::text, c.amount_bdt::text AS amount, c.recorded_at,',
    "to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day",
    'FROM member_scope m JOIN vidyanidhi.member_assignments a ON (a.society_id, a.member_id) = (m.society_id, m.id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id, c.assignment_id) = (a.society_id, a.id)',
    "WHERE m.role = 'admin' AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j",
    'WHERE (j.society_id, j.collection_id) = (c.society_id, c.id))',
    'ORDER BY c.recorded_at DESC, c.id DESC LIMIT 50) r',
  ].join(' ');
  const result = await query([
    'WITH member_scope AS (',
    'SELECT m.id, m.society_id, m.full_name, m.member_number, actor.role FROM vidyanidhi.members m',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id = m.society_id AND actor.id = ' + session.accountId,
    'WHERE actor.enabled AND NOT actor.password_change_required AND m.society_id = ' + singleSociety + ' AND m.id = ' + memberId,
    "AND (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND EXISTS (",
    'SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id, a.member_id) = (m.society_id, m.id)',
    'AND a.officer_id = actor.id AND a.released_at IS NULL)))',
    '), accounts AS (',
    'SELECT s.id::text, s.label, s.daily_target_bdt::text AS target, s.closed_at IS NOT NULL AS closed,',
    "round(s.opening_bdt+coalesce(sum(l.amount_bdt),0),2)::text AS deposited,",
    "round(s.opening_bdt+coalesce(sum(l.amount_bdt),0)-coalesce((SELECT sum(w.amount_bdt) FROM vidyanidhi.savings_withdrawals w",
    "WHERE (w.society_id,w.account_id)=(s.society_id,s.id)),0),2)::text AS balance,",
    "round(coalesce((SELECT sum(w.amount_bdt) FROM vidyanidhi.savings_withdrawals w",
    "WHERE (w.society_id,w.account_id)=(s.society_id,s.id)),0),2)::text AS withdrawn",
    'FROM member_scope m JOIN vidyanidhi.savings_accounts s ON (s.society_id, s.member_id) = (m.society_id, m.id)',
    'LEFT JOIN vidyanidhi.savings_receipt_postings p ON (p.society_id, p.savings_account_id) = (s.society_id, s.id)',
    'LEFT JOIN vidyanidhi.journal_entries j ON (j.society_id, j.id) = (p.society_id, p.journal_id) AND j.posted_at IS NOT NULL',
    'LEFT JOIN vidyanidhi.journal_lines l ON (l.society_id, l.journal_id) = (j.society_id, j.id)',
    "AND l.side = 'credit' AND l.account_code = 'member_savings_payable' GROUP BY s.id",
    ') SELECT json_build_object(',
    "'member', json_build_object('id', m.id::text, 'full_name', m.full_name, 'member_number', m.member_number),",
    "'accounts', (SELECT coalesce(json_agg(accounts ORDER BY accounts.label, accounts.id), '[]'::json) FROM accounts),",
    "'savings_total', (SELECT round(coalesce(sum(balance::numeric),0),2)::text FROM accounts),",
    "'reserve', (SELECT json_build_object('principal',round(d.principal_bdt,2)::text,",
    "'required',round(r.minimum,2)::text,'savings',round(r.saved,2)::text,",
    "'excess',round(greatest(r.saved-r.minimum,0),2)::text,'shortfall',round(greatest(r.minimum-r.saved,0),2)::text)",
    'FROM vidyanidhi.disbursed_loans d CROSS JOIN LATERAL (SELECT ceil(d.principal_bdt*15)/100 AS minimum,',
    'coalesce((SELECT sum(balance::numeric) FROM accounts),0) AS saved) r',
    "WHERE (d.society_id,d.member_id)=(m.society_id,m.id) AND d.settled_at IS NULL AND m.role IN ('admin','manager')),",
    "'receipts', (" + recentReceiptSql + "),",
    "'activity', (" + activitySql + "),",
    "'withdrawals', (" + withdrawalSql + "),",
    "'posted', EXISTS(SELECT 1 FROM vidyanidhi.savings_receipt_postings p JOIN vidyanidhi.savings_accounts s",
    'ON (s.society_id, s.id) = (p.society_id, p.savings_account_id)',
    'WHERE (s.society_id, s.member_id) = (m.society_id, m.id) AND p.journal_id = ' + journalId + '))',
    'FROM member_scope m;',
  ].join('\n'));
  return result ? JSON.parse(result) : null;
}

async function openSavingsAccount(session, memberId, label) {
  return query([
    'BEGIN;',
    "SELECT pg_advisory_xact_lock(hashtextextended('open_savings:' || " + memberId + '::text, 0));',
    'WITH actor AS MATERIALIZED (SELECT a.society_id FROM vidyanidhi.staff_accounts a',
    'JOIN vidyanidhi.members m ON m.society_id = a.society_id AND m.id = ' + memberId,
    'WHERE a.id = ' + session.accountId + " AND a.enabled AND a.role = 'admin' AND NOT a.password_change_required",
    'AND a.society_id = ' + singleSociety + ' FOR SHARE OF a),',
    'created AS (INSERT INTO vidyanidhi.savings_accounts (society_id, member_id, label)',
    'SELECT society_id, ' + memberId + ', ' + sqlText(label) + ' FROM actor WHERE NOT EXISTS (',
    'SELECT 1 FROM vidyanidhi.savings_accounts s WHERE s.society_id = actor.society_id AND s.member_id = ' + memberId +
      ' AND s.closed_at IS NULL AND lower(s.label) = lower(' + sqlText(label) + ')) RETURNING id)',
    "SELECT CASE WHEN EXISTS(SELECT 1 FROM created) THEN 'opened' WHEN EXISTS(SELECT 1 FROM actor) THEN 'duplicate' ELSE 'forbidden' END;",
    'COMMIT;',
  ].join('\n'));
}

function memberStatement(response, data) {
  const member = data.member;
  const facts = printFacts([['সদস্য', member.full_name], ['সদস্য নম্বর', member.member_number]]);
  const accounts = data.accounts.map(account => '<tr><th scope="row">' + escapeHtml(account.label) +
    (account.closed ? ' · বন্ধ' : '') + '</th><td class="amount">' + bnTaka(account.deposited) + '</td><td class="amount">' + bnTaka(account.withdrawn) +
    '</td><td class="amount">' + bnTaka(account.balance) + '</td></tr>').join('');
  const statuses = { savings: 'সঞ্চয়ে পোস্ট হয়েছে', posted: 'খাতায় পোস্ট হয়েছে', pending: 'পোস্টের অপেক্ষায়' };
  const receipts = data.activity.slice(0, 50).map(receipt =>
    '<tr><td>' + bnDay(receipt.day) + '</td><th scope="row"><a href="/print/receipt?id=' +
    escapeHtml(receipt.receipt) + '">' + bnNum(receipt.receipt) + '</a></th><td class="amount">' +
    bnTaka(receipt.amount) + '</td><td>' + escapeHtml(statuses[receipt.status]) + '</td></tr>').join('');
  const savings = '<h3>সঞ্চয় হিসাবে পোস্ট করা জমা</h3>' + (accounts
    ? '<div class="print-table-scroll"><table><thead><tr><th scope="col">হিসাব</th><th scope="col">মোট জমা</th><th scope="col">মোট উত্তোলন</th><th scope="col">বর্তমান ব্যালেন্স</th></tr></thead><tbody>' + accounts + '</tbody></table></div>'
    : '<p>সঞ্চয় হিসাব নেই।</p>');
  const activity = '<h3>আদায়ের রসিদ</h3>' + (receipts
    ? '<div class="print-table-scroll"><table><thead><tr><th scope="col">তারিখ</th><th scope="col">রসিদ</th><th scope="col">আদায়</th>' +
      '<th scope="col">অবস্থা</th></tr></thead><tbody>' + receipts + '</tbody></table></div>'
    : '<p>দেখানোর মতো আদায়ের রসিদ নেই।</p>');
  const withdrawals = data.withdrawals.slice(0,50).map(row =>
    '<tr><td>' + bnDay(row.day) + '</td><th scope="row">' + escapeHtml(row.label) +
    '</th><td class="amount">' + bnTaka(row.amount) + '</td><td><a href="/print/voucher?id=' +
    escapeHtml(row.journal) + '">' + bnNum(row.journal) + '</a></td></tr>').join('');
  const withdrawalHistory = withdrawals ? '<h3>সঞ্চয় উত্তোলনের ইতিহাস</h3><div class="print-table-scroll"><table><thead><tr>' +
    '<th scope="col">তারিখ</th><th scope="col">হিসাব</th><th scope="col">উত্তোলন</th><th scope="col">ভাউচার</th>' +
    '</tr></thead><tbody>' + withdrawals + '</tbody></table></div>' +
    (data.withdrawals.length > 50 ? '<p>সর্বশেষ ৫০টি উত্তোলন দেখানো হচ্ছে।</p>' : '') : '';
  const limit = data.activity.length > 50 ? '<p>সর্বশেষ ৫০টি রসিদ দেখানো হচ্ছে।</p>' : '';
  return printPage(response, 'সদস্যের সঞ্চয় ও আদায়ের বিবরণী', facts + savings + savingsReserveFacts(data.reserve) + withdrawalHistory + activity + limit,
    '/members/savings?id=' + member.id);
}

async function memberSavings(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  const memberId = url.searchParams.get('id');
  if (!validRecordId(memberId)) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const requestedJournal = url.searchParams.get('posted');
  const statement = request.method === 'GET' && url.searchParams.get('view') === 'statement';
  const details = await savingsDetails(session, memberId, validRecordId(requestedJournal) ? requestedJournal : 'NULL', statement);
  if (!details) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  if (statement) return memberStatement(response, details);
  if (request.method === 'GET') {
    return send(response, 200, memberSavingsPage(details, access.role,
      access.role === 'admin' && details.posted ? 'রসিদ সঞ্চয় হিসাবে পোস্ট হয়েছে।' : ''));
  }
  if (access.role !== 'admin' || !isFormPost(request)) {
    return send(response, 403, render('<p>শুধু অ্যাডমিন এই কাজ করতে পারবেন।</p>'));
  }
  const fields = await readForm(request);
  if (!fields) return send(response, 413, render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
  const action = fields.get('action');
  const base = '/members/savings?id=' + memberId;
  const error = (status, message) => send(response, status, memberSavingsPage(details, access.role, message, true));

  if (action === 'withdraw') {
    const account = fields.get('account');
    const amount = normalizedAmount(fields.get('amount'));
    const day = reportDate(fields.get('day'));
    const key = fields.get('request');
    const reason = fields.get('reason')?.trim().normalize('NFC') ?? '';
    if (!validRecordId(account) || !amount || !day || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key ?? '') ||
        !reason || reason.length > 200 || /[\u0000-\u001f\u007f-\u009f]/u.test(reason)) {
      return error(400, 'সঠিক হিসাব, পরিমাণ ও কারণ দিন।');
    }
    try {
      const journal = await query('SELECT vidyanidhi.post_savings_withdrawal(' + singleSociety + ', ' + session.accountId +
        ', ' + memberId + ', ' + account + ", '" + key + "'::uuid, '" + day + "'::date, " + amount + ', ' + sqlText(reason) + ');');
      return redirect(response, '/print/voucher?id=' + journal);
    } catch (failure) {
      if (failure.databaseCode === 'P0001') return error(409, 'এই হিসাবে পর্যাপ্ত সঞ্চয় নেই।');
      if (failure.databaseCode === 'P0002') return error(409, 'উত্তোলনের পর মূল ঋণের অন্তত ১৫% সঞ্চয়ে রাখতে হবে।');
      if (failure.databaseCode === 'P0003') return error(409, 'ক্যাশবুকে পর্যাপ্ত নগদ নেই।');
      if (failure.databaseCode === '23514') return error(409, 'দিনের হিসাব বন্ধ হয়েছে।');
      if (failure.databaseCode === '22023') return error(400, 'সচল সঞ্চয় হিসাব এবং আজকের তারিখ ব্যবহার করুন।');
      if (failure.databaseCode === '23505') return error(409, 'এই উত্তোলন নম্বরটি আগেই ব্যবহার হয়েছে।');
      if (failure.databaseCode === '42501') return error(403, 'উত্তোলন পোস্ট করার অনুমতি নেই।');
      throw failure;
    }
  }

  if (action === 'open') {
    const label = fields.get('label')?.trim().normalize('NFC') ?? '';
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(label)) {
      return error(400, 'সঞ্চয় হিসাবের নাম দিন।');
    }
    const result = await openSavingsAccount(session, memberId, label);
    if (result === 'duplicate') return error(409, 'এই নামে ইতিমধ্যে একটি চালু সঞ্চয় হিসাব আছে।');
    if (result !== 'opened') return error(403, 'অ্যাডমিনের অনুমতি যাচাই করা যায়নি।');
    return redirect(response, base);
  }

  const receipt = fields.get('receipt');
  const account = fields.get('account');
  if (action !== 'post' || !validRecordId(receipt) || !validRecordId(account)) {
    return error(400, 'সঠিক রসিদ ও সঞ্চয় হিসাব বাছুন।');
  }
  try {
    const journal = await query(
      'SELECT vidyanidhi.post_savings_receipt(s.society_id, ' + session.accountId + ', ' + receipt + ', s.id) ' +
      'FROM vidyanidhi.savings_accounts s WHERE s.id = ' + account + ' AND s.member_id = ' + memberId +
      ' AND s.society_id = ' + singleSociety + ';'
    );
    if (!validRecordId(journal)) return error(400, 'এই সদস্যের সঞ্চয় হিসাব বাছুন।');
    return redirect(response, base + '&posted=' + journal);
  } catch (failure) {
    if (failure.databaseCode === '22023') return error(400, 'এই রসিদটি বাছা সঞ্চয় হিসাবে পোস্ট করা যাবে না।');
    if (failure.databaseCode === '23505') return error(409, 'রসিদটি ইতিমধ্যে অন্য হিসাবে পোস্ট হয়েছে।');
    if (failure.databaseCode === '42501') return error(403, 'অ্যাডমিনের অনুমতি যাচাই করা যায়নি।');
    if (failure.databaseCode === '23514') return error(409, 'খাতায় পোস্ট করা যায়নি। লেনদেনের দিন ও খাতের সেটিংস যাচাই করুন।');
    throw failure;
  }
}



function renderCashClosing(date, report, role, countedInput = '') {
  if (report.counted !== null && report.counted !== undefined) {
    const difference=Math.abs(Math.round(Number(report.counted)*100)-Math.round(Number(report.closing)*100));
    return '<section class="cash-day-result"><h2 id="daily-cash-closing">দৈনিক সমাপনী</h2>' +
      '<p>হাতে গোনা নগদ <strong>' + bnTaka(report.counted) + '</strong></p>' +
      '<p class="cash-day-seal" role="status" data-match="' + (difference===0) + '">' +
      (difference===0?'✓ ':'') + bnDay(date) + ' · দিন বন্ধ · পার্থক্য ' + bnTaka(difference/100) + '</p></section>';
  }
  if (report.latest_closed && date <= report.latest_closed) {
    return '<h2 id="daily-cash-closing">দৈনিক সমাপনী</h2><p>তারিখটি বন্ধ হওয়া হিসাবের সময়সীমায় পড়েছে।</p>';
  }
  if (date > localReportDate.format(new Date())) return '';
  const waiting = Number(report.pending ?? 0);
  return '<h2 id="daily-cash-closing">দৈনিক সমাপনী</h2>' +
    (waiting ? '<p>পোস্ট বাকি রসিদ: <strong>' + bnNum(waiting) + '</strong>। আগে রসিদগুলো খাতায় পোস্ট করুন।</p>'
      : ['admin','manager'].includes(role) ? '<p>হাতে গোনা নগদ লিখে মিলিয়ে নিন। দিন বন্ধ হলে ওই তারিখ পর্যন্ত নতুন লেনদেন পোস্ট করা যাবে না।</p>' +
        (!report.accounts.length ? '<p role="alert">এই তারিখ পর্যন্ত খাতায় কোনো হিসাব পোস্ট হয়নি। দিন বন্ধ করার আগে প্রারম্ভিক হিসাব যাচাই করুন।</p>' : '') +
        '<form class="cash-day-form" method="post" action="/reports/cashbook?day=' + escapeHtml(date) + '">' +
        '<label for="counted-cash">হাতে গোনা নগদ (৳)</label><input id="counted-cash" aria-describedby="cash-count-hint" name="counted" inputmode="decimal" autocomplete="off" maxlength="20" required value="' + escapeHtml(countedInput) + '">' +
        '<small id="cash-count-hint" role="status"></small><button type="submit" id="close-day-submit">দিন বন্ধ করুন</button></form>'
      : '<p>দিনের সমাপনী এখনো হয়নি।</p>');
}




async function termDepositPolicy(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>এই নীতিমালা অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const kind=url.searchParams.get('kind')==='fdr'?'fdr':'dps';
  const label=kind==='dps'?'ডিপিএস':'এফডিআর';
  const path='/reports/term-deposits/policy?kind='+kind;
  const earlyLabels={blocked:'আগাম ভাঙানো যাবে না',principal_only:'শুধু মূল জমা ফেরত',manual:'নথিভুক্ত শর্ত অনুযায়ী'};
  let error='';
  if (request.method==='POST') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>শুধু অ্যাডমিন নীতিমালা সংরক্ষণ করতে পারবেন।</p>'));
    const fields=await readForm(request);
    if (!fields) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    const rate=normalizedAmount(fields.get('rate'),true);
    const months=normalizedAmount(fields.get('months'));
    const early=fields.get('early');
    const note=(fields.get('note')??'').trim().normalize('NFC');
    if (rate===null || Number(rate)>100 || !/^[0-9]{1,3}$/.test(months??'') || Number(months)>600 ||
        !Object.hasOwn(earlyLabels,early) || note.length>500 || (early==='manual' && !note)) {
      error='লাভের হার, পূর্ণ মাসের মেয়াদ ও আগাম ভাঙানোর শর্ত যাচাই করুন।';
    } else {
      const values=[sqlText(kind),sqlText(rate)+'::numeric',sqlText(months)+'::integer',sqlText(early),sqlText(note)].join(',');
      const saved=await query(
        'WITH actor AS MATERIALIZED (SELECT society_id,id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
        " AND society_id="+singleSociety+" AND enabled AND NOT password_change_required AND role='admin' FOR SHARE) "+
        'INSERT INTO vidyanidhi.term_deposit_policies(society_id,recorded_by,kind,annual_rate,term_months,early_mode,early_note) '+
        'SELECT society_id,id,'+values+' FROM actor RETURNING id;'
      );
      if (!saved) return send(response,403,render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
      return redirect(response,path+'&saved=1');
    }
  }
  const history=JSON.parse(await query(
    "SELECT coalesce(json_agg(p ORDER BY p.id DESC),'[]'::json) FROM (SELECT p.id,p.annual_rate::text,p.term_months,p.early_mode,p.early_note,"+
    "to_char(p.recorded_at AT TIME ZONE 'Asia/Dhaka','YYYY-MM-DD HH24:MI') AS recorded, a.username AS admin FROM vidyanidhi.term_deposit_policies p "+
    'JOIN vidyanidhi.staff_accounts a ON (a.society_id,a.id)=(p.society_id,p.recorded_by) WHERE p.society_id='+singleSociety+
    ' AND p.kind='+sqlText(kind)+' ORDER BY p.id DESC LIMIT 20) p;',reportQueryOptions));
  const latest=history[0];
  const number=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const form=access.role==='admin'?'<h2>নতুন সংস্করণ সংরক্ষণ</h2><form method="post" action="'+path+'"><label>বার্ষিক লাভের হার (%)'+
    '<input name="rate" inputmode="decimal" maxlength="8" value="'+escapeHtml(latest?.annual_rate??'')+'" required></label>'+
    '<label>মেয়াদ (মাস)<input name="months" inputmode="numeric" maxlength="3" value="'+escapeHtml(latest?.term_months??'')+'" required></label>'+
    '<label>আগাম ভাঙানোর নিয়ম<select name="early" required><option value="">নিয়ম বেছে নিন</option>'+
    Object.entries(earlyLabels).map(([key,text])=>'<option value="'+key+'"'+(latest?.early_mode===key?' selected':'')+'>'+text+'</option>').join('')+
    '</select></label><label>শর্তের বিবরণ<textarea name="note" maxlength="500">'+escapeHtml(latest?.early_note??'')+'</textarea></label>'+
    '<button>নীতিমালা সংরক্ষণ করুন</button></form>':'';
  return send(response,error?400:200,renderWorkspace(label+' নীতিমালা','deposits',access.role,
    '<p><a href="/reports/term-deposits?kind='+kind+'">চুক্তির তালিকায় ফিরুন</a></p>'+
    (error?'<p role="alert">'+error+'</p>':url.searchParams.get('saved')==='1'?'<p role="status">নীতিমালা সংরক্ষিত হয়েছে।</p>':'')+
    '<section class="closing-step"><h2>সর্বশেষ সংরক্ষিত নিয়ম</h2>'+
    (latest?'<strong>'+number.format(latest.annual_rate)+'% বার্ষিক · '+number.format(latest.term_months)+' মাস</strong><p>'+
      escapeHtml(earlyLabels[latest.early_mode])+(latest.early_note?' · '+escapeHtml(latest.early_note):'')+'</p>':'<p>এখনও নিয়ম সংরক্ষণ করা হয়নি।</p>')+
    '</section>'+form+(history.length?'<h2>পরিবর্তনের ইতিহাস</h2><ul>'+history.map(row=>'<li>'+bnDateTime(row.recorded)+' · '+
      escapeHtml(row.admin)+' · '+number.format(row.annual_rate)+'% · '+number.format(row.term_months)+' মাস · '+escapeHtml(earlyLabels[row.early_mode])+'</li>').join('')+'</ul>':'')+
    '<p class="muted">নীতিমালা সংরক্ষণে পুরোনো চুক্তি বা খাতার অঙ্ক বদলায় না।</p>'));
}

async function termDepositRegister(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>এই রেজিস্টার অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const route = '/reports/term-deposits';
  const kind = url.searchParams.get('kind') === 'fdr' ? 'fdr' : 'dps';
  const label = kind === 'fdr' ? 'এফডিআর' : 'ডিপিএস';
  let error = '';
  let status = 200;
  if (request.method === 'POST') {
    if (access.role !== 'admin' || !isFormPost(request)) return send(response,403,render('<p>চুক্তি যোগ করতে অ্যাডমিনের অনুমতি প্রয়োজন।</p>'));
    const fields = await readForm(request);
    if (!fields) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    if (fields.has('fdr_contract')) {
      const id = fields.get('fdr_contract');
      if (kind !== 'fdr' || !validRecordId(id)) return send(response,400,render('<p>সঠিক এফডিআর চুক্তি বেছে নিন।</p>'));
      try {
        await query('SELECT vidyanidhi.post_fdr_deposit('+[singleSociety,session.accountId,id].join(',')+');');
        return redirect(response,route+'?kind=fdr&funded=1');
      } catch (failure) {
        if (!['23514','22023','42501'].includes(failure.databaseCode)) throw failure;
        status = 409;
        error = 'জমা পোস্ট করা যায়নি। চুক্তি, অনুমতি ও দিনের নগদ সমাপনী যাচাই করুন।';
      }
    } else {
      const member = (fields.get('member') ?? '').trim().normalize('NFC');
      const reference = (fields.get('reference') ?? '').trim().normalize('NFC');
      const opened = reportDate(fields.get('opened'));
      const policy = fields.get('policy') ?? '';
      const maturity = policy ? null : reportDate(fields.get('maturity'));
      const amount = normalizedAmount(fields.get('amount'));
      if (!member || member.length > 32 || !reference || reference.length > 60 || !opened || (policy ? !validRecordId(policy) || fields.get('maturity') : !maturity || opened >= maturity) || opened > localReportDate.format(new Date()) || !amount) {
        status = 400;
        error = 'সদস্য নম্বর, চুক্তি নম্বর, শুরুর তারিখ, মেয়াদপূর্তি ও টাকার অঙ্ক যাচাই করুন।';
      } else {
        const saved = await query(
          'WITH actor AS MATERIALIZED (SELECT id,society_id FROM vidyanidhi.staff_accounts WHERE id=' + session.accountId +
          " AND society_id=" + singleSociety + " AND enabled AND NOT password_change_required AND role='admin' FOR SHARE) " +
          'INSERT INTO vidyanidhi.term_deposit_contracts (society_id,member_id,kind,reference,opened_on,matures_on,contract_amount,recorded_by,policy_id) ' +
          'SELECT actor.society_id,m.id,' + [sqlText(kind),sqlText(reference),sqlText(opened)+'::date'].join(',') + ',' +
          (policy ? '(' + sqlText(opened) + '::date + make_interval(months => policy.term_months))::date' : sqlText(maturity)+'::date') +
          ',' + sqlText(amount) + '::numeric,actor.id,' + (policy ? 'policy.id' : 'NULL') + ' FROM actor ' +
          (policy ? 'JOIN vidyanidhi.term_deposit_policies policy ON policy.society_id=actor.society_id AND policy.kind=' + sqlText(kind) +
            ' AND policy.id=' + policy + ' AND policy.id=(SELECT max(p.id) FROM vidyanidhi.term_deposit_policies p WHERE p.society_id=actor.society_id AND p.kind=policy.kind) ' : '') +
          'JOIN vidyanidhi.members m ON m.society_id=actor.society_id AND m.member_number=' + sqlText(member) +
          ' ON CONFLICT (society_id,kind,reference) DO NOTHING RETURNING id;'
        );
        if (saved) return redirect(response,route+'?kind='+kind+'&saved=1');
        status = 409;
        error = 'সদস্য নম্বর পাওয়া যায়নি, চুক্তি নম্বরটি আগে ব্যবহৃত হয়েছে, অথবা নীতিমালা বা অনুমতি বদলেছে।';
    }
  }
  }
  const pageText = url.searchParams.get('page') ?? '1';
  const page = /^[1-9][0-9]{0,4}$/.test(pageText) ? Number(pageText) : 1;
  const records = JSON.parse(await query(
    "SELECT coalesce(json_agg(r ORDER BY r.id DESC),'[]'::json) FROM (SELECT t.id,m.member_number,m.full_name,t.reference,t.opened_on,t.matures_on,t.policy_id::text,policy.annual_rate::text AS rate,funding.journal_id::text,t.contract_amount::text AS amount " +
    'FROM vidyanidhi.term_deposit_contracts t JOIN vidyanidhi.members m ON (m.society_id,m.id)=(t.society_id,t.member_id) ' +
    'LEFT JOIN vidyanidhi.term_deposit_policies policy ON policy.id=t.policy_id AND policy.society_id=t.society_id ' +
    'LEFT JOIN vidyanidhi.fdr_deposit_postings funding ON (funding.society_id,funding.contract_id)=(t.society_id,t.id) ' +
    'WHERE t.society_id='+singleSociety+' AND t.kind='+sqlText(kind)+' ORDER BY t.id DESC LIMIT 51 OFFSET '+((page-1)*50)+') r;',
    reportQueryOptions));
  const format = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const latest = access.role === 'admin' ? JSON.parse(await query(
    "SELECT coalesce((SELECT row_to_json(p)::text FROM (SELECT id::text, annual_rate::text, term_months FROM vidyanidhi.term_deposit_policies WHERE society_id=" +
    singleSociety + " AND kind=" + sqlText(kind) + " ORDER BY id DESC LIMIT 1) p),'null');",
    reportQueryOptions)) : null;
  const adminForm = policy => '<details'+(error?' open':'')+'><summary>'+(policy?'নতুন ':'পুরোনো ')+label+' চুক্তি যোগ করুন</summary><form method="post" action="'+route+'?kind='+kind+'">'+
    (policy?'<input type="hidden" name="policy" value="'+escapeHtml(policy.id)+'"><p>সংস্করণ '+format.format(policy.id)+' · '+format.format(policy.annual_rate)+'% বার্ষিক · '+format.format(policy.term_months)+' মাস</p>':'')+
    '<label>সদস্য নম্বর<input name="member" maxlength="32" required></label><label>চুক্তি নম্বর<input name="reference" maxlength="60" required></label>'+
    '<label>শুরুর তারিখ<input type="date" name="opened" required></label>'+(policy?'':'<label>মেয়াদপূর্তির তারিখ<input type="date" name="maturity" required></label>')+
    '<label>'+(kind==='dps'?'মাসিক কিস্তি':'চুক্তির মূল জমা')+' (৳)<input name="amount" inputmode="decimal" required></label><button>চুক্তি সংরক্ষণ করুন</button></form></details>';
  const form = access.role === 'admin' ? (latest ? adminForm(latest) : '<p>নতুন চুক্তি যোগ করতে আগে নীতিমালা সংরক্ষণ করুন।</p>') + adminForm(null) : '';
  const table = records.length ? '<div class="table-scroll"><table><thead><tr><th>সদস্য</th><th>চুক্তি</th><th>মেয়াদপূর্তি</th><th>' +
    (kind==='dps'?'মাসিক কিস্তি':'মূল জমা')+'</th><th>নীতিমালা</th>'+(kind==='fdr'?'<th>জমার অবস্থা</th>':'')+'<th>নিষ্পত্তি</th></tr></thead><tbody>'+records.slice(0,50).map(row=>'<tr><td>'+
    escapeHtml(row.full_name)+' · '+escapeHtml(row.member_number)+'</td><td>'+(kind==='dps'?'<a href="/reports/term-deposits/schedule?id='+escapeHtml(row.id)+'">'+escapeHtml(row.reference)+'</a>':escapeHtml(row.reference))+'</td><td>'+bnDay(row.matures_on)+
    '</td><td>৳'+format.format(row.amount)+'</td><td>'+(row.policy_id?'সংস্করণ '+format.format(row.policy_id)+' · '+format.format(row.rate)+'%':'পুরোনো চুক্তি')+'</td>'+
    (kind==='fdr'?'<td>'+(row.journal_id?'<a href="/print/fdr-receipt?id='+escapeHtml(row.journal_id)+'">এফডিআর রসিদ দেখুন</a>':
      row.policy_id&&access.role==='admin'?'<form method="post" action="'+route+'?kind=fdr"><button name="fdr_contract" value="'+escapeHtml(row.id)+'">৳'+format.format(row.amount)+' নগদ পোস্ট করুন</button></form>':
      row.policy_id?'জমা পোস্ট হয়নি':'পুরোনো স্থিতি যাচাই প্রয়োজন')+'</td>':'')+'<td><a href="/reports/term-deposits/settlement?id='+escapeHtml(row.id)+'">নিষ্পত্তি দেখুন</a></td></tr>').join('')+'</tbody></table></div>' : '<p>এই ধরনের কোনো চুক্তি যোগ করা হয়নি।</p>';
  const pagination=(page>1?'<a href="'+route+'?kind='+kind+'&amp;page='+(page-1)+'">আগের পৃষ্ঠা</a> ':'')+
    (records.length>50?'<a href="'+route+'?kind='+kind+'&amp;page='+(page+1)+'">পরের পৃষ্ঠা</a>':'');
  const visible=records.slice(0,50);
  const todayText=localReportDate.format(new Date());
  const soon=new Date(todayText+'T00:00:00Z'); soon.setUTCDate(soon.getUTCDate()+30);
  const soonText=soon.toISOString().slice(0,10);
  const maturing=visible.filter(row=>row.matures_on>=todayText && row.matures_on<=soonText).length;
  const unposted=kind==='fdr'?visible.filter(row=>row.policy_id && !row.journal_id).length:0;
  const visibleAmount=visible.reduce((sum,row)=>sum+Number(row.amount||0),0);
  const depositFocus=depositModuleFocus({kind,policyMissing:access.role==='admin'&&!latest,unposted,maturing,total:visible.length});
  const depositPanel=moduleFocusPanel({eyebrow:'সঞ্চয়ের ডাল',...depositFocus,numbers:[
    [label+' চুক্তি',format.format(visible.length)+'টি',records.length>50?'এই পৃষ্ঠায় দেখানো':'রেজিস্টারে'],
    [kind==='dps'?'মাসিক কিস্তির যোগফল':'মূল জমার যোগফল','৳'+format.format(visibleAmount),'দেখানো চুক্তি থেকে'],
    ['৩০ দিনে মেয়াদ',format.format(maturing)+'টি',unposted?format.format(unposted)+'টি জমা পোস্ট বাকি':'পোস্ট বাকি নেই'],
  ]});
  return send(response,status,renderWorkspace('মেয়াদি সঞ্চয়','deposits',access.role,
    '<div class="desk-actions"><ul><li><a href="'+route+'?kind=dps"'+(kind==='dps'?' aria-current="page"':'')+'>ডিপিএস</a></li><li><a href="'+route+
    '?kind=fdr"'+(kind==='fdr'?' aria-current="page"':'')+'>এফডিআর</a></li></ul></div>'+depositPanel+'<h2 id="deposit-register">'+label+' চুক্তি</h2>'+
    '<p><a href="/reports/term-deposits/policy?kind='+kind+'">'+label+' নীতিমালা দেখুন</a></p>'+
    '<p>পুরোনো ও নতুন চুক্তির রেজিস্টার। নতুন এফডিআরের নগদ মূল জমা আলাদাভাবে পোস্ট করুন।</p>'+
    (error?'<p role="alert">'+error+'</p>':url.searchParams.get('saved')==='1'?'<p role="status">চুক্তি সংরক্ষিত হয়েছে।</p>':url.searchParams.get('funded')==='1'?'<p role="status">এফডিআরের মূল জমা খাতায় যোগ হয়েছে।</p>':'')+table+pagination+form));
}



// Hard cap for manual DPS/FDR settlement profit, mirrored in migration 064:
// floor to paisa of SUM(tranche * annual_rate/100 * days_held/365) over every
// posted deposit tranche. Early principal_only or a 0% policy rate caps at 0.
function settlementProfitCap(tranches = [], annualRate = 0, {early = false, earlyMode = ''} = {}) {
  if (early && earlyMode === 'principal_only') return 0;
  const rate = Number(annualRate) || 0;
  if (rate <= 0) return 0;
  const total = tranches.reduce((sum, tranche) =>
    sum + (Number(tranche.amount) || 0) * rate / 100 * Math.max(0, Number(tranche.days) || 0) / 365, 0);
  return Math.floor(total * 100) / 100;
}

function termDepositSettlementPage(row, role, accountId, route, error = '', notice = '') {
  const number = new Intl.NumberFormat('bn-BD', {maximumFractionDigits: 2});
  const early = row.matures_on > localReportDate.format(new Date());
  const principalOnly = early && row.early_mode === 'principal_only';
  const ready = row.current_contract && (early ? row.early_mode !== 'blocked' && Number(row.principal) > 0 : row.funded);
  const cap = Number(row.cap_amount || 0);
  const statusText = !row.current_contract ? 'পুরোনো চুক্তিতে আগে স্থিতি আমদানি করুন।' :
    early && row.early_mode === 'blocked' ? 'চুক্তির নিয়ম অনুযায়ী আগাম নিষ্পত্তি করা যাবে না।' :
    !ready ? (early ? 'আগাম নিষ্পত্তির জন্য খাতায় অন্তত একটি জমা থাকতে হবে।' : 'নিষ্পত্তির আগে সম্পূর্ণ মূল জমা খাতায় যোগ করুন।') :
    principalOnly ? 'আগাম নিষ্পত্তিতে খাতায় জমা মূল টাকা ফেরত যাবে, লাভ ৳০।' :
    early ? 'চুক্তির নথিভুক্ত শর্ত মিলিয়ে লাভের প্রস্তাব দিন।' : 'মেয়াদ ও মূল জমা যাচাই হয়েছে। নথির লাভ প্রস্তাব করুন।';
  const capText = row.current_contract ?
    '<p>সর্বোচ্চ লাভ <strong>৳' + number.format(cap) + '</strong> · নীতিমালা ' + number.format(row.annual_rate || 0) +
    '% বার্ষিক। প্রতিটি জমা যতদিন সমিতির কাছে ছিল, সেই দিনের হিসেবে এই সীমা — এর বেশি লাভ বসানো যাবে না।' +
    (Number(row.annual_rate || 0) <= 0 ? ' নীতিমালায় লাভের হার ০%, তাই লাভ ৳০-এর বেশি হবে না।' : '') + '</p>' : '';
  const pending = row.pending_proposal;
  const pendingPanel = pending && !row.journal_id ?
    '<section class="closing-step"><h2>নিষ্পত্তির প্রস্তাব অনুমোদনের অপেক্ষায়</h2>' +
    '<p>প্রস্তাবিত লাভ <strong>৳' + number.format(pending.profit) + '</strong> · সীমা ৳' + number.format(pending.cap_amount) +
    ' · নথি ' + escapeHtml(pending.reference) + ' · প্রস্তাবকারী ' + escapeHtml(pending.proposer || 'অজানা') + '</p>' +
    '<p>অনুমোদন না হওয়া পর্যন্ত খাতায় কোনো পোস্ট হবে না, নগদও যাবে না।</p>' +
    (String(pending.proposed_by) === String(accountId) ?
      '<p role="status">নিজের প্রস্তাব নিজে অনুমোদন করা যাবে না — অন্য অ্যাডমিন বা ম্যানেজারকে সিদ্ধান্ত দিতে বলুন।</p>' :
      '<form method="post" action="' + route + '"><input type="hidden" name="action" value="approve">' +
      '<input type="hidden" name="proposal" value="' + escapeHtml(pending.id) + '">' +
      '<label><input name="reviewed" value="yes" type="checkbox" required> মূল টাকা, লাভ ও নথি যাচাই করেছি</label>' +
      '<button>অনুমোদন করে নগদ নিষ্পত্তি পোস্ট করুন</button></form>' +
      '<form method="post" action="' + route + '"><input type="hidden" name="action" value="reject">' +
      '<input type="hidden" name="proposal" value="' + escapeHtml(pending.id) + '">' +
      '<label>নাকচের কারণ<input name="note" maxlength="300" required></label>' +
      '<button>প্রস্তাব নাকচ করুন</button></form>') + '</section>' : '';
  const form = ready && !row.journal_id && !pending ?
    '<form method="post" action="' + route + '"><input type="hidden" name="action" value="propose">' +
    (principalOnly || cap <= 0 ? '<input type="hidden" name="profit" value="0">' :
      '<label>নথিতে যাচাই করা লাভ (৳) — সর্বোচ্চ ৳' + number.format(cap) +
      '<input name="profit" inputmode="decimal" required></label>') +
    '<label>নিষ্পত্তির অনুমোদন বা নথি নম্বর<input name="reference" maxlength="120" required></label>' +
    '<label><input name="reviewed" value="yes" type="checkbox" required> নগদ পরিশোধ ও লাভের অঙ্ক যাচাই করেছি</label>' +
    '<button>নিষ্পত্তির প্রস্তাব দিন</button>' +
    '<p>প্রস্তাব দিলেই পোস্ট হবে না — অন্য অ্যাডমিন বা ম্যানেজার অনুমোদন করলে তবেই খাতায় পোস্ট ও নগদ পরিশোধ হবে।</p></form>' : '';
  return '<p><a href="/reports/term-deposits?kind=' + row.kind + '">চুক্তির তালিকায় ফিরুন</a> · ' +
    '<a href="/reports/term-deposits/settlements">অনুমোদন বাকি প্রস্তাব</a></p><h2>' + escapeHtml(row.full_name) + '</h2><p>' +
    escapeHtml(row.member_number) + ' · ' + escapeHtml(row.reference) + '</p>' +
    '<dl class="ledger-summary"><div><dt>খাতায় জমা মূল টাকা</dt><dd>৳' + number.format(row.principal) + '</dd></div>' +
    '<div><dt>মেয়াদপূর্তি</dt><dd>' + bnDay(row.matures_on) + '</dd></div>' +
    '<div><dt>সর্বোচ্চ লাভ (সীমা)</dt><dd>৳' + number.format(cap) + '</dd></div></dl>' +
    (error ? '<p role="alert">' + escapeHtml(error) + '</p>' : '') +
    (notice ? '<p role="status">' + escapeHtml(notice) + '</p>' : '') +
    (row.journal_id ? '<p role="status">নিষ্পত্তি হয়েছে · লাভ ৳' + number.format(row.profit) + ' · নথি ' + escapeHtml(row.verified_reference) +
       ' · <a href="/print/voucher?id=' + escapeHtml(row.journal_id) + '">ভাউচার দেখুন</a></p>' :
       '<p>' + statusText + '</p>' + capText +
       (early && row.early_mode === 'manual' && row.early_note ? '<p>' + escapeHtml(row.early_note) + '</p>' : '') +
       (row.last_rejection ? '<p>আগের প্রস্তাব নাকচ হয়েছে: ' + escapeHtml(row.last_rejection) + '</p>' : '')) +
    pendingPanel + form;
}

async function termDepositSettlement(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>নিষ্পত্তি অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const id=url.searchParams.get('id');
  if (!validRecordId(id)) return send(response,404,render('<p>চুক্তি পাওয়া যায়নি।</p>'));
  const route='/reports/term-deposits/settlement?id='+id;
  const loadRow=async()=>JSON.parse(await query(
    "SELECT row_to_json(r) FROM (SELECT t.kind,t.reference,t.opened_on,t.matures_on,m.full_name,m.member_number,"+
    " CASE WHEN t.kind='fdr' THEN CASE WHEN f.journal_id IS NOT NULL THEN t.contract_amount ELSE 0 END "+
    " ELSE t.contract_amount*(SELECT count(*) FROM vidyanidhi.dps_installment_postings q WHERE (q.society_id,q.contract_id)=(t.society_id,t.id)) END AS principal,"+
    " CASE WHEN t.kind='fdr' THEN f.journal_id IS NOT NULL ELSE "+
    "(SELECT count(*) FROM vidyanidhi.dps_installment_postings q WHERE (q.society_id,q.contract_id)=(t.society_id,t.id))=p.term_months END AS funded,"+
    " p.id IS NOT NULL AS current_contract,p.early_mode,p.early_note,p.annual_rate::text,p.term_months,"+
    " CASE WHEN p.id IS NULL THEN 0 WHEN t.matures_on>(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date AND p.early_mode='principal_only' THEN 0"+
    " ELSE floor(coalesce((SELECT sum(t.contract_amount*p.annual_rate/100*greatest((clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-j.entry_day,0)/365)"+
    " FROM (SELECT journal_id FROM vidyanidhi.fdr_deposit_postings WHERE society_id=t.society_id AND contract_id=t.id AND t.kind='fdr'"+
    " UNION ALL SELECT journal_id FROM vidyanidhi.dps_installment_postings WHERE society_id=t.society_id AND contract_id=t.id AND t.kind='dps') posted"+
    " JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(t.society_id,posted.journal_id)),0)*100)/100 END AS cap_amount,"+
    " s.journal_id::text,s.profit::text,s.reference AS verified_reference,"+
    " (SELECT row_to_json(x) FROM (SELECT pr.id::text,pr.profit::text,pr.cap_amount::text,pr.reference,pr.proposed_by::text,"+
    " coalesce(st.display_name,st.username) AS proposer FROM vidyanidhi.term_deposit_settlement_proposals pr"+
    " JOIN vidyanidhi.staff_accounts st ON (st.society_id,st.id)=(pr.society_id,pr.proposed_by)"+
    " WHERE pr.society_id=t.society_id AND pr.contract_id=t.id AND pr.status='pending') x) AS pending_proposal,"+
    " (SELECT pr.decision_note FROM vidyanidhi.term_deposit_settlement_proposals pr"+
    " WHERE pr.society_id=t.society_id AND pr.contract_id=t.id AND pr.status='rejected' ORDER BY pr.id DESC LIMIT 1) AS last_rejection "+
    'FROM vidyanidhi.term_deposit_contracts t JOIN vidyanidhi.members m ON (m.society_id,m.id)=(t.society_id,t.member_id) '+
    'LEFT JOIN vidyanidhi.term_deposit_policies p ON (p.society_id,p.kind,p.id)=(t.society_id,t.kind,t.policy_id) '+
    'LEFT JOIN vidyanidhi.fdr_deposit_postings f ON (f.society_id,f.contract_id)=(t.society_id,t.id) '+
    'LEFT JOIN vidyanidhi.term_deposit_settlements s ON (s.society_id,s.contract_id)=(t.society_id,t.id) '+
    'WHERE t.society_id='+singleSociety+' AND t.id='+id+') r;',reportQueryOptions) || 'null');
  let row=await loadRow();
  if (!row) return send(response,404,render('<p>চুক্তি পাওয়া যায়নি।</p>'));
  let error='';
  if (request.method==='POST') {
    if (!isFormPost(request)) return send(response,403,render('<p>নিষ্পত্তির প্রস্তাব ও অনুমোদন অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
    const form=await readForm(request);
    if (!form) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    const action=form.get('action') ?? 'propose';
    const number=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
    try {
      if (action==='propose') {
        const profit=normalizedAmount(form.get('profit'),true);
        const reference=(form.get('reference')??'').trim();
        if (profit===null || !reference || reference.length>120 || form.get('reviewed')!=='yes') {
          error='যাচাই করা লাভ ও হিসাবের নথি নম্বর দিন।';
        } else if (Number(profit)>Number(row.cap_amount||0)) {
          error='লাভ সীমার বেশি — এই চুক্তিতে সর্বোচ্চ ৳'+number.format(row.cap_amount||0)+' লাভ দেওয়া যাবে (নীতিমালা '+number.format(row.annual_rate||0)+'% বার্ষিক)।';
        } else {
          await query('SELECT vidyanidhi.propose_term_deposit_settlement('+[singleSociety,session.accountId,id,sqlText(profit)+'::numeric',sqlText(reference)].join(',')+');');
          return redirect(response,route+'&proposed=1');
        }
      } else if (action==='approve' || action==='reject') {
        const proposal=form.get('proposal') ?? '';
        const note=(form.get('note')??'').trim();
        if (!validRecordId(proposal) || (action==='approve' && form.get('reviewed')!=='yes') || (action==='reject' && (!note || note.length>300))) {
          error=action==='reject'?'নাকচের কারণ লিখুন।':'অনুমোদনের আগে যাচাইয়ের ঘরে টিক দিন।';
        } else if (action==='approve') {
          const journal=await query('SELECT vidyanidhi.approve_term_deposit_settlement('+[singleSociety,session.accountId,proposal].join(',')+');');
          return redirect(response,'/print/voucher?id='+journal);
        } else {
          await query('SELECT vidyanidhi.reject_term_deposit_settlement('+[singleSociety,session.accountId,proposal,sqlText(note)].join(',')+');');
          return redirect(response,route+'&rejected=1');
        }
      } else {
        error='সঠিক কাজ বেছে নিন।';
      }
    } catch (failure) {
      if (!['23514','22023','42501','P0001','23505','P0010','P0011','P0012','P0013'].includes(failure.databaseCode)) throw failure;
      error=failure.databaseCode==='P0010'?'লাভ সীমার বেশি — এই চুক্তিতে সর্বোচ্চ ৳'+number.format(row.cap_amount||0)+' লাভ দেওয়া যাবে।':
        failure.databaseCode==='P0011'?'নিজের প্রস্তাব নিজে অনুমোদন বা নাকচ করা যাবে না — অন্য অ্যাডমিন বা ম্যানেজার সিদ্ধান্ত দেবেন।':
        failure.databaseCode==='P0012'?'প্রস্তাবের পর মূল জমা বদলেছে — এই প্রস্তাব নাকচ করে নতুন প্রস্তাব দিন।':
        failure.databaseCode==='P0001'?'হাতে পর্যাপ্ত নগদ নেই — নগদের স্থিতি ও দিনের সমাপনী যাচাই করুন।':
        failure.databaseCode==='23505'?'এই চুক্তির একটি প্রস্তাব ইতিমধ্যে অপেক্ষায় আছে, অথবা সিদ্ধান্ত হয়ে গেছে।':
        'নিষ্পত্তি হয়নি। মেয়াদ, জমা, নীতিমালা ও অনুমতি যাচাই করুন।';
      row=await loadRow() || row;
    }
  }
  const notice=url.searchParams.get('proposed')==='1'?'প্রস্তাব জমা হয়েছে। অন্য অ্যাডমিন বা ম্যানেজার অনুমোদন করলে তবেই খাতায় পোস্ট হবে।':
    url.searchParams.get('rejected')==='1'?'প্রস্তাব নাকচ হয়েছে। খাতায় কোনো পোস্ট হয়নি।':'';
  return send(response,error?409:200,renderWorkspace('মেয়াদি সঞ্চয়ের নিষ্পত্তি','deposits',access.role,
    termDepositSettlementPage(row,access.role,session.accountId,route,error,notice)));
}

async function pendingSettlementProposals(request,response) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>নিষ্পত্তির প্রস্তাব অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const rows=JSON.parse(await query(
    "SELECT coalesce(json_agg(r ORDER BY r.id),'[]'::json) FROM (SELECT pr.id::text,pr.contract_id::text,t.kind,t.reference,"+
    "m.full_name,m.member_number,pr.principal::text,pr.profit::text,pr.cap_amount::text,pr.reference AS doc,"+
    "coalesce(st.display_name,st.username) AS proposer,pr.proposed_by::text "+
    'FROM vidyanidhi.term_deposit_settlement_proposals pr '+
    'JOIN vidyanidhi.term_deposit_contracts t ON (t.society_id,t.id)=(pr.society_id,pr.contract_id) '+
    'JOIN vidyanidhi.members m ON (m.society_id,m.id)=(t.society_id,t.member_id) '+
    'JOIN vidyanidhi.staff_accounts st ON (st.society_id,st.id)=(pr.society_id,pr.proposed_by) '+
    "WHERE pr.society_id="+singleSociety+" AND pr.status='pending') r;"
  ));
  const number=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const body=rows.length?'<div class="table-scroll"><table><thead><tr><th>সদস্য</th><th>চুক্তি</th><th>মূল টাকা</th><th>প্রস্তাবিত লাভ</th><th>সীমা</th><th>প্রস্তাবকারী</th><th>সিদ্ধান্ত</th></tr></thead><tbody>'+
    rows.map(row=>'<tr><td>'+escapeHtml(row.full_name)+' · '+escapeHtml(row.member_number)+'</td><td>'+escapeHtml(row.reference)+
      ' ('+(row.kind==='dps'?'ডিপিএস':'এফডিআর')+')</td><td>৳'+number.format(row.principal)+'</td><td>৳'+number.format(row.profit)+
      '</td><td>৳'+number.format(row.cap_amount)+'</td><td>'+escapeHtml(row.proposer)+'</td>'+
      '<td><a href="/reports/term-deposits/settlement?id='+escapeHtml(row.contract_id)+'">'+
      (String(row.proposed_by)===String(session.accountId)?'নিজের প্রস্তাব — অন্যের সিদ্ধান্তের অপেক্ষায়':'যাচাই করে সিদ্ধান্ত দিন')+'</a></td></tr>').join('')+
    '</tbody></table></div>':'<p>অনুমোদনের অপেক্ষায় কোনো নিষ্পত্তির প্রস্তাব নেই।</p>';
  return send(response,200,renderWorkspace('নিষ্পত্তি অনুমোদন বাকি','deposits',access.role,
    '<p>প্রস্তাব অনুমোদন না হওয়া পর্যন্ত খাতায় পোস্ট বা নগদ পরিশোধ হয় না। নিজের প্রস্তাব নিজে অনুমোদন করা যাবে না।</p>'+body,{navActive:'alert-settlement'}));
}

async function dpsSchedule(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>কিস্তির সময়সূচি অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const id=url.searchParams.get('id');
  if (!validRecordId(id)) return send(response,404,render('<p>ডিপিএস চুক্তি পাওয়া যায়নি।</p>'));
  let notice='';
  if (request.method==='POST') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>শুধু অ্যাডমিন কিস্তি খাতায় যোগ করতে পারবেন।</p>'));
    const fields=await readForm(request);
    const installment=fields?.get('installment') ?? '';
    if (!/^[1-9][0-9]{0,2}$/.test(installment)) return send(response,400,render('<p>সঠিক কিস্তি বেছে নিন।</p>'));
    try {
      await query('SELECT vidyanidhi.post_dps_installment('+[singleSociety,session.accountId,id,installment].join(',')+');');
      return redirect(response,'/reports/term-deposits/schedule?id='+id+'&saved=1');
    } catch (error) {
      if (!['23514','22023','42501'].includes(error.databaseCode)) throw error;
      notice=error.databaseCode==='23514'?'খাতায় যোগ করা যায়নি। দিনের হিসাব বন্ধ কি না যাচাই করুন।':'এই কিস্তি খাতায় যোগ করার অনুমতি বা চুক্তির তথ্য যাচাই করুন।';
    }
  }
  const data=await query(
    'SELECT row_to_json(r) FROM (SELECT t.reference,m.full_name,m.member_number,t.opened_on,t.matures_on,t.contract_amount::text AS amount,p.term_months,s.journal_id IS NOT NULL AS settled,' +
    "(t.contract_amount * p.term_months)::text AS total, (SELECT json_agg(json_build_object('number',n,'due',(t.opened_on+make_interval(months=>n))::date,'journal',pay.journal_id::text) ORDER BY n) " +
    'FROM generate_series(1,p.term_months) AS due(n) LEFT JOIN vidyanidhi.dps_installment_postings pay ON (pay.society_id,pay.contract_id,pay.installment_number)=(t.society_id,t.id,n)) AS installments FROM vidyanidhi.term_deposit_contracts t ' +
    'JOIN vidyanidhi.members m ON (m.society_id,m.id)=(t.society_id,t.member_id) ' +
    'LEFT JOIN vidyanidhi.term_deposit_policies p ON (p.society_id,p.kind,p.id)=(t.society_id,t.kind,t.policy_id) ' +
    'LEFT JOIN vidyanidhi.term_deposit_settlements s ON (s.society_id,s.contract_id)=(t.society_id,t.id) ' +
    "WHERE t.kind='dps' AND t.society_id="+singleSociety+' AND t.id='+id+') r;'
  );
  if (!data) return send(response,404,render('<p>ডিপিএস চুক্তি পাওয়া যায়নি।</p>'));
  const contract=JSON.parse(data);
  const n=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const date=new Intl.DateTimeFormat('bn-BD',{dateStyle:'long',timeZone:'Asia/Dhaka'});
  const day=value=>date.format(new Date(value+'T00:00:00Z'));
  const amount='৳'+n.format(contract.amount);
  const action='/reports/term-deposits/schedule?id='+id;
  return send(response,notice?409:200,renderWorkspace('ডিপিএস কিস্তির সময়সূচি','deposits',access.role,
    (notice?'<p role="alert">'+notice+'</p>':url.searchParams.get('saved')==='1'?'<p role="status">কিস্তি খাতায় যোগ হয়েছে।</p>':'')+
    '<p><a href="/reports/term-deposits?kind=dps">ডিপিএস তালিকায় ফিরুন</a></p><h2>'+escapeHtml(contract.full_name)+'</h2><p>'+
    escapeHtml(contract.member_number)+' · চুক্তি '+escapeHtml(contract.reference)+'</p>'+
    '<dl class="ledger-summary"><div><dt>মাসিক কিস্তি</dt><dd>'+amount+'</dd></div><div><dt>মেয়াদপূর্তি</dt><dd>'+day(contract.matures_on)+'</dd></div>'+
    (contract.total?'<div><dt>পরিকল্পিত মোট জমা</dt><dd>৳'+n.format(contract.total)+'</dd></div>':'')+'</dl>'+
    (contract.installments?'<p>প্রথম কিস্তি শুরুর এক মাস পর। প্রতিটি পূর্ণ নগদ কিস্তি আলাদাভাবে খাতায় যোগ করা যায়।</p><div class="table-scroll"><table><thead><tr><th>কিস্তি</th><th>নির্ধারিত তারিখ</th><th>অঙ্ক</th><th>খাতার অবস্থা</th></tr></thead><tbody>'+
      contract.installments.map(row=>'<tr><td>'+n.format(row.number)+'</td><td>'+day(row.due)+'</td><td>'+amount+'</td><td>'+
        (row.journal?'<a href="/print/voucher?id='+escapeHtml(row.journal)+'">ভাউচার দেখুন</a>':contract.settled?'চুক্তি নিষ্পত্তি হয়েছে':access.role==='admin'?
          '<form method="post" action="'+action+'"><button name="installment" value="'+row.number+'">'+amount+' নগদ জমা পোস্ট করুন</button></form>':'জমা পোস্ট হয়নি')+'</td></tr>').join('')+
      '</tbody></table></div>':'<p>পুরোনো চুক্তিটির কিস্তির সময়সূচি তুলতে মূল চুক্তির কিস্তির তালিকা প্রয়োজন।</p>')));
}



function openingPaisa(amount) {
  const [whole,fraction='']=amount.split('.');
  return BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
}

function openingMemberRows(input) {
  const rows=[];
  const seen=new Set();
  for (const [index,line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const [raw,loan,savings,...extra]=line.split('\t');
    const member=raw.trim().normalize('NFC');
    const principal=normalizedAmount(loan,true);
    const deposits=normalizedAmount(savings,true);
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u.test(member) || principal===null || deposits===null || extra.length || seen.has(member)) {
      return {error:index+1};
    }
    seen.add(member);
    rows.push({member,principal,deposits});
  }
  return {rows};
}

function openingLoanSchedule(input, members) {
  const expected=new Map(members.map(row=>[row.member,openingPaisa(row.principal)]));
  const seen=new Set(), dates=new Set(), actual=new Map();
  let lineCount=0;
  for (const [index,line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const [raw,due,sequence,principal,profit,...extra]=line.split('\t');
    const member=raw.trim().normalize('NFC');
    const n=normalizedAmount(sequence), base=normalizedAmount(principal,true), earnings=normalizedAmount(profit,true);
    const key=member+':'+n;
    const dateKey=member+':'+due;
    if (extra.length || !expected.has(member) || !reportDate(due) || !/^[1-9][0-9]{0,3}$/.test(n??'') || Number(n)>112 ||
        base===null || earnings===null || openingPaisa(base)+openingPaisa(earnings)===0n || seen.has(key) || dates.has(dateKey)) return {error:index+1};
    seen.add(key);
    dates.add(dateKey);
    actual.set(member,(actual.get(member)??0n)+openingPaisa(base));
    lineCount++;
  }
  const mismatches=[...expected].filter(([member,total])=>(actual.get(member)??0n)!==total).map(([member])=>member);
  return {lineCount,mismatches};
}

function openingSavingsAccounts(input, members) {
  const expected=new Map(members.map(row=>[row.member,openingPaisa(row.deposits)]));
  const seen=new Set(),actual=new Map();
  for (const [index,line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const [raw,rawAccount,rawLabel,balance,...extra]=line.split('\t');
    const member=raw.trim().normalize('NFC');
    const account=(rawAccount??'').trim().normalize('NFC');
    const label=(rawLabel??'').trim().normalize('NFC');
    const amount=normalizedAmount(balance,true);
    const key=JSON.stringify([member,account]);
    if (extra.length || !expected.has(member) || !account || account.length>60 || !label || label.length>80 ||
        amount===null || seen.has(key)) return {error:index+1};
    seen.add(key);
    actual.set(member,(actual.get(member)??0n)+openingPaisa(amount));
  }
  return {count:seen.size,mismatches:[...expected].filter(([member,total])=>(actual.get(member)??0n)!==total).map(([member])=>member)};
}

function openingLoanContracts(input, members, openingDay) {
  const expected=new Map(members.map(row=>[row.member,openingPaisa(row.principal)]));
  const seen=new Set(),references=new Set();
  for (const [index,line] of input.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const [raw,rawReference,rawIssued,rawPrincipal,...extra]=line.split('\t');
    const member=raw.trim().normalize('NFC');
    const reference=(rawReference??'').trim().normalize('NFC');
    const issued=reportDate(rawIssued?.trim());
    const principal=normalizedAmount(rawPrincipal);
    if (extra.length || !expected.has(member) || !reference || reference.length>60 || !issued || issued>openingDay ||
        principal===null || openingPaisa(principal)<expected.get(member) || seen.has(member) || references.has(reference)) return {error:index+1};
    seen.add(member);
    references.add(reference);
  }
  return {count:seen.size,missing:[...expected].filter(([member,principal])=>principal>0n&&!seen.has(member)).map(([member])=>member)};
}

function enhanceQuickAssignment() {
  const root=document.getElementById('quick-assignment');
  const filters=root.querySelector('#assignment-filters');
  const form=root.querySelector('#assignment-submit');
  const officer=root.querySelector('#assignment-officer');
  const list=root.querySelector('#assignment-list');
  const pages=root.querySelector('#assignment-pages');
  const total=root.querySelector('#assignment-total');
  const selection=root.querySelector('#assignment-selection');
  const picked=root.querySelector('#assignment-picked');
  const jumpCount=root.querySelector('#assignment-jump-count');
  const clear=root.querySelector('#assignment-clear');
  const all=root.querySelector('#assignment-all');
  const bulk=root.querySelector('#assignment-bulk');
  const selected=new Map();
  const number=new Intl.NumberFormat('bn-BD');
  const limit=Number(root.dataset.limit);
  let activeRequest;
  const memberKey=input=>input.value.split(':',1)[0];
  const memberDetails=input=>{
    const row=input.closest('.assignment-row');
    return {value:input.value,officer:row.dataset.officer,name:row.querySelector('strong').textContent,
      current:row.querySelector('.assignment-current').textContent,area:row.querySelector('.assignment-area').textContent};
  };

  function refreshSelection(message='') {
    const visible=[];
    for(const row of list.querySelectorAll('.assignment-row')) {
      const checkbox=row.querySelector('input');
      const button=row.querySelector('button');
      const same=Boolean(officer.value)&&row.dataset.officer===officer.value;
      checkbox.disabled=same||officer.options.length<2;
      button.disabled=!officer.value||same;
      checkbox.checked=selected.get(memberKey(checkbox))?.value===checkbox.value;
      button.textContent=same?'বরাদ্দ আছে':row.dataset.officer?'পরিবর্তন':'বরাদ্দ দিন';
      if(!checkbox.disabled)visible.push(checkbox);
    }
    const checked=visible.filter(input=>input.checked).length;
    all.disabled=!visible.length;
    all.checked=visible.length>0&&checked===visible.length;
    all.indeterminate=checked>0&&checked<visible.length;
    bulk.disabled=!selected.size||!officer.value;
    bulk.textContent=selected.size?number.format(selected.size)+' জনকে বরাদ্দ করুন':'নির্বাচিতদের বরাদ্দ করুন';
    const hidden=selected.size-checked;
    selection.textContent=message||(selected.size?number.format(selected.size)+' জন নির্বাচিত'+
      (hidden?' · '+number.format(hidden)+' জন এই তালিকার বাইরে':''):'সদস্য তালিকা থেকে টিক দিন।');
    picked.replaceChildren();
    for(const member of selected.values()) {
      const item=document.createElement('li');
      const name=document.createElement('strong');
      const current=document.createElement('small');
      name.textContent=member.name;
      current.textContent=member.area+' · বর্তমান অফিসার: '+member.current;
      item.append(name,current);
      picked.append(item);
    }
    jumpCount.parentElement.hidden=!selected.size;
    jumpCount.textContent=number.format(selected.size)+' জন নির্বাচিত';
    picked.hidden=!selected.size;
    clear.hidden=!selected.size;
    return visible;
  }

  async function load(nextPage) {
    activeRequest?.abort();
    const controller=new AbortController();
    activeRequest=controller;
    const url=new URL(filters.action);
    const params=new URLSearchParams(new FormData(filters));
    const searchParams=new URLSearchParams(params);
    searchParams.set('page',nextPage);
    searchParams.set('data','1');
    const endpoint=new URL(url);
    endpoint.search=searchParams;
    try {
      const response=await fetch(endpoint,{signal:controller.signal});
      if(!response.ok)throw Error('Could not load members');
      const data=await response.json();
      if(activeRequest!==controller)return;
      params.set('page',data.page);
      params.set('officer',officer.value);
      url.search=params;
      form.action=url.href;
      list.innerHTML=data.rows;
      pages.innerHTML=data.paging;
      total.textContent=data.total;
      let changed=false;
      for(const row of list.querySelectorAll('.assignment-row input')) {
        const key=memberKey(row);
        if(selected.has(key)&&selected.get(key).value!==row.value) {
          selected.delete(key);
          changed=true;
        }
      }
      refreshSelection(changed?'কোনো সদস্যের বরাদ্দ বদলেছে। তালিকা দেখে আবার বাছুন।':'');
    } catch(error) {
      if(error.name!=='AbortError')refreshSelection('সদস্য তালিকা লোড হয়নি। আবার খুঁজুন।');
    }
  }

  all.hidden=false;
  list.addEventListener('change',event=>{
    const input=event.target;
    if(input.name!=='member')return;
    const key=memberKey(input);
    if(!input.checked)selected.delete(key);
    else if(selected.has(key)||selected.size<limit)selected.set(key,memberDetails(input));
    else {refreshSelection('একবারে ১০০ জন পর্যন্ত বরাদ্দ দিন।');return;}
    refreshSelection();
  });
  all.addEventListener('change',()=>{
    const check=all.checked;
    const inputs=refreshSelection();
    for(const input of inputs) {
      const key=memberKey(input);
      if(!check)selected.delete(key);
      else if(selected.has(key)||selected.size<limit)selected.set(key,memberDetails(input));
    }
    refreshSelection(check&&inputs.some(input=>!selected.has(memberKey(input)))?'একবারে ১০০ জন পর্যন্ত বরাদ্দ দিন।':'');
  });
  officer.addEventListener('change',()=>{
    filters.elements.officer.value=officer.value;
    for(const [key,current] of selected)if(officer.value&&current.officer===officer.value)selected.delete(key);
    const url=new URL(form.action);
    url.searchParams.set('officer',officer.value);
    form.action=url.href;
    refreshSelection();
  });
  clear.addEventListener('click',()=>{selected.clear();refreshSelection();});
  filters.addEventListener('submit',event=>{event.preventDefault();load(1);});
  filters.elements.area.addEventListener('change',()=>load(1));
  pages.addEventListener('click',event=>{
    const link=event.target.closest('a[data-page]');
    if(link){event.preventDefault();load(Number(link.dataset.page));}
  });
  form.addEventListener('submit',event=>{
    for(const input of form.querySelectorAll('[data-selected-member]'))input.remove();
    if(event.submitter?.name==='single')return;
    if(!selected.size){event.preventDefault();return;}
    const checked=new Set([...list.querySelectorAll('input:checked:not(:disabled)')].map(input=>input.value));
    for(const {value} of selected.values()){
      if(checked.has(value))continue;
      const input=document.createElement('input');
      input.type='hidden';
      input.name='member';
      input.value=value;
      input.dataset.selectedMember='';
      form.append(input);
    }
  });
  refreshSelection();
}

const quickAssignmentScript=inlineFunctionScript(enhanceQuickAssignment);
const quickAssignmentHash=createHash('sha256').update(quickAssignmentScript).digest('base64');

function renderAllocationPreview() {
  const format = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const taka = value => '৳'+format.format(value/100);
  const quickMember = document.getElementById('quick-member');
  const quickAmount = document.getElementById('quick-collection-amount');
  const confirmations = new Map();
  const desk = document.querySelector('.video-collection-desk');
  const memberList = desk?.querySelector('.video-collection-members');
  const rows = [...(desk?.querySelectorAll('.collection-desk-table tbody tr') || [])];
  if (memberList && rows.length) {
    const controls = rows.map(row => {
      const button = document.createElement('button');
      button.type = 'button';
      const name = document.createElement('strong');
      name.textContent = row.dataset.memberName;
      const number = document.createElement('small');
      number.textContent = 'সদস্য নং '+row.dataset.memberNumber;
      button.append(name,number);
      memberList.append(button);
      return button;
    });
    const select = index => {
      rows.forEach((row,i)=>{
        row.hidden = i!==index;
        controls[i].classList.toggle('selected',i===index);
        controls[i].setAttribute('aria-pressed',String(i===index));
      });
    };
    controls.forEach((button,index)=>button.addEventListener('click',()=>{
      select(index);
      if (!window.matchMedia('(max-width:720px)').matches) return;
      const amount = rows[index].querySelector('[data-collection-total]');
      amount?.focus({preventScroll:true});
      (amount || rows[index]).scrollIntoView({block:'center'});
    }));
    memberList.hidden = false;
    desk.classList.add('video-collection-selected');
    select(Math.max(0,rows.findIndex(row=>row.querySelector('form.collection-entry-form'))));
  }
  for (const preset of document.querySelectorAll('[data-preset-amount]')) {
    preset.addEventListener('click', () => {
      const field = preset.form?.querySelector('#amount,[data-collection-total]');
      if (!field) return;
      field.value = preset.dataset.presetAmount;
      field.dispatchEvent(new Event('input',{bubbles:true}));
      field.focus();
    });
  }

  const digits = text => text.replace(/[০-৯]/g,digit=>String('০১২৩৪৫৬৭৮৯'.indexOf(digit)));
  const groupedAmount = /^[1-9][0-9]?(?:,[0-9]{2})*,[0-9]{3}(?:\.[0-9]{1,2})?$/;
  // M4 gate: while the >=2x warning is showing, nothing may submit until
  // its tick is given — real submit, drag knob, hold and keypad alike.
  // Server validation is unchanged; this only mirrors it in the UI.
  function syncGate(field) {
    const { warning, checkbox } = confirmations.get(field);
    const gated = !warning.hidden && !checkbox.checked;
    field.form.dataset.allocationGated = gated ? '1' : '';
    for (const btn of field.form.querySelectorAll(
      'button[type="submit"],button:not([type]),.drag-confirm-knob,.hold-confirm')) {
      btn.disabled = gated;
      if (gated) btn.setAttribute('aria-disabled','true');
      else btn.removeAttribute('aria-disabled');
    }
  }
  function update(field, reset = false) {
    const value = digits(field.value.trim());
    const text = groupedAmount.test(value) ? value.replaceAll(',','') : value;
    const output = field.form.querySelector('#allocation-preview');
    const container = field.closest('tr') || field.form;
    const parts = container.querySelectorAll('[data-collection-part]');
    const { warning, summary, checkbox, alwaysConfirm } = confirmations.get(field);
    if (reset) checkbox.checked = false;
    warning.hidden = true;
    checkbox.required = alwaysConfirm;
    checkbox.disabled = !alwaysConfirm;
    if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(text) || Number(text)<=0) {
      if (output) { output.textContent=''; output.classList.remove('allocation-chip','chip-green','chip-amber','chip-gold'); }
      for (const part of parts) part.textContent=part.dataset.original || taka(0);
      for (const fill of container.querySelectorAll('[data-vessel]')) fill.style.setProperty('--fill','0');
      syncGate(field);
      return;
    }
    const total = Math.round(Number(text)*100);
    const due = Math.round(Number(field.dataset.due || output?.dataset.due || '0')*100);
    const fund = field.form.querySelector('[name=purpose]')?.value==='fund';
    const installment = !fund && due>0 && total>=due ? due : 0;
    const savings = fund ? 0 : total-installment;
    for (const part of parts) part.textContent=part.dataset.collectionPart==='fund'?(part.dataset.original||taka(0)):taka(part.dataset.collectionPart==='installment'?installment:savings);
    for (const fill of container.querySelectorAll('[data-vessel]')) {
      const val=fill.dataset.vessel==='installment'?installment:savings;
      fill.style.setProperty('--fill', total ? (val/total).toFixed(3) : '0');
    }
    if (output) {
      // Preview chip mirrors LIVE posting (one full installment, surplus
      // to savings). When D1/065 deploys, this split must change with it.
      const arrears = Number(output.dataset.arrears || field.dataset.arrears || 0);
      let chipClass = 'chip-gold', chipText;
      if (fund) chipText = 'ঝুঁকি/বীমা তহবিলে ' + taka(total) + ' যাবে।';
      else if (!due) { chipClass = 'chip-green'; chipText = 'পুরো ' + taka(total) + ' সঞ্চয়ে যাবে।'; }
      else if (total < due) {
        chipClass = 'chip-amber';
        chipText = 'কিস্তির চেয়ে ' + taka(due - total) + ' কম, তাই পুরো ' + taka(total) +
          ' সঞ্চয়ে যাবে। কিস্তি বাকি থাকবে।';
      } else if (total === due) { chipClass = 'chip-green'; chipText = 'পুরো কিস্তি ✓'; }
      else if (arrears > 0 && total >= due * 2) {
        chipClass = 'chip-amber';
        chipText = '১টি কিস্তি শোধ হবে, ' + taka(savings) + ' সঞ্চয়ে যাবে। বকেয়া কিস্তি থেকেই যাবে।';
      } else chipText = 'কিস্তি ' + taka(installment) + ' + সঞ্চয় ' + taka(savings);
      output.textContent = chipText;
      output.classList.remove('chip-green','chip-amber','chip-gold');
      output.classList.add('allocation-chip', chipClass);
    }
    if (installment && total >= due * 2) {
      summary.textContent='একটি কিস্তিতে '+taka(installment)+' যাবে। বাকি '+taka(savings)+' সঞ্চয়ে জমা হবে।';
      warning.hidden = false;
      checkbox.disabled = false;
      checkbox.required = true;
    }
    syncGate(field);
  }

  function showSelectedMember() {
    const member = quickMember.selectedOptions[0]?.dataset;
    if (!member) return;
    quickAmount.dataset.due=member.due;
    const card=document.getElementById('quick-member-card');
    const row=document.createElement('div');
    row.className='directory-person';
    if (member.photo) {
      const photo=document.createElement('img');
      photo.className='directory-photo';
      photo.src=member.photo;
      photo.alt='';
      row.append(photo);
    }
    const details=document.createElement('div');
    const name=document.createElement('strong');
    name.textContent=member.name;
    const id=document.createElement('small');
    id.textContent='ID: '+member.number;
    const joined=document.createElement('small');
    joined.textContent=member.joined?'যোগদান: '+member.joined:'';
    details.append(name,id,joined);
    row.append(details);
    card.replaceChildren(row);
    document.getElementById('quick-member-cycle').textContent=member.cycle;
    update(quickAmount, true);
  }

  for (const field of document.querySelectorAll('[data-collection-total],#amount')) {
    const warning = document.createElement('div');
    warning.className = 'allocation-warning';
    const summary = document.createElement('div');
    summary.setAttribute('role','status');
    const label = document.createElement('label');
    // Reuse the server-rendered confirmation in both entry paths. A large
    // payment must show the warning without requiring a duplicate tick.
    const existing = field.form.querySelector('input[name="allocation_confirmed"]');
    const alwaysConfirm = Boolean(existing?.required);
    const checkbox = existing || document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'allocation_confirmed';
    checkbox.value = '1';
    if (existing) warning.append(summary);
    else { label.append(checkbox,'এই ভাগে জমা নিশ্চিত করছি'); warning.append(summary,label); }
    const submit = field.form.querySelector('button[type="submit"],button:not([type]),input[type="submit"]');
    if (submit) submit.before(warning);
    else field.form.append(warning);
    confirmations.set(field,{warning,summary,checkbox,alwaysConfirm});
    checkbox.addEventListener('change',()=>syncGate(field));
    field.addEventListener('input',()=>update(field,true));
    field.addEventListener('focus',()=>{
      if (groupedAmount.test(digits(field.value))) {
        field.value = field.value.replaceAll(',','');
        field.select();
      }
    });
    field.addEventListener('blur',()=>{
      const [whole,fraction,extra] = field.value.trim().split('.');
      if (!/^[১-৯1-9][০-৯0-9]{3,11}$/.test(whole) || extra!==undefined ||
          (fraction!==undefined && !/^[০-৯0-9]{1,2}$/.test(fraction))) return;
      const locale = /[০-৯]/.test(whole) ? 'bn-BD' : 'en-IN';
      const formatted = new Intl.NumberFormat(locale).format(BigInt(digits(whole)));
      field.value = fraction ? formatted+'.'+fraction : formatted;
    });
    field.form.querySelector('select[name=purpose]')?.addEventListener('change',()=>update(field,true));
    update(field);
  }

  // Bengali keypad + hold-to-confirm, on the desk rows and the profile
  // collection form alike. Only the focused/active row shows its pad (one at
  // a time); on a phone the native keyboard stays down while the pad is up,
  // on desktop typing is untouched.
  const keypadWraps = [];
  const mobilePad = () => window.matchMedia('(max-width:720px)').matches;
  for (const field of document.querySelectorAll('[data-collection-total],#amount')) {
    if (field.dataset.keypadReady) continue; field.dataset.keypadReady='1';
    const wrap=document.createElement('div'); wrap.className='keypad-wrap';
    const pad=document.createElement('div'); pad.className='bn-keypad'; pad.setAttribute('aria-label','বাংলা সংখ্যার কিপ্যাড');
    for (const key of ['১','২','৩','৪','৫','৬','৭','৮','৯','০০','০','⌫']) {
      const btn=document.createElement('button'); btn.type='button'; btn.textContent=key;
      btn.setAttribute('aria-label', key==='⌫' ? 'শেষ অঙ্ক মুছুন' : key);
      btn.addEventListener('click',()=>{
        if (key==='⌫') field.value=field.value.slice(0,-1);
        else field.value+=key;
        field.dispatchEvent(new Event('input',{bubbles:true})); field.focus();
      });
      pad.append(btn);
    }
    const hold=document.createElement('button'); hold.type='button'; hold.className='hold-confirm';
    hold.textContent = 'চেপে ধরে জমা দিন';
    hold.setAttribute('aria-label','চেপে ধরে জমা দিন। কীবোর্ডে Enter বা Space চাপলেও জমা হবে');
    let timer;
    let pointer;
    const confirm = () => {
      if (!field.form.dataset.allocationGated) field.form.requestSubmit();
    };
    const stop = () => {
      pointer = undefined;
      hold.classList.remove('holding');
      clearTimeout(timer);
      window.removeEventListener('blur',stop);
      document.removeEventListener('visibilitychange',stop);
      for (const type of ['input','change','reset']) field.form.removeEventListener(type,stop,true);
    };
    hold.addEventListener('pointerdown',event=>{
      if (pointer !== undefined || event.isPrimary === false || event.button !== 0) return;
      pointer = event.pointerId;
      hold.classList.add('holding');
      window.addEventListener('blur',stop,{once:true});
      document.addEventListener('visibilitychange',stop);
      for (const type of ['input','change','reset']) field.form.addEventListener(type,stop,true);
      timer=setTimeout(()=>{
        stop();
        if (wrap.classList.contains('is-active') && mobilePad() && !hold.disabled) confirm();
      },1000);
    });
    for (const type of ['pointerup','pointerleave','pointercancel','lostpointercapture']) {
      hold.addEventListener(type,event=>{if(event.pointerId===pointer)stop();});
    }
    hold.addEventListener('pointermove',event=>{
      if (event.pointerId!==pointer) return;
      const bounds=hold.getBoundingClientRect();
      if (event.clientX<bounds.left || event.clientX>bounds.right ||
          event.clientY<bounds.top || event.clientY>bounds.bottom) stop();
    });
    hold.addEventListener('click',event=>{if(event.detail===0)confirm();});
    wrap.append(pad,hold);
    field.after(wrap);
    keypadWraps.push({field,wrap});
    const activate = () => {
      for (const item of keypadWraps) {
        const active = item.field === field;
        item.wrap.classList.toggle('is-active', active);
        item.field.inputMode = active && mobilePad() ? 'none' : 'decimal';
      }
    };
    field.addEventListener('focus', activate);
    field.addEventListener('click', activate);
  }
  window.addEventListener('resize', () => {
    for (const {field,wrap} of keypadWraps) {
      field.inputMode = wrap.classList.contains('is-active') && mobilePad() ? 'none' : 'decimal';
    }
  });
  if (quickMember && quickAmount) {
    quickMember.addEventListener('change',showSelectedMember);
    showSelectedMember();
  }
}


// Loan application pre-calculation. Display only: every figure is paisa
// arithmetic mirroring the server product, and the posted figures always
// come from the database function at disbursement.
function renderLoanApplicationPreview() {
  const card = document.querySelector('[data-loan-preview]');
  const field = document.getElementById('loan-amount');
  if (!card || !field) return;
  const format = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const taka = paisa => '৳' + format.format(paisa / 100);
  const count = Number(card.dataset.count) || 112;
  const profitRate = Number(card.dataset.profitRate) || 0.12;
  const insuranceRate = Number(card.dataset.insuranceRate) || 0.0175;
  const limit = Number(card.dataset.limit) || 0;
  const set = (name, text) => {
    const node = card.querySelector('[data-preview="' + name + '"]');
    if (node) node.textContent = text;
  };
  const digits = text => text.replace(/[০-৯]/g, digit => String('০১২৩৪৫৬৭৮৯'.indexOf(digit)));
  function update() {
    const raw = digits(field.value.trim());
    const text = /^[1-9][0-9]?(?:,[0-9]{2})*,[0-9]{3}(?:\.[0-9]{1,2})?$/.test(raw)
      ? raw.replaceAll(',','') : raw;
    if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0) {
      for (const name of ['principal','profit','total','insurance']) set(name, '—');
      set('installment', 'পরিমাণ লিখুন');
      set('limit', '');
      return;
    }
    const principal = Math.round(Number(text) * 100);
    const profit = Math.round(principal * profitRate);
    const total = principal + profit;
    const insurance = Math.round(principal * insuranceRate);
    // Cumulative rounding, same as the disbursement schedule.
    const installmentAt = n => Math.round(total * n / count) - Math.round(total * (n - 1) / count);
    const first = installmentAt(1), last = installmentAt(count);
    set('principal', taka(principal));
    set('profit', taka(profit));
    set('total', taka(total));
    set('insurance', taka(insurance));
    set('installment', total % count === 0
      ? new Intl.NumberFormat('bn-BD').format(count) + 'টি দৈনিক × ' + taka(first)
      : 'প্রথম কিস্তি ' + taka(first) + ', শেষ কিস্তি ' + taka(last) + ' (' +
        new Intl.NumberFormat('bn-BD').format(count) + 'টি দৈনিক)');
    set('limit', limit && principal > Math.round(limit * 100)
      ? 'সমিতির সর্বোচ্চ সীমা ' + taka(Math.round(limit * 100)) + ' পার হয়ে গেছে।' : '');
  }
  field.addEventListener('input', update);
  field.addEventListener('blur', () => {
    const raw = digits(field.value.trim());
    if (!/^[1-9][0-9]{3,11}(?:\.[0-9]{1,2})?$/.test(raw)) return;
    const [whole, fraction] = raw.split('.');
    field.value = new Intl.NumberFormat('bn-BD').format(BigInt(whole)) +
      (fraction ? '.' + fraction.replace(/[0-9]/g, d => '০১২৩৪৫৬৭৮৯'[d]) : '');
  });
  const schedule = document.querySelector('[data-loan-schedule]');
  let scheduleRequest;
  async function requestSchedule(form, useApplicationAmount) {
    const values = new FormData(form);
    if (useApplicationAmount) values.set('amount', field.value);
    const url = new URL(form.action);
    url.search = new URLSearchParams(values);
    scheduleRequest?.abort();
    const request = new AbortController();
    scheduleRequest = request;
    schedule.setAttribute('aria-busy', 'true');
    const status = schedule.querySelector('[data-loan-schedule-status]');
    status.textContent = 'কিস্তির তালিকা তৈরি হচ্ছে…';
    try {
      const response = await fetch(url, {signal: request.signal});
      const html = new DOMParser().parseFromString(await response.text(), 'text/html');
      const result = html.querySelector('[data-loan-schedule-content]');
      if (!response.ok || !result) throw new Error('Schedule unavailable');
      if (scheduleRequest !== request) return;
      schedule.querySelector('[data-loan-schedule-content]').replaceWith(result);
      status.textContent = '';
    } catch (error) {
      if (error.name !== 'AbortError') status.textContent = 'তালিকা পাওয়া যায়নি। আবার চেষ্টা করুন।';
    } finally {
      if (scheduleRequest === request) schedule.removeAttribute('aria-busy');
    }
  }
  if (schedule) {
    const button = document.querySelector('[data-preview-loan-schedule]');
    button.hidden = false;
    button.addEventListener('click', () => {
      if (field.reportValidity()) requestSchedule(schedule.querySelector('form'), true);
    });
    schedule.addEventListener('submit', event => {
      event.preventDefault();
      requestSchedule(event.target, false);
    });
  }
  update();
}

const loanApplicationPreviewScript = inlineFunctionScript(renderLoanApplicationPreview);
const loanApplicationPreviewHash = createHash('sha256').update(loanApplicationPreviewScript).digest('base64');

const allocationPreviewScript = inlineFunctionScript(renderAllocationPreview);
const allocationPreviewHash = createHash('sha256').update(allocationPreviewScript).digest('base64');
const openingImportScript = "for(const input of document.querySelectorAll('[data-opening-file]')){\n input.addEventListener('change',async()=>{\n  const file=input.files[0], status=document.getElementById(input.id+'-status');\n  if(!file)return;\n  if(file.size>400000){status.textContent='৪০০ কিলোবাইটের মধ্যে TSV ফাইল দিন।';return;}\n  try{\n   const text=(await file.text()).replace(/^\\uFEFF/,'');\n   const lines=text.split(/\\r?\\n/);\n   const header=input.dataset.openingHeader;\n   if(lines[0]!==header){status.textContent='এই অংশের TSV টেমপ্লেট ব্যবহার করুন।';return;}\n   const target=document.querySelector('textarea[name=\"'+input.dataset.openingFile+'\"]');\n   if(target.value.trim() && !window.confirm('এই ঘরের আগের সারিগুলো ফাইলের সারি দিয়ে বদলাবেন?'))return;\n   target.value=lines.slice(1).join('\\n').trim();\n   status.textContent='সারি যোগ হয়েছে। স্থিতি মিলিয়ে দেখুন।';\n  }catch{status.textContent='ফাইল পড়া যায়নি। আবার চেষ্টা করুন।';}\n  finally{input.value='';}\n });\n}";
const openingImportHash = createHash('sha256').update(openingImportScript).digest('base64');
const openingSheets=[
  ['member_rows','সদস্যভিত্তিক সারাংশ','সদস্য নম্বর, ঋণের বাকি আসল, মোট সঞ্চয়'],
  ['loan_rows','পুরোনো ঋণের বাকি কিস্তি','সদস্য নম্বর, নির্ধারিত তারিখ (YYYY-MM-DD), কিস্তি নম্বর, বাকি আসল, বাকি লাভ'],
  ['savings_rows','পুরোনো সঞ্চয় হিসাব','সদস্য নম্বর, হিসাব নম্বর, হিসাবের নাম, স্থিতি'],
  ['contract_rows','পুরোনো ঋণের মূল চুক্তি','সদস্য নম্বর, ঋণচুক্তি নম্বর, বিতরণের তারিখ (YYYY-MM-DD), মূল ঋণের অঙ্ক'],
];

async function openingTemplate(request,response,url){
  const session=activeSession(request);
  if(!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if(access.role!=='admin') return send(response,403,render('<p>শুধু অ্যাডমিন এই টেমপ্লেট নিতে পারবেন।</p>'));
  const sheet=openingSheets.find(([key])=>key===url.searchParams.get('sheet'));
  if(!sheet) return send(response,404,render('<p>টেমপ্লেট পাওয়া যায়নি।</p>'));
  response.writeHead(200,{...securityHeaders,'Content-Type':'text/tab-separated-values; charset=utf-8','Content-Disposition':'attachment; filename="vidyanidhi-'+sheet[0]+'.tsv"','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'}).end('\ufeff'+sheet[2].split(', ').join('\t')+'\r\n');
}

async function openingBalanceReview(request,response) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (access.role!=='admin') return send(response,403,render('<p>প্রারম্ভিক স্থিতি যাচাই অ্যাডমিনের জন্য।</p>'));
  const path='/reports/opening-balances';
  const today=localReportDate.format(new Date());
  const accounts=[
    ['cash','হাতে গোনা নগদ','debit'],['bank','ব্যাংকে জমা','debit'],
    ['receivables','সদস্যদের ঋণের বাকি আসল','debit'],['other_assets','অন্যান্য সম্পদ','debit'],
    ['borrowings','সমিতির নিজের ঋণের বাকি আসল','credit'],['savings','সদস্যদের সঞ্চয়ের দায়','credit'],
    ['other_liabilities','অন্যান্য দায়','credit'],['equity','মূলধন ও সঞ্চিত তহবিল','credit']
  ];
  let values=new URLSearchParams({day:today}),error='',review='',notice='',revision='',ready=false;
  if (request.method==='GET') {
    const posted=await query('SELECT journal_id FROM vidyanidhi.office_opening_postings WHERE society_id='+singleSociety+';');
    if (posted) return send(response,200,renderWorkspace('প্রারম্ভিক হিসাব','opening',access.role,
      moduleFocusPanel({eyebrow:'শিকড়',title:'প্রারম্ভিক হিসাব পোস্ট হয়েছে',detail:'শিকড় এখন মূল খাতায় আছে। ভাউচার মিলিয়ে রাখুন।',href:'/reports/cashbook',action:'ক্যাশবুক দেখুন',numbers:[['ধাপ ১','মোট স্থিতি','দেওয়া হয়েছে'],['ধাপ ২','সদস্য মিল','যাচাই হয়েছে'],['ধাপ ৩','পোস্ট','সম্পূর্ণ']]})+
      '<section class="opening-section opening-post"><h2>মূল খাতায় প্রারম্ভিক স্থিতি যোগ হয়েছে</h2>'+
      '<p><a href="/print/voucher?id='+escapeHtml(posted)+'">প্রারম্ভিক হিসাবের ভাউচার</a></p></section>'));
    const draft=await query('SELECT row_to_json(d)::text FROM (SELECT revision::text,payload FROM vidyanidhi.opening_balance_drafts WHERE society_id='+singleSociety+') d;');
    if (draft) {
      const saved=JSON.parse(draft);
      values=new URLSearchParams(saved.payload);
      revision=saved.revision;
      notice='সংরক্ষিত খসড়া খোলা হয়েছে।';
    }
  }
  if (request.method==='POST') {
    if (!isFormPost(request)) return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    values=await readForm(request, 400000);
    if (!values) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    revision=values.get('revision')??'';
    if (values.get('action')==='post') {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(revision) || values.get('reviewed')!=='yes') return send(response,400,render('<p>সংরক্ষিত খসড়া খুলে মূল খাতার সঙ্গে অঙ্ক মিলিয়ে নিশ্চিত করুন।</p>'));
      try {
        const journal=await query('SELECT vidyanidhi.post_office_opening('+singleSociety+','+session.accountId+','+sqlText(revision)+'::uuid);');
        return redirect(response,'/print/voucher?id='+journal);
      } catch (failure) {
        if (!['23514','22023','42501'].includes(failure.databaseCode)) throw failure;
        return send(response,409,renderWorkspace('স্থিতি পোস্ট করা যায়নি','opening','admin','<p>খসড়ার অঙ্ক, সদস্য স্থিতি ও বিদ্যমান খাতা যাচাই করুন।</p><p><a href="'+path+'">খসড়ায় ফিরুন</a></p>'));
      }
    }
  }
  if (request.method==='POST' || revision) {
    const day=reportDate(values.get('day'));
    const amounts=accounts.map(([key])=>normalizedAmount(values.get(key),true));
    if (!day || day>today || amounts.includes(null)) error='স্থিতির তারিখ ও প্রতিটি ঘরের অঙ্ক যাচাই করুন।';
    else {
      const totals={debit:0n,credit:0n};
      accounts.forEach(([, ,side],i)=>{
        totals[side]+=openingPaisa(amounts[i]);
      });
      const diff=totals.debit-totals.credit;
      const number=new Intl.NumberFormat('bn-BD',{minimumFractionDigits:2,maximumFractionDigits:2});
      const money=paisa=>'৳'+number.format(Number(paisa)/100);
      const parsed=openingMemberRows(values.get('member_rows')??'');
      let memberReview='';
      let loanScheduleMatches=false;
      let scheduleReview='';
      let contractsReview='', contractMatches=false;
      let savingsReview='', savingsMatch=false;
      let memberMatches=openingPaisa(amounts[2])===0n && openingPaisa(amounts[5])===0n;
      if (parsed.error) error='সদস্য তালিকার '+number.format(parsed.error)+' নম্বর সারিতে ভুল বা পুনরাবৃত্তি আছে।';
      else if (parsed.rows.length>2000) error='একবারে সর্বোচ্চ ২,০০০ সদস্যের হিসাব মিলিয়ে দেখুন।';
      else if (parsed.rows.length) {
        const ids=parsed.rows.map(row=>row.member);
        const unknown=JSON.parse(await query(
          "SELECT coalesce(json_agg(x.member),'[]'::json) FROM json_array_elements_text("+sqlText(JSON.stringify(ids))+
          '::json) x(member) WHERE NOT EXISTS (SELECT 1 FROM vidyanidhi.members m WHERE m.society_id='+singleSociety+' AND m.member_number=x.member);'
        ));
        const loan=parsed.rows.reduce((sum,row)=>sum+openingPaisa(row.principal),0n),savings=parsed.rows.reduce((sum,row)=>sum+openingPaisa(row.deposits),0n);
        memberMatches=!unknown.length && loan===openingPaisa(amounts[2]) && savings===openingPaisa(amounts[5]);
        const compare=(name,key,total)=>{
          const difference=total-openingPaisa(amounts[accounts.findIndex(row=>row[0]===key)]);
          return '<div><dt>'+name+'</dt><dd>'+money(total)+'</dd><p>'+(difference===0n?'খাতার সঙ্গে মিলেছে':
            'খাতার চেয়ে '+money(difference<0n?-difference:difference)+(difference<0n?' কম':' বেশি'))+'</p></div>';
        };
        memberReview='<h2>সদস্যভিত্তিক মিল · '+number.format(parsed.rows.length)+' জন</h2><dl class="ledger-summary">'+
          compare('ঋণের বাকি আসল','receivables',loan)+compare('সদস্য সঞ্চয়','savings',savings)+'</dl>'+
          (unknown.length?'<p role="alert">সদস্য নম্বর পাওয়া যায়নি · '+unknown.slice(0,20).map(escapeHtml).join(', ')+
            (unknown.length>20?' · মোট '+number.format(unknown.length)+'টি':'')+'</p>':'<p>সব সদস্য নম্বর মিলেছে।</p>');
      } else memberReview='<p>সদস্যভিত্তিক ঋণ ও সঞ্চয় মিলাতে নিচে সদস্য তালিকা দিন।</p>';
      if (!error) {
        const schedule=openingLoanSchedule(values.get('loan_rows')??'',parsed.rows);
        if (schedule.error) error='পুরোনো ঋণের কিস্তির তালিকায় '+number.format(schedule.error)+' নম্বর সারি ভুল বা পুনরাবৃত্ত।';
        else {
          loanScheduleMatches=schedule.mismatches.length===0;
          scheduleReview='<h2>পুরোনো ঋণের কিস্তি</h2><p>'+number.format(schedule.lineCount)+'টি কিস্তির তথ্য পাওয়া গেছে।</p>'+
            (loanScheduleMatches?'<p>কিস্তির বাকি আসল সদস্যতালিকার সঙ্গে মিলেছে।</p>':
              '<p role="alert">এই সদস্যদের বাকি কিস্তির আসল মিলছে না বা তালিকা দেওয়া হয়নি · '+schedule.mismatches.slice(0,20).map(escapeHtml).join(', ')+'</p>');
        }
      }
      if (!error) {
        const savings=openingSavingsAccounts(values.get('savings_rows')??'',parsed.rows);
        if (savings.error) error='সঞ্চয় হিসাবের তালিকায় '+number.format(savings.error)+' নম্বর সারি ভুল বা পুনরাবৃত্ত।';
        else {
          savingsMatch=savings.mismatches.length===0;
          savingsReview='<h2>পুরোনো সঞ্চয় হিসাব</h2><p>'+number.format(savings.count)+'টি হিসাবের তথ্য পাওয়া গেছে।</p>'+
            (savingsMatch?'<p>হিসাবগুলোর স্থিতি সদস্যতালিকার সঙ্গে মিলেছে।</p>':
              '<p role="alert">এই সদস্যদের সঞ্চয়ের স্থিতি মিলছে না বা হিসাব দেওয়া হয়নি · '+savings.mismatches.slice(0,20).map(escapeHtml).join(', ')+'</p>');
        }
      }
      if (!error) {
        const contracts=openingLoanContracts(values.get('contract_rows')??'',parsed.rows,day);
        if (contracts.error) error='মূল ঋণচুক্তির তালিকায় '+number.format(contracts.error)+' নম্বর সারি ভুল বা পুনরাবৃত্ত।';
        else {
          contractMatches=contracts.missing.length===0;
          contractsReview='<h2>পুরোনো ঋণের মূল চুক্তি</h2><p>'+number.format(contracts.count)+'টি চুক্তির তথ্য পাওয়া গেছে।</p>'+
            (contractMatches?'<p>বাকি আসল আছে এমন সব সদস্যের চুক্তির তথ্য দেওয়া হয়েছে।</p>':
              '<p role="alert">এই সদস্যদের মূল ঋণচুক্তি দিন · '+contracts.missing.slice(0,20).map(escapeHtml).join(', ')+'</p>');
        }
      }
      if (request.method==='POST' && values.get('action')==='save' && !error) {
        if (revision && !/^[a-f0-9-]{36}$/.test(revision)) return send(response,400,render('<p>খসড়াটি আবার খুলুন।</p>'));
        const payload={day,member_rows:values.get('member_rows')??'',loan_rows:values.get('loan_rows')??'',savings_rows:values.get('savings_rows')??'',contract_rows:values.get('contract_rows')??''};
        accounts.forEach(([key],index)=>{payload[key]=amounts[index]});
        const nextRevision=randomUUID();
        const result=await query(
          'WITH actor AS MATERIALIZED (SELECT society_id,id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
          " AND society_id="+singleSociety+" AND enabled AND NOT password_change_required AND role='admin' FOR SHARE) "+
          'INSERT INTO vidyanidhi.opening_balance_drafts(society_id,saved_by,revision,payload) SELECT society_id,id,'+
          sqlText(nextRevision)+'::uuid,'+sqlText(JSON.stringify(payload))+'::jsonb FROM actor WHERE '+(revision?
            'EXISTS (SELECT 1 FROM vidyanidhi.opening_balance_drafts WHERE society_id=actor.society_id AND revision::text='+sqlText(revision)+')':'true')+
          ' ON CONFLICT (society_id) DO UPDATE SET saved_by=excluded.saved_by,revision=excluded.revision,payload=excluded.payload,saved_at=clock_timestamp() '+
          'WHERE vidyanidhi.opening_balance_drafts.revision::text='+sqlText(revision)+' RETURNING revision::text;'
        );
        if (result) { revision=result; notice='খসড়া সংরক্ষিত হয়েছে।'; }
        else error='খসড়াটি ইতিমধ্যে বদলেছে অথবা অনুমতি বদলেছে। নতুন করে পর্দাটি খুলুন।';
      }
      const consistent=!error && totals.debit>0n && diff===0n && memberMatches && loanScheduleMatches && savingsMatch && contractMatches;
      ready=consistent;
      review='<section class="opening-section"><h2>মিল যাচাই</h2><p><strong>'+(consistent?'দেওয়া অঙ্ক ও সদস্যতালিকা মিলেছে':'যাচাইয়ের কাজ বাকি')+'</strong></p><dl class="ledger-summary"><div><dt>মোট ডেবিট</dt><dd>'+money(totals.debit)+
        '</dd></div><div><dt>মোট ক্রেডিট</dt><dd>'+money(totals.credit)+'</dd></div><div><dt>পার্থক্য</dt><dd>'+money(diff<0n?-diff:diff)+
        '</dd></div></dl><p role="status">'+(!totals.debit&&!totals.credit?'সব অঙ্ক শূন্য। পুরোনো খাতার স্থিতি বসান।':
        diff===0n?'ডেবিট ও ক্রেডিট মিলেছে। ব্যাংকের স্থিতি ব্যাংক বিবরণীর সঙ্গে মিলিয়ে নিন।':
        (diff>0n?'ডেবিট বেশি।':'ক্রেডিট বেশি।')+' মূল খাতা থেকে পার্থক্যটি যাচাই করুন।')+'</p>'+memberReview+scheduleReview+contractsReview+savingsReview+'</section>';
    }
  }
  return send(response,error?400:200,renderWorkspace('প্রারম্ভিক হিসাব','opening',access.role,
    '<div class="opening-layout">'+moduleFocusPanel({eyebrow:'শিকড়',title:ready?'পোস্টের জন্য প্রস্তুত':'ধাপে ধাপে শিকড় মেলান',detail:ready?'সব মিলেছে। সংরক্ষিত খসড়া থেকে একবারই পোস্ট হবে, পোস্টের পর বদলানো যাবে না। ভাউচার মিলিয়ে নিন।':'সুরক্ষা: মোট স্থিতি → সদস্যভিত্তিক মিল → খসড়া সংরক্ষণ → যাচাই → পোস্ট। এক টাকাও না মিললে পোস্ট হবে না; খসড়া সংরক্ষণে মূল খাতা বদলায় না।',href:'#opening-form',action:'ধাপ শুরু করুন',numbers:[['ধাপ ১','মোট স্থিতি','নগদ · ব্যাংক · দায়'],['ধাপ ২','সদস্য মিল','ঋণ · সঞ্চয় · চুক্তি'],['ধাপ ৩','খসড়া ও পোস্ট','যাচাই ছাড়া নয়']]})+(error?'<p role="alert">'+error+'</p>':'')+
    (notice?'<p role="status">'+notice+'</p>':'')+
    '<form id="opening-form" method="post" action="'+path+'"><input type="hidden" name="revision" value="'+escapeHtml(revision)+'">'+
    '<section class="opening-section"><h2>অফিসের মোট স্থিতি</h2><label>স্থিতির তারিখ<input name="day" type="date" required max="'+today+'" value="'+escapeHtml(values.get('day')??'')+'"></label>'+
    '<p>বিদ্যানিধিতে কাজ শুরুর আগের দিনের যাচাই করা স্থিতি দিন।</p>'+
    '<div class="closing-grid">'+['debit','credit'].map(side=>'<fieldset><legend>'+(side==='debit'?'সম্পদ · ডেবিট':'দায় ও মূলধন · ক্রেডিট')+'</legend>'+
      accounts.filter(account=>account[2]===side).map(([key,label])=>'<label>'+label+' (৳)<input name="'+key+'" inputmode="decimal" required value="'+
      escapeHtml(values.get(key)??'0')+'"></label>').join('')+'</fieldset>').join('')+'</div></section>'+
    '<section class="opening-section"><h2>সদস্যভিত্তিক তথ্য</h2><p>পুরোনো ঋণ বা সঞ্চয় থাকলে প্রযোজ্য অংশ খুলে Excel থেকে শিরোনাম ছাড়া সারিগুলো পেস্ট করুন।</p>'+
    openingSheets.map(([key,label,columns])=>'<details'+(values.get(key)?' open':'')+'><summary>'+label+'</summary>'+
      '<p id="opening-'+key+'-help">'+columns+'</p><p><a href="/reports/opening-balances/template?sheet='+key+'">Excel-এ খোলার টেমপ্লেট</a></p><label for="upload-'+key+'">পূরণ করা TSV ফাইল যোগ করুন</label><input type="file" id="upload-'+key+'" accept=".tsv,text/tab-separated-values" data-opening-file="'+key+'" data-opening-header="'+escapeHtml(columns.split(', ').join('\t'))+'"><p id="upload-'+key+'-status" role="status"></p><textarea name="'+key+'" rows="5" aria-label="'+label+'" aria-describedby="opening-'+key+'-help">'+
      escapeHtml(values.get(key)??'')+'</textarea></details>').join('')+
    '<div class="opening-actions"><button name="action" value="review">স্থিতি মিলিয়ে দেখুন</button>'+
    '<button class="opening-secondary" name="action" value="save">খসড়া সংরক্ষণ করুন</button></div></section></form>'+review+
    (request.method==='GET' && revision && ready?
      '<section class="opening-section opening-post"><h2>মূল খাতায় যোগ করুন</h2><p>সংরক্ষিত স্থিতি একবার পোস্ট করা যাবে।</p>'+
      '<form method="post" action="'+path+'"><input type="hidden" name="revision" value="'+escapeHtml(revision)+'">'+
      '<label><input name="reviewed" value="yes" type="checkbox" required> মূল খাতার সঙ্গে স্থিতি মিলিয়েছি</label>'+
      '<button name="action" value="post">প্রারম্ভিক স্থিতি পোস্ট করুন</button></form></section>':'')+
    (request.method==='POST'&&notice?'<p><a href="'+path+'">সংরক্ষিত খসড়া খুলুন</a></p>':'')+'</div><script>'+openingImportScript+'</script>'));
}

const expenseHeads = [
  ['expense_5101_rent','৫১০১ অফিস ভাড়া'],
  ['expense_5102_salary','৫১০২ বেতন ও ভাতা'],
  ['expense_5103_electricity','৫১০৩ বিদ্যুৎ বিল'],
  ['expense_5107_travel_repair','৫১০৭ যাতায়াত/মেরামত'],
  ['expense_other','অন্যান্য খরচ'],
];
const expenseHeadLabel = code => expenseHeads.find(([value]) => value === code)?.[1] || code;
const expenseVoucherNo = id => 'EXP-' + String(id).padStart(6,'0');

function expensePage(data, role, accountId, {error = '', notice = '', today = '', values = {}} = {}) {
  const statusLabel = {pending:'অনুমোদনের অপেক্ষায়',posted:'খাতায় পোস্ট হয়েছে',
    rejected:'নাকচ হয়েছে',reversed:'বাতিল হয়েছে (উল্টো এন্ট্রি)'};
  const rows = (data.rows || []).map(row => {
    const own = String(row.requested_by) === String(accountId);
    const actions = [];
    if (row.status === 'pending' && !own) {
      actions.push('<details class="expense-action expense-approval"><summary>অনুমোদন</summary>'+
        '<form method="post" action="/reports/expenses"><strong>'+expenseVoucherNo(row.id)+' · '+bnTaka(row.amount)+'</strong>'+
        pinField((data.approver?escapeHtml(data.approver)+' · ':'')+'আপনার PIN দিন')+
        '<a href="/office/staff-pins">নিজের PIN সেট করুন</a>' +
        '<input type="hidden" name="action" value="approve"><input type="hidden" name="voucher" value="' + escapeHtml(row.id) + '">' +
        '<label><input type="checkbox" name="confirm" value="yes" required> ভাউচার মিলিয়ে দেখেছি</label>' +
        '<button type="submit">অনুমোদন ও পোস্ট করুন</button></form></details>');
      actions.push('<details class="expense-action"><summary>নাকচ করুন</summary>' +
        '<form method="post" action="/reports/expenses"><input type="hidden" name="action" value="reject">' +
        '<input type="hidden" name="voucher" value="' + escapeHtml(row.id) + '">' +
        '<label>নাকচের কারণ<input name="reason" maxlength="300" required></label>' +
        '<button type="submit">কারণসহ নাকচ করুন</button></form></details>');
    } else if (row.status === 'pending') {
      actions.push('<p class="member-meta">নিজের ভাউচার নিজে অনুমোদন করা যায় না — অন্য অ্যাডমিন/ম্যানেজার সিদ্ধান্ত দেবেন।</p>');
    }
    if (row.status === 'posted' && !row.reverses_id) {
      const target = 'expense-reverse-' + escapeHtml(row.id);
      const debit = row.payment_method === 'bank' ? 'ব্যাংক স্থিতি' : 'হাতে নগদ';
      actions.push('<button type="button" popovertarget="' + target + '">বাতিল (উল্টো এন্ট্রি)</button>' +
        '<section popover id="' + target + '" class="expense-reverse" aria-label="উল্টো এন্ট্রি দিয়ে বাতিল">' +
        '<button type="button" popovertarget="' + target + '" popovertargetaction="hide" aria-label="বন্ধ করুন">×</button>' +
        '<strong>উল্টো এন্ট্রি দিয়ে বাতিল</strong><p>' + escapeHtml(expenseVoucherNo(row.id)) + ' · মূল এন্ট্রি মোছা বা বদলানো যাবে না</p>' +
        '<form method="post" action="/reports/expenses"><input type="hidden" name="action" value="reverse">' +
        '<input type="hidden" name="voucher" value="' + escapeHtml(row.id) + '">' +
        '<input type="hidden" name="request_id" value="' + randomUUID() + '">' +
        '<label>বাতিলের কারণ *<input name="reason" maxlength="300" pattern=".*[^ ]+.*" required autofocus></label>' +
        '<p class="reverse-preview">ডেবিট · ' + debit + ' ' + bnTaka(row.amount) +
        '<br>ক্রেডিট · ' + escapeHtml(expenseHeadLabel(row.account_code)) + ' ' + bnTaka(row.amount) + '</p>' +
        '<label><input type="checkbox" name="confirm" value="yes" required> মূল এন্ট্রি মোছা হবে না, আজকের তারিখে উল্টো এন্ট্রি যাবে — বুঝেছি</label>' +
        '<button type="submit">উল্টো এন্ট্রি পোস্ট করুন</button></form></section>');
    }
    const detail = [
      row.reverses_id ? 'ভাউচার ' + expenseVoucherNo(row.reverses_id) + '-এর উল্টো এন্ট্রি' : '',
      row.reversal_reason ? 'বাতিলের কারণ: ' + row.reversal_reason : '',
      row.status === 'rejected' && row.decision_note ? 'নাকচের কারণ: ' + row.decision_note : '',
      row.journal_id ? 'জার্নাল ' + bnNum(row.journal_id) : '',
    ].filter(Boolean).join(' · ');
    return '<tr><td data-label="ভাউচার"><strong>' + expenseVoucherNo(row.id) + '</strong><small>' +
      bnDay(row.entry_day) + '</small></td>' +
      '<td data-label="খাত">' + escapeHtml(expenseHeadLabel(row.account_code)) +
      '<small>' + escapeHtml(row.note) + '</small>' +
      (row.has_receipt_photo ? '<a class="expense-receipt-thumb" href="/reports/expenses/receipt?id=' + escapeHtml(row.id) +
      '"><img src="/reports/expenses/receipt?id=' + escapeHtml(row.id) + '" alt="রসিদের ছবি" loading="lazy" width="72" height="72"></a>' : '') + '</td>' +
      '<td data-label="মাধ্যম">' + (row.payment_method === 'bank' ? 'ব্যাংক' : 'নগদ') + '</td>' +
      '<td class="amount" data-label="টাকা">' + bnTaka(row.amount) + '</td>' +
      '<td data-label="অবস্থা"><span class="directory-pill">' + (row.reverses_id ? 'উল্টো এন্ট্রি' : statusLabel[row.status]) + '</span>' +
      '<small>এন্ট্রি: ' + escapeHtml(row.requester || '') + (detail ? ' · ' + escapeHtml(detail) : '') + '</small>' +
      (actions.length ? '<div class="expense-actions">' + actions.join('') + '</div>' : '') + '</td></tr>';
  }).join('');
  const form = '<details class="expense-entry" open><summary>নতুন খরচ এন্ট্রি</summary>' +
    '<form method="post" action="/reports/expenses" enctype="multipart/form-data" data-expense-form data-cash="' + escapeHtml(data.cash ?? 0) +
    '" data-bank="' + escapeHtml(data.bank ?? 0) + '">' +
    '<input type="hidden" name="action" value="record">' +
    '<input type="hidden" name="request_id" value="' + randomUUID() + '">' +
    '<div class="expense-draft"><div class="member-fields expense-fields">' +
    '<div><label for="expense-day">তারিখ</label><input id="expense-day" name="day" type="date" required max="' + escapeHtml(today) +
    '" value="' + escapeHtml(values.day || today) + '"></div>' +
    '<div><label for="expense-voucher">ভাউচার নং</label><input id="expense-voucher" value="স্বয়ংক্রিয় (EXP-…)" readonly aria-readonly="true"></div>' +
    '<div><label for="expense-account">খরচের খাত</label><select id="expense-account" name="account" required>' +
    expenseHeads.map(([value,label]) => '<option value="' + value + '"' +
      (values.account === value ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></div>' +
    '<div><label for="expense-amount">টাকা (৳)</label><input id="expense-amount" name="amount" inputmode="decimal" required value="' +
    escapeHtml(values.amount || '') + '" aria-describedby="expense-warning"><small id="expense-warning" data-expense-warning role="alert"></small></div>' +
    '<fieldset class="vn-seg expense-method"><legend>পরিশোধের মাধ্যম</legend>' +
    [['cash','নগদ'],['bank','ব্যাংক']].map(([value,label]) =>
      '<label class="vn-seg-option"><input type="radio" name="method" value="' + value + '"' +
      ((values.method || 'cash') === value ? ' checked' : '') + '><span>' + label + '</span></label>').join('') +
    '</fieldset>' +
    '<div class="member-field-wide"><label for="expense-note">নোট</label><input id="expense-note" name="note" maxlength="300" required value="' +
    escapeHtml(values.note || '') + '"></div>' +
    '<div class="member-field-wide expense-photo-field"><label for="expense-photo">রসিদের ছবি (ঐচ্ছিক)</label>' +
    '<div class="expense-photo-control"><img data-expense-photo-preview alt="রসিদের ছবি" hidden>' +
    '<button type="button" class="expense-photo-qr" data-expense-qr>QR দিয়ে</button><button type="button" data-remove-receipt hidden>ছবি সরান</button><input id="expense-photo" name="photo" type="file" accept="image/jpeg,image/png"></div>' +
    '<div class="expense-qr-panel" data-expense-qr-panel hidden><img data-expense-qr-image alt="রসিদের ছবি পাঠানোর QR" width="200" height="200"><p data-expense-qr-status role="status"></p><button type="button" data-expense-qr-close>বন্ধ করুন</button></div>' +
    '<small>JPG বা PNG · সর্বোচ্চ ২ মেগাবাইট</small></div>' +
    '</div><div class="expense-submit"><label><input type="checkbox" name="confirm" value="yes" required> তারিখ, খাত ও টাকা মিলিয়ে দেখেছি</label>' +
    '<div class="expense-submit-actions"><button type="reset">বাতিল</button><button type="submit">জার্নাল দেখে পোস্ট করুন</button></div></div></div>' +
    '<section class="expense-preview" aria-label="জার্নাল প্রাক্‌হিসাব"><h3>জার্নাল প্রাক্‌হিসাব</h3>' +
    '<table><thead><tr><th scope="col">খাত</th><th scope="col">ডেবিট</th><th scope="col">ক্রেডিট</th></tr></thead><tbody>' +
    '<tr><td data-expense-debit>' + escapeHtml(expenseHeadLabel(values.account || 'expense_5101_rent')) +
    '</td><td class="amount" data-expense-amount>—</td><td class="amount">—</td></tr>' +
    '<tr><td data-expense-credit>' + (values.method === 'bank' ? 'ব্যাংক স্থিতি' : 'হাতে নগদ') +
    '</td><td class="amount">—</td><td class="amount" data-expense-amount>—</td></tr>' +
    '</tbody><tfoot><tr><th scope="row">মোট</th><td class="amount" data-expense-amount>—</td><td class="amount" data-expense-amount>—</td></tr></tfoot></table><p class="member-meta">ডেবিট = ক্রেডিট। নগদ স্থিতি ' + bnTaka(data.cash ?? 0) +
    ' · ব্যাংক স্থিতি ' + bnTaka(data.bank ?? 0) + '।</p>' +
    '<p class="member-meta" data-expense-route>' +
    '৳৫,০০০ বা কম হলে সরাসরি পোস্ট, বেশি হলে অন্য অ্যাডমিন/ম্যানেজারের অনুমোদনের পর পোস্ট।</p></section>' +
    '</form></details>';
  return renderWorkspace('খরচ এন্ট্রি ও অনুমোদন', 'expenses', role,
    '<nav class="expense-workflow" aria-label="খরচ"><a href="#expense-register">খরচ অনুমোদন' +
    (Number(data.pending_count)>0?' · '+bnNum(data.pending_count):'')+'</a></nav>' +
    (error ? '<p role="alert">' + escapeHtml(error) + '</p>' : '') +
    (notice ? '<p role="status">' + escapeHtml(notice) + '</p>' : '') + form +
    '<section id="expense-register"><h2>খরচ অনুমোদন</h2>' +
    (rows ? '<div class="table-scroll"><table><thead><tr><th scope="col">ভাউচার</th><th scope="col">খাত</th>' +
      '<th scope="col">মাধ্যম</th><th scope="col">টাকা</th><th scope="col">অবস্থা</th></tr></thead><tbody>' +
      rows + '</tbody></table></div>'
      : '<p>এখনো কোনো খরচ ভাউচার নেই।</p>') + '</section>');
}

async function approveWithPin(request,session,voucher,pin){
  const me=session.accountId;
  const row=await query(`SELECT requested_by,status FROM vidyanidhi.expense_vouchers
    WHERE society_id=${singleSociety} AND id=${voucher}`);
  const [maker,status]=row.split('|');
  if(maker===me)return 'নিজের ভাউচার নিজে অনুমোদন করা যায় না।';
  if(status!=='pending')return 'অনুমোদনের অপেক্ষায় থাকা ভাউচার বাছুন।';
  if(!pin)return 'অনুমোদনের জন্য নিজের চার অঙ্কের PIN দিন।';
  const scope=approvalScope+' AND id='+me;
  const account=await query('SELECT password_hash,pin_hash,pin_locked_until>now() FROM vidyanidhi.staff_accounts WHERE '+scope);
  const [passwordHash,stored,locked]=account.split('|');
  if(locked==='t')return pinLocked;
  if(!stored?.startsWith('scrypt$'))return 'আগে নিজের স্থায়ী PIN সেট করুন।';
  if(!await acquireCheckSlot())return 'কিছুক্ষণ পরে আবার চেষ্টা করুন।';
  try{
    const checked=await checkStaffPin(request,me,pin,stored,passwordHash,'',approvalScope);
    if(checked.error)return checked.error;
  }finally{releaseCheckSlot();}
  // Recheck the actor, session and credential in the posting statement.
  const posted=await query(`WITH eligible AS MATERIALIZED (
    SELECT id,society_id FROM vidyanidhi.staff_accounts WHERE ${scope}
      AND password_hash=${sqlText(passwordHash)} AND pin_hash=${sqlText(stored)} AND pin_locked_until IS NULL
      AND EXISTS (SELECT 1 FROM vidyanidhi.staff_sessions WHERE staff_id=${me}
        AND token_hash=${sqlText(session.tokenHash)} AND NOT temporary AND expires_at>now())
    FOR SHARE)
    SELECT vidyanidhi.approve_expense(society_id,id,${voucher}) FROM eligible`);
  return posted?'':'সেশন বা PIN বদলেছে। আবার যাচাই করুন।';
}

async function expenseVouchers(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin','manager'].includes(access.role)) {
    return send(response, 403, render('<p>খরচ এন্ট্রি শুধু অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  }
  const today = localReportDate.format(new Date());
  let error = '', notice = '', values = {};
  if (request.method === 'POST') {
    const multipart = sameOrigin(request) &&
      request.headers['content-type']?.split(';')[0] === 'multipart/form-data';
    if (!multipart && !isFormPost(request)) return send(response, 403, render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    let fields, receiptPhoto = null, receiptType = null;
    if (multipart) {
      const read = await readProfilePhoto(request, 2000000, {optional:true, fields:true});
      if (read.status) {
        error = 'রসিদের ছবি ২ মেগাবাইটের মধ্যে JPG বা PNG দিন, অথবা ছবি ছাড়া সংরক্ষণ করুন।';
        fields = new URLSearchParams();
      } else {
        fields = read.fields;
        receiptPhoto = read.photo;
        receiptType = read.type;
      }
    } else {
      fields = await readForm(request);
      if (!fields) return send(response, 413, render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    }
    const action = error ? '' : fields.get('action');
    const validKey = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(fields.get('request_id') ?? '');
    try {
      if (action === 'record') {
        const day = reportDate(fields.get('day'));
        const amount = normalizedAmount(fields.get('amount'));
        const account = fields.get('account');
        const method = fields.get('method');
        const note = (fields.get('note') ?? '').trim().normalize('NFC');
        values = {day: fields.get('day') ?? '', account, method,
          amount: (fields.get('amount') ?? '').slice(0, 15), note: note.slice(0, 300)};
        if (!validKey || !day || day > today || !amount ||
            !expenseHeads.some(([value]) => value === account) ||
            !['cash','bank'].includes(method) || !note || note.length > 300 ||
            fields.get('confirm') !== 'yes') {
          error = 'তারিখ, খাত, টাকা, নোট ও নিশ্চিতকরণ যাচাই করুন। ভবিষ্যতের তারিখ দেওয়া যায় না।';
        } else {
          await query('SELECT vidyanidhi.record_expense(' + singleSociety + ',' + session.accountId +
            ",'" + fields.get('request_id') + "'::uuid," + sqlText(day) + '::date,' +
            sqlText(account) + ',' + sqlText(method) + ',' + amount + ',' + sqlText(note) + ',' +
            (receiptPhoto ? "decode('" + receiptPhoto.toString('base64') + "','base64')," + sqlText(receiptType)
              : 'NULL,NULL') + ');', receiptPhoto ? {timeout:8000, maxBuffer:1024*1024} : undefined);
          return redirect(response, '/reports/expenses?saved=' +
            (Number(amount) > 5000 ? 'pending' : 'posted'));
        }
      } else if (['approve','reject','reverse'].includes(action)) {
        const voucher = fields.get('voucher');
        const reason = (fields.get('reason') ?? '').trim().normalize('NFC');
        if (!validRecordId(voucher)) error = 'সঠিক ভাউচার বেছে নিন।';
        else if (action === 'approve' && fields.get('confirm') !== 'yes') {
          error = 'অনুমোদনের আগে ভাউচার মিলিয়ে নিশ্চিতকরণের ঘরে টিক দিন।';
        } else if (action !== 'approve' && (!reason || reason.length > 300)) {
          error = action === 'reject' ? 'নাকচের কারণ লিখুন।' : 'বাতিলের কারণ লিখুন।';
        } else if (action === 'reverse' && (!validKey || fields.get('confirm') !== 'yes')) {
          error = 'উল্টো এন্ট্রির নিশ্চিতকরণ যাচাই করুন।';
        } else if (action === 'approve') {
          error=await approveWithPin(request,session,voucher,readPin(fields));
          if(!error)return redirect(response, '/reports/expenses?saved=approved');
        } else if (action === 'reject') {
          await query('SELECT vidyanidhi.reject_expense(' + singleSociety + ',' +
            session.accountId + ',' + voucher + ',' + sqlText(reason) + ');');
          return redirect(response, '/reports/expenses?saved=rejected');
        } else {
          await query('SELECT vidyanidhi.reverse_expense(' + singleSociety + ',' +
            session.accountId + ',' + voucher + ",'" + fields.get('request_id') +
            "'::uuid," + sqlText(reason) + ');');
          return redirect(response, '/reports/expenses?saved=reversed');
        }
      } else if (!error) error = 'কাজটি বোঝা যায়নি। পাতা আবার খুলুন।';
    } catch (failure) {
      const messages = {
        '42501':'খরচ এন্ট্রি শুধু অ্যাডমিন ও ম্যানেজারের জন্য।',
        'P0011':'নিজের ভাউচার নিজে অনুমোদন বা নাকচ করা যায় না।',
        'P0001':'নগদ বা ব্যাংক স্থিতি এই খরচের চেয়ে কম — স্থিতি বাড়লে আবার চেষ্টা করুন।',
        '23514':'শুক্রবার বা ঘোষিত ছুটি অথবা ওই তারিখের হিসাব বন্ধ হয়ে গেছে। বন্ধ দিনে খরচ বসানো যায় না; আজকের তারিখে নতুন এন্ট্রি দিন।',
        '23505':'ভাউচারটির সিদ্ধান্ত আগেই হয়েছে, অথবা একই ফরম ভিন্ন অঙ্কে আবার পাঠানো হয়েছে।',
        '22023':'ভাউচারের তথ্য যাচাই করুন।',
      };
      if (!messages[failure.databaseCode]) throw failure;
      error = messages[failure.databaseCode];
    }
  }
  if (url.searchParams.get('saved')) {
    notice = {posted:'খরচ খাতায় পোস্ট হয়েছে।',pending:'খরচ অনুমোদনের অপেক্ষায় আছে — অন্য অ্যাডমিন/ম্যানেজার অনুমোদন করলে পোস্ট হবে।',
      approved:'খরচ অনুমোদিত ও খাতায় পোস্ট হয়েছে।',rejected:'খরচ নাকচ হয়েছে; কোনো জার্নাল পোস্ট হয়নি।',
      reversed:'উল্টো এন্ট্রি পোস্ট হয়েছে; মূল ভাউচার মোছা হয়নি।'}[url.searchParams.get('saved')] || '';
  }
  const data = JSON.parse(await query([
    'WITH actor AS (SELECT society_id,coalesce(nullif(trim(display_name),\'\'),username) AS approver FROM vidyanidhi.staff_accounts WHERE id=' + session.accountId,
    "AND society_id=" + singleSociety + " AND enabled AND NOT password_change_required AND role IN ('admin','manager')),",
    'balances AS (SELECT l.account_code,sum(CASE WHEN l.side=\'debit\' THEN l.amount_bdt ELSE -l.amount_bdt END) AS amount',
    'FROM actor JOIN vidyanidhi.journal_entries j USING(society_id)',
    'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)',
    "WHERE j.posted_at IS NOT NULL AND j.entry_day<='" + today + "'::date",
    "AND l.account_code IN ('cash_on_hand','bank_balance') GROUP BY l.account_code)",
    "SELECT json_build_object('approver',(SELECT approver FROM actor),'cash',coalesce((SELECT amount FROM balances WHERE account_code='cash_on_hand'),0)::text,",
    "'bank',coalesce((SELECT amount FROM balances WHERE account_code='bank_balance'),0)::text,",
    "'pending_count',(SELECT count(*) FROM actor JOIN vidyanidhi.expense_vouchers e USING(society_id) WHERE e.status='pending'),",
    "'pending_total',(SELECT coalesce(sum(e.amount),0)::text FROM actor JOIN vidyanidhi.expense_vouchers e USING(society_id) WHERE e.status='pending'),",
    "'posted_total',(SELECT coalesce(sum(e.amount),0)::text FROM actor JOIN vidyanidhi.expense_vouchers e USING(society_id)",
    "WHERE e.status='posted' AND e.reverses_id IS NULL AND e.entry_day>=date_trunc('month','" + today + "'::date)::date),",
    "'rows',(SELECT coalesce(json_agg(r ORDER BY r.pending_first DESC,r.id DESC),'[]'::json) FROM (",
    'SELECT e.id::text,e.entry_day::text,e.account_code,e.payment_method,e.amount::text,e.note,e.status,',
    'e.requested_by::text,coalesce(nullif(btrim(req.display_name),\'\'),req.username) AS requester,',
    'e.journal_id::text,e.reverses_id::text,e.reversal_reason,e.decision_note,(e.status=\'pending\') AS pending_first,',
    'e.receipt_photo IS NOT NULL AS has_receipt_photo',
    'FROM actor JOIN vidyanidhi.expense_vouchers e USING(society_id)',
    'JOIN vidyanidhi.staff_accounts req ON (req.society_id,req.id)=(e.society_id,e.requested_by)',
    'ORDER BY (e.status=\'pending\') DESC,e.id DESC LIMIT 100) r)) FROM actor;',
  ].join(' '), reportQueryOptions) || 'null');
  if (!data) return send(response, 403, render('<p>খরচ এন্ট্রি শুধু অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  return send(response, error ? 400 : 200,
    expensePage(data, access.role, session.accountId, {error, notice, today, values}));
}

// Beat 54: receipt photo, admin/manager only (same scope as the voucher
// list). Credit officers never receive the bytes.
async function expenseReceiptPhoto(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin','manager'].includes(access.role)) {
    return send(response, 403, render('<p>রসিদের ছবি শুধু অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  }
  const id = url.searchParams.get('id');
  if (!validRecordId(id)) return send(response, 404, '');
  const image = await query(
    'SELECT e.receipt_photo_type,encode(e.receipt_photo,\'base64\') FROM vidyanidhi.expense_vouchers e ' +
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=e.society_id AND actor.id=' + session.accountId +
    " AND actor.enabled AND NOT actor.password_change_required AND actor.role IN ('admin','manager')" +
    ' WHERE e.society_id=' + singleSociety + ' AND e.id=' + id + ' AND e.receipt_photo IS NOT NULL;',
    {maxBuffer: 4*1024*1024, timeout: 8000});
  if (!image) return send(response, 404, '');
  const [type, bytes] = image.split('|');
  return send(response, 200, Buffer.from(bytes, 'base64'), type);
}

async function admissionReceipts(date){
  return JSON.parse(await query([
    "SELECT json_build_object('total',coalesce(sum(l.amount_bdt),0),'rows',coalesce(json_agg(json_build_object('member',m.member_number,'amount',l.amount_bdt) ORDER BY p.journal_id),'[]'))",
    "FROM vidyanidhi.admission_fee_postings p JOIN vidyanidhi.members m ON (m.society_id,m.id)=(p.society_id,p.member_id)",
    "JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(p.society_id,p.journal_id)",
    "JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id) AND l.account_code='admission_fee_income'",
    "WHERE j.society_id="+singleSociety+" AND j.entry_day="+sqlText(date)+"::date AND j.posted_at IS NOT NULL"
  ].join(' ')));
}
function admissionReceiptSummary(report){
  if(!report?.rows.length)return '';
  return '<section class="profile-panel"><h2>ভর্তি ফি · '+'৳'+bnNum(report.total)+'</h2><ul>'+
    report.rows.map(row=>'<li>'+escapeHtml(row.member)+' · '+'৳'+bnNum(row.amount)+'</li>').join('')+'</ul></section>';
}
function admissionFeePanel(member,id,role) {
  if(member.admission_fee_due_bdt==null)return '';
  const paid=Boolean(member.admission_fee_journal_id);
  return '<section class="profile-panel"><strong>ভর্তি ফি '+(paid?'পরিশোধিত':'বাকি')+' · ৳'+bnNum(member.admission_fee_due_bdt)+'</strong>'+
    ((!paid&&permits('collection.entry')||paid&&role==='admin')?
    '<form method="post" action="/members/admission-fee"><input type="hidden" name="member" value="'+id+'"><input type="hidden" name="request_id" value="'+randomUUID()+'">'+
    (paid?'<input type="hidden" name="reverse" value="1">':'')+'<button type="submit">'+(paid?'ভুল এন্ট্রি সংশোধন':'নগদ ভর্তি ফি নিন')+'</button></form>':'')+'</section>';
}
async function admissionFeeAction(request,response,session){
  if(!session||session.temporary||!isFormPost(request))return send(response,403,render('<p>অনুমতি নেই।</p>'));
  const data=await readForm(request);
  const member=data?.get('member'),key=data?.get('request_id');
  if(!validRecordId(member)||!validControlRequest(key))return send(response,400,render('<p>ফর্ম আবার খুলুন।</p>'));
  try{
    await query('SELECT vidyanidhi.post_admission_fee('+[singleSociety,session.accountId,member,sqlText(key)+'::uuid',data.has('reverse')].join(',')+')');
    return redirect(response,'/members/profile?id='+member);
  }catch(error){
    if(error.databaseCode==='42501')return send(response,403,render('<p>ভর্তি ফি পোস্টের অনুমতি নেই।</p>'));
    if(['22023','23505','23514','P0001'].includes(error.databaseCode))return send(response,409,render('<p>ফির অবস্থা, নগদ স্থিতি ও কর্মদিবস যাচাই করুন।</p>'));
    throw error;
  }
}
function validControlRequest(key){
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key??'');
}

async function recurringPayables(request,response,session,access,month,route){
  const org=singleSociety,actor=session.accountId,period=sqlText(month+'-01')+'::date';
  const headLabels={fixed:'নির্দিষ্ট',variable:'পরিবর্তনশীল',dps_manual:'ডিপিএস মুনাফা (ম্যানুয়াল)'};
  if(request.method==='POST'){
    if(!isFormPost(request))return send(response,403,render('<p>অনুমতি নেই।</p>'));
    const fields=await readForm(request),action=fields?.get('recurring');
    try{
      if(['head','disable','enable'].includes(action)){
        if(access.role!=='admin')return send(response,403,render('<p>শুধু অ্যাডমিন খাত বদলাতে পারবেন।</p>'));
        const id=fields.get('head_id');
        if(action==='head'){
          const name=memberContactText(fields.get('label'),80),kind=fields.get('kind'),due=fields.get('due_day'),amount=fields.get('fixed_amount');
          if(!name||!Object.hasOwn(headLabels,kind)||!/^([1-9]|[12][0-9]|3[01])$/.test(due??'')||(kind==='fixed'&&!/^\d{1,10}(\.\d{1,2})?$/.test(amount??'')))throw Error('input');
          const tuple=[sqlText(name),sqlText(kind),kind==='fixed'?amount:'NULL',due];
          if(id&&validRecordId(id)){
            await query('UPDATE vidyanidhi.payable_heads SET (label,kind,amount,due_day)=('+tuple.join(',')+') WHERE society_id='+org+' AND id='+id+' AND kind='+sqlText(kind));
          }else if(!id){
            await query('INSERT INTO vidyanidhi.payable_heads(society_id,created_by,label,kind,amount,due_day,start_month) VALUES('+[org,actor,...tuple,"date_trunc('month',now() AT TIME ZONE 'Asia/Dhaka')::date"].join(',')+')');
          }else throw Error('input');
        }else{
          if(!validRecordId(id))throw Error('input');
          await query('UPDATE vidyanidhi.payable_heads SET active='+(action==='enable')+' WHERE society_id='+org+' AND id='+id);
        }
      }else{
        const id=fields?.get('line'),key=fields?.get('request_id'),amount=fields?.get('amount');
        if(!['post','reverse'].includes(action)||!validRecordId(id)||!validControlRequest(key)||(action==='post'&&!/^\d{1,10}(\.\d{1,2})?$/.test(amount??'')))throw Error('input');
        await query('SELECT vidyanidhi.process_payable('+[org,actor,id,sqlText(key)+'::uuid',action==='reverse'?'NULL':amount,action==='reverse'].join(',')+')');
      }
      return redirect(response,route+'?month='+month+'#monthly-heads');
    }catch(error){
      if(error.message!=='input'&&!['23505','23514','22023','42501','P0001'].includes(error.databaseCode))throw error;
      return send(response,error.databaseCode==='42501'?403:409,render('<p>খাত, অঙ্ক, অনুমতি, নগদ স্থিতি ও দিন বন্ধের অবস্থা যাচাই করুন।</p><a href="'+route+'?month='+month+'">ফিরে যান</a>'));
    }
  }
  const heads=JSON.parse(await query("SELECT coalesce(json_agg(h ORDER BY h.label),'[]') FROM vidyanidhi.payable_heads h WHERE society_id="+org));
  await query('SELECT vidyanidhi.generate_payable_lines('+org+','+period+')');
  const lines=JSON.parse(await query("SELECT coalesce(json_agg(x ORDER BY x.label,x.id),'[]') FROM (SELECT l.*,h.label,h.kind,h.active,h.amount AS fixed_amount,h.due_day FROM vidyanidhi.payable_lines l JOIN vidyanidhi.payable_heads h ON (h.society_id,h.id)=(l.society_id,l.head_id) WHERE l.society_id="+org+" AND l.period="+period+") x"));
  const formUrl=route+'?month='+month+'&amp;recurring=1';
  const config=(h={})=>'<form method="post" action="'+formUrl+'"><input type="hidden" name="recurring" value="head"><input type="hidden" name="head_id" value="'+(h.id||'')+'"><label>খাতের নাম<input name="label" required maxlength="80" value="'+escapeHtml(h.label||'')+'"></label><label>ধরন<select name="kind">'+Object.entries(headLabels).filter(([key])=>!h.id||key===h.kind).map(([key,label])=>'<option value="'+key+'">'+label+'</option>').join('')+'</select></label><label>নির্দিষ্ট টাকা<input name="fixed_amount" type="number" step=".01" min=".01" value="'+(h.amount||'')+'"></label><label>মাসের দিন<input name="due_day" type="number" min="1" max="31" required value="'+(h.due_day||1)+'"></label><button>খাত সংরক্ষণ</button></form>';
  return '<section id="monthly-heads" class="profile-panel"><h2>মাসিক দায়ের খাত</h2>'+
    (access.role==='admin'?'<details><summary>নতুন খাত</summary>'+config()+'</details>'+heads.map(h=>'<details><summary>'+escapeHtml(h.label)+'</summary>'+config(h)+'<form method="post" action="'+formUrl+'"><input type="hidden" name="head_id" value="'+h.id+'"><button name="recurring" value="'+(h.active?'disable':'enable')+'">'+(h.active?'খাত বন্ধ করুন':'চালু করুন')+'</button></form></details>').join(''):'')+
    lines.map(l=>'<article class="profile-panel"><strong>'+escapeHtml(l.label)+'</strong> · '+headLabels[l.kind]+' · '+bnNum(l.due_day)+' তারিখ · '+({pending:'বাকি',posted:'পোস্ট হয়েছে',reversed:'সংশোধিত'}[l.status])+
      (l.status==='pending'&&l.active||l.status==='posted'&&String(l.posted_by)!==String(actor)?
      '<form method="post" action="'+formUrl+'"><input type="hidden" name="line" value="'+l.id+'"><input type="hidden" name="request_id" value="'+randomUUID()+'">'+
      (l.status==='pending'?'<label>টাকা<input name="amount" type="number" min=".01" step=".01" required '+(l.kind==='fixed'?'readonly value="'+l.fixed_amount+'"':'')+'></label><button name="recurring" value="post">পোস্ট করুন</button>':'<button name="recurring" value="reverse">উল্টো এন্ট্রি করুন</button>')+'</form>':'')+'</article>').join('')+'</section>';
}

async function monthlyPayables(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>মাসিক দায় অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const route='/reports/monthly-payables';
  const month=url.searchParams.get('month')??localReportDate.format(new Date()).slice(0,7);
  if (!/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month)) return redirect(response,route);
  const recurring=await recurringPayables(request.method==='POST'&&!url.searchParams.has('recurring')?{method:'GET'}:request,response,session,access,month,route);
  if(response.writableEnded)return;
  let error='';
  if (request.method==='POST') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>কিস্তি যোগ করতে অ্যাডমিনের অনুমতি প্রয়োজন।</p>'));
    const fields=await readForm(request);
    if (!fields) return send(response,413,render('<p>ফরমের তথ্য অনেক বড়।</p>'));
    if (fields.has('payable')) {
      const id=fields.get('payable');
      if (!validRecordId(id)) return send(response,400,render('<p>সঠিক কিস্তি বেছে নিন।</p>'));
      try {
        await query('SELECT vidyanidhi.post_monthly_payable('+[singleSociety,session.accountId,id].join(',')+');');
        return redirect(response,route+'?month='+month+'&paid=1');
      } catch (failure) {
        if (!['23514','22023','42501','P0001'].includes(failure.databaseCode)) throw failure;
        error=failure.databaseCode==='P0001'?'খাতায় পর্যাপ্ত নগদ বা সমিতির ঋণের স্থিতি নেই।':'পরিশোধ যোগ হয়নি। কিস্তি ও দিনের নগদ সমাপনী যাচাই করুন।';
      }
    } else {
      const reference=(fields.get('reference')??'').trim().normalize('NFC');
      const creditor=(fields.get('creditor')??'').trim().normalize('NFC');
      const due=reportDate(fields.get('due'));
      const principal=normalizedAmount(fields.get('principal'),true);
      const expense=normalizedAmount(fields.get('expense'),true);
      if (!reference || reference.length>60 || !creditor || creditor.length>100 || !due || principal===null || expense===null || (Number(principal)===0&&Number(expense)===0)) {
        error='পাওনাদার, কিস্তির নম্বর, তারিখ ও টাকার অঙ্ক যাচাই করুন।';
      } else {
        const saved=await query(
          'WITH actor AS MATERIALIZED (SELECT society_id,id FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+
          " AND society_id="+singleSociety+" AND enabled AND NOT password_change_required AND role='admin' FOR SHARE) "+
          'INSERT INTO vidyanidhi.monthly_payables(society_id,recorded_by,reference,creditor,due_on,principal,expense) '+
          'SELECT society_id,id,'+[sqlText(reference),sqlText(creditor),sqlText(due)+'::date',sqlText(principal)+'::numeric',sqlText(expense)+'::numeric'].join(',')+
          ' FROM actor ON CONFLICT (society_id,reference) DO NOTHING RETURNING id;'
        );
        if (saved) return redirect(response,route+'?month='+due.slice(0,7)+'&saved=1');
        error='কিস্তির নম্বর আগে ব্যবহৃত হয়েছে অথবা অনুমতি বদলেছে।';
      }
  }
  }
  const period=financialPeriod('month',month,month+'-01');
  const report=JSON.parse(await query(
    'WITH due AS (SELECT m.*,p.journal_id FROM vidyanidhi.monthly_payables m LEFT JOIN vidyanidhi.monthly_payable_postings p ON (p.society_id,p.payable_id)=(m.society_id,m.id) WHERE m.society_id='+singleSociety+
    ' AND due_on >= '+sqlText(period.start)+'::date AND due_on < '+sqlText(period.end)+'::date) '+
    "SELECT json_build_object('principal',coalesce(sum(principal),0)::text,'expense',coalesce(sum(expense),0)::text,"+
    "'total',coalesce(sum(principal+expense),0)::text,'paid',coalesce(sum(principal+expense) FILTER (WHERE journal_id IS NOT NULL),0)::text,'pending',coalesce(sum(principal+expense) FILTER (WHERE journal_id IS NULL),0)::text,'rows',(SELECT coalesce(json_agg(r ORDER BY r.due_on,r.id),'[]'::json) "+
    'FROM (SELECT id::text,reference,creditor,due_on,principal::text,expense::text,journal_id::text FROM due ORDER BY due_on,id LIMIT 200) r),'+
    "'count',count(*)) FROM due;"
  ));
  const amount=new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const taka=value=>'৳'+amount.format(value);
  const dates=new Intl.DateTimeFormat('bn-BD',{dateStyle:'medium',timeZone:'Asia/Dhaka'});
  const form=access.role==='admin'?'<details'+(error?' open':'')+'><summary>মাসিক কিস্তি যোগ করুন</summary><form method="post" action="'+route+'?month='+month+'">'+
    '<label>পাওনাদার<input name="creditor" maxlength="100" required></label><label>কিস্তির স্বতন্ত্র নম্বর<input name="reference" maxlength="60" required></label>'+
    '<label>পরিশোধের নির্ধারিত তারিখ<input name="due" type="date" required></label><label>আসল (৳)<input name="principal" inputmode="decimal" value="0" required></label>'+
    '<label>সুদ বা খরচ (৳)<input name="expense" inputmode="decimal" value="0" required></label><button>কিস্তি তালিকায় যোগ করুন</button></form></details>':'';
  return send(response,error?400:200,renderWorkspace('মাসিক খরচ ও দায়','payables',access.role,recurring+
    '<form class="closing-filter" method="get" action="'+route+'"><label for="payable-month">মাস বেছে নিন</label>'+
    '<input id="payable-month" type="month" name="month" value="'+month+'" required><button>দেখুন</button></form>'+
    moduleFocusPanel({eyebrow:'খরচ ও দায়',...expenseModuleFocus({pending:Number(report.pending),total:Number(report.total)}),numbers:[
      ['মোট নির্ধারিত',taka(report.total),amount.format(report.count)+'টি কিস্তি'],
      ['পরিশোধিত',taka(report.paid),'খাতায় পোস্ট হয়েছে'],
      ['পরিশোধ বাকি',taka(report.pending),'আসল '+taka(report.principal)+' · সুদ/খরচ '+taka(report.expense)],
    ]})+'<p class="muted">এখানে বাজেটের আলাদা হিসাব নেই; নির্ধারিত দায়, পরিশোধিত ও বাকি—এই তিনটিই আসল তথ্য।</p><div id="payable-register"></div>'+
    (error?'<p role="alert">'+error+'</p>':url.searchParams.get('saved')==='1'?'<p role="status">কিস্তি তালিকায় যোগ হয়েছে।</p>':url.searchParams.get('paid')==='1'?'<p role="status">নগদ পরিশোধ খাতায় যোগ হয়েছে।</p>':'')+
    (report.rows.length?'<div class="table-scroll"><table><thead><tr><th>পাওনাদার</th><th>কিস্তি নম্বর</th><th>তারিখ</th><th>আসল</th><th>সুদ বা খরচ</th><th>পরিশোধ</th></tr></thead><tbody>'+
      report.rows.map(row=>'<tr><td>'+escapeHtml(row.creditor)+'</td><td>'+escapeHtml(row.reference)+'</td><td>'+dates.format(new Date(row.due_on+'T00:00:00Z'))+
      '</td><td>'+taka(row.principal)+'</td><td>'+taka(row.expense)+'</td><td>'+
        (row.journal_id?'<a href="/print/voucher?id='+escapeHtml(row.journal_id)+'">ভাউচার দেখুন</a>':access.role==='admin'?
          '<form method="post" action="'+route+'?month='+month+'"><button name="payable" value="'+escapeHtml(row.id)+'">নগদ পরিশোধ পোস্ট করুন</button></form>':'পরিশোধ বাকি')+'</td></tr>').join('')+'</tbody></table></div>':'<p>এই মাসের কোনো কিস্তি যোগ হয়নি।</p>')+
    (report.count>200?'<p>প্রথম ২০০টি কিস্তি দেখানো হয়েছে। সারাংশে মাসের সব কিস্তি ধরা আছে।</p>':'')+
    form+(access.role==='admin'?'<p><a href="/reports/opening-balances">পুরোনো ঋণ ও নগদের প্রারম্ভিক স্থিতি যাচাই করুন</a></p>':'')+'<p class="muted">নগদে পরিশোধ হয়ে গেলে পোস্ট করুন। আসল অংশ দায় থেকে কমবে এবং সুদ বা খরচ আলাদা খাতে যাবে।</p>'));
}

function financialPeriod(mode, month, today) {
  if (mode === 'year') {
    const year = Number(today.slice(0,4)) + (Number(today.slice(5,7)) >= 7 ? 1 : 0);
    return {start:(year-1)+'-07-01',end:year+'-07-01',year};
  }
  const [y,m]=month.split('-').map(Number);
  return {start:month+'-01',end:new Date(Date.UTC(y,m,1)).toISOString().slice(0,10)};
}

async function closingOverview(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>হিসাব সমাপনী অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const today=localReportDate.format(new Date());
  const currentMonth=today.slice(0,7);
  const requested=url.searchParams.get('month') ?? currentMonth;
  if (!/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(requested) || requested>currentMonth) return redirect(response,'/reports/closing');
  const month=financialPeriod('month',requested,today),year=financialPeriod('year',requested,month.start);
  const path='/reports/closing?month='+requested;
  let error='';
  if (request.method==='POST') {
    if (access.role!=='admin' || !isFormPost(request)) return send(response,403,render('<p>শুধু অ্যাডমিন মাস বা অর্থবছর বন্ধ করতে পারবেন।</p>'));
    const form=await readForm(request);
    const period=form?.get('period');
    if (!['month','year'].includes(period) || form?.get('reviewed')!=='yes') return send(response,400,render('<p>সমাপনীর হিসাব যাচাই করে নিশ্চিত করুন।</p>'));
    try {
      await query('SELECT vidyanidhi.close_account_period('+[singleSociety,session.accountId,sqlText(period),sqlText((period==='month'?month:year).start)+'::date'].join(',')+');');
      return redirect(response,path+'&closed='+period);
    } catch (failure) {
      if (!['23514','22023','42501'].includes(failure.databaseCode)) throw failure;
      error='সমাপনী হয়নি। সময়কাল শেষ হয়েছে কি না, অপেক্ষমাণ রসিদ ও শেষ নগদ মিল যাচাই করুন। বছর বন্ধের আগে ১২ মাসের সমাপনী লাগবে।';
    }
  }
  const data=JSON.parse(await query(
    "SELECT json_build_object('today',count(*) FILTER (WHERE business_day=" + sqlText(today) + "::date)," +
    "'month',count(*) FILTER (WHERE business_day >= " + sqlText(month.start) + "::date AND business_day < " + sqlText(month.end) + "::date)," +
    "'year',count(*) FILTER (WHERE business_day >= " + sqlText(year.start) + "::date AND business_day < " + sqlText(year.end) + "::date)," +
    "'latest',max(business_day)) FROM vidyanidhi.cash_closings WHERE society_id=" + singleSociety + ';',
    reportQueryOptions));
  const number=new Intl.NumberFormat('bn-BD');
  const date=new Intl.DateTimeFormat('bn-BD',{dateStyle:'long',timeZone:'Asia/Dhaka'});
  const showDay=value=>date.format(new Date(value+'T00:00:00Z'));
  const panel=(title,metric,note,href,action)=>'<section class="closing-step"><h2>'+title+'</h2><strong>'+metric+
    '</strong><p>'+note+'</p><a href="'+href+'">'+action+' <span aria-hidden="true">→</span></a></section>';
  const periods=JSON.parse(await query(
    "SELECT json_build_object('month',EXISTS(SELECT 1 FROM vidyanidhi.account_period_closings WHERE society_id="+singleSociety+
    " AND period_kind='month' AND starts_on="+sqlText(month.start)+"::date),'year',EXISTS(SELECT 1 FROM vidyanidhi.account_period_closings WHERE society_id="+singleSociety+
    " AND period_kind='year' AND starts_on="+sqlText(year.start)+"::date),'closed_months',(SELECT count(*) FROM vidyanidhi.account_period_closings WHERE society_id="+singleSociety+
    " AND period_kind='month' AND starts_on >= "+sqlText(year.start)+"::date AND starts_on < "+sqlText(year.end)+"::date));",
    reportQueryOptions));
  const finalize=(period,label,available)=>available && access.role==='admin' && !periods[period]?
    '<details><summary>'+label+' চূড়ান্ত করুন</summary><form method="post" action="'+path+'"><label><input name="reviewed" value="yes" type="checkbox" required> হিসাব যাচাই করেছি</label>'+
    '<button name="period" value="'+period+'">'+label+' বন্ধ করুন</button></form></details>':'';
  return send(response,error?409:200,renderWorkspace('হিসাব সমাপনী','closing',access.role,
    (error?'<p role="alert">'+error+'</p>':url.searchParams.has('closed')?'<p role="status">সমাপনী সংরক্ষিত হয়েছে।</p>':'')+
    moduleFocusPanel({eyebrow:'শিকড় ও কাণ্ড',...closingModuleFocus({todayClosed:Boolean(data.today),monthClosed:Boolean(periods.month),yearClosed:Boolean(periods.year),closedMonths:Number(periods.closed_months)}),numbers:[['আজকের সমাপনী',data.today?'হয়েছে':'বাকি',data.latest?'সর্বশেষ '+showDay(data.latest):'এখনো সমাপনী নেই'],['মাসের সমাপনী',number.format(data.month)+' দিন',periods.month?'মাস বন্ধ হয়েছে':'মাস খোলা আছে'],['বছরের মাস',number.format(periods.closed_months)+' / ১২',periods.year?'অর্থবছর বন্ধ':'অর্থবছর খোলা আছে']]})+
    '<form class="closing-filter" method="get" action="/reports/closing"><label for="closing-month">পর্যালোচনার মাস</label>'+
    '<input type="month" id="closing-month" name="month" value="'+requested+'" max="'+currentMonth+'" required><button>দেখুন</button></form>'+
    '<div class="closing-grid" id="closing-periods">'+
    panel('দৈনিক',data.today?'আজকের হিসাব বন্ধ':'আজকের হিসাব খোলা',data.latest?'সর্বশেষ সমাপনী '+showDay(data.latest):'হাতে গোনা নগদ ক্যাশবুকের সঙ্গে মেলান।','/reports/cashbook?day='+today,'ক্যাশবুক খুলুন')+
    panel('মাসিক',periods.month?'মাস বন্ধ হয়েছে':number.format(data.month)+' দিন সমাপনী হয়েছে','নির্বাচিত মাসের দৈনিক সমাপনী পর্যালোচনা।','/reports/cashbook?day='+month.start,'মাসের ক্যাশবুক খুলুন')+
    panel('বার্ষিক',periods.year?'অর্থবছর বন্ধ হয়েছে':number.format(periods.closed_months)+' / ১২ মাস বন্ধ','অর্থবছর '+number.format(year.year-1).replace(/,/g,'')+'–'+number.format(year.year).replace(/,/g,''),'/reports/annual?year='+year.year,'বার্ষিক অডিট খুলুন')+
    '</div>'+finalize('month','মাস',month.end<=today)+finalize('year','অর্থবছর',year.end<=today&&periods.closed_months===12)+
    '<p><a href="/reports/monthly-payables?month='+requested+'">নির্বাচিত মাসের সমিতির দায় দেখুন</a></p>'));
}

function cashbookPage(date, report, role, notice = '', countedInput = '') {
  const bnMoney=new Intl.NumberFormat('bn-BD',{minimumFractionDigits:2,maximumFractionDigits:2});
  const money = value => '৳' + bnMoney.format(Number(value)||0);
  const summary = '<dl class="ledger-summary">' +
    [['আগের বইয়ের নগদ', report.opening], ['দিনের প্রাপ্তি', report.received], ['দিনের প্রদান', report.paid], ['দিনশেষের বইয়ের নগদ', report.closing]]
      .map(([label, amount]) => '<div><dt>' + label + '</dt><dd>' + money(amount) + '</dd></div>').join('') + '</dl>';
  const cashEntries = report.recent.flatMap(row => row.insured_disbursement && Number(row.received)>0 && Number(row.paid)>0
    ? [{...row,memo:'ঋণ বিতরণ',received:0}, {...row,memo:'ঝুঁকি/বীমা তহবিলে নগদ গ্রহণ',paid:0}]
    : [row]);
  const recent = cashEntries.map((row,index) => '<tr class="cashbook-row" style="--row-i:'+Math.min(index,9)+'"><td><a href="/print/voucher?id=' + escapeHtml(row.id) + '">' + (row.time ? escapeHtml(row.time).replace(/[0-9]/g,d=>'০১২৩৪৫৬৭৮৯'[d]) : escapeHtml(row.id)) + '</a></td><th scope="row">' +
    escapeHtml(row.memo) + '</th><td class="amount amount-in">' + (Number(row.received)?'+'+money(row.received):'—') +
    '</td><td class="amount amount-out">' + (Number(row.paid)?'−'+money(row.paid):'—') + '</td></tr>').join('');
  return renderWorkspace('ক্যাশবুক', 'cashbook', role,admissionReceiptSummary(report.feeReceipts)+
    (notice ? '<p id="cash-close-error" role="alert">' + escapeHtml(notice) + '</p>' : '') +
    '<form class="cashbook-date-filter" action="/reports/cashbook" method="get"><label for="cashbook-day">হিসাবের তারিখ</label>' +
    '<input id="cashbook-day" name="day" type="date" value="' + escapeHtml(date) + '" required>' +
    '<button type="submit">হিসাব দেখুন</button><a href="/reports/cashbook?day='+escapeHtml(date)+'&amp;view=ledger">খাতার স্থিতি</a></form>' +
    '<div class="cashbook-workspace"><div class="cashbook-day-ledger">' + summary +
    '<h2>দিনের পোস্ট করা নগদ লেনদেন</h2>' +
    (recent ? '<div class="table-scroll"><table><thead><tr><th scope="col">সময়</th><th scope="col">বিবরণ</th>' +
      '<th scope="col">প্রাপ্তি</th><th scope="col">প্রদান</th></tr></thead><tbody>' + recent + '</tbody></table></div>'
      : '<p>এই দিনে পোস্ট করা নগদ লেনদেন নেই।</p>') +
    (report.more ? '<p>সর্বশেষ ৫০টি নগদ জার্নাল দেখানো হচ্ছে। মোট হিসাবে দিনের সব জার্নাল আছে।</p>' : '') +
    renderCashClosing(date, report, role, countedInput) + '</div>' +
     (() => {
       const paisa=value=>Math.round(Number(value||0)*100);
       const paidPaisa=paisa(report.paid);
       const closingPaisa = paisa(report.closing);
       const countedPaisa = report.counted == null ? null : Math.round(Number(report.counted)*100);
       const typed = countedInput !== '' ? normalizedAmount(countedInput, true) : null;
       const shownPaisa = countedPaisa ?? (typed === null ? null : Math.round(Number(typed)*100));
       const diffPaisa = shownPaisa === null ? null : shownPaisa - closingPaisa;
       const tilt = !diffPaisa ? 0 : Math.sign(diffPaisa) *
         Math.min(4, Math.max(.8, Math.abs(diffPaisa)/Math.max(1,Math.abs(closingPaisa))*8));
       const future = date > localReportDate.format(new Date());
       const laterClosed = countedPaisa === null && report.latest_closed && date <= report.latest_closed;
       const diffText = diffPaisa === null ? 'হাতে গোনা নগদ লিখলেই পার্থক্য দেখাবে'
         : diffPaisa === 0 ? 'মিলেছে · পার্থক্য ৳০'
         : 'পার্থক্য ' + bnTaka(Math.abs(diffPaisa)/100) + ' · গোনা নগদ ' + (diffPaisa < 0 ? 'কম' : 'বেশি');
       const stamp = future
         ? '<p class="scale-stamp scale-future">ভবিষ্যতের তারিখ</p><p class="member-meta">এই তারিখ এখনো আসেনি, তাই সমাপনীর সিল নেই।</p>'
         : countedPaisa !== null && diffPaisa === 0
           ? '<p class="scale-stamp">মিলেছে ✓</p><p class="member-meta">বই ' + bnTaka(report.closing) +
             ' · গোনা ' + bnTaka(report.counted) + ' · পার্থক্য ৳০</p>'
           : countedPaisa !== null
             ? '<p class="scale-stamp scale-off">মেলেনি</p><p class="member-meta">বই ' + bnTaka(report.closing) +
               ' · গোনা ' + bnTaka(report.counted) + ' · পার্থক্য ' + bnTaka(Math.abs(diffPaisa)/100) + '</p>'
             : laterClosed
               ? '<p class="scale-stamp scale-later">পরের দিনে বন্ধ</p><p class="member-meta">পরের দিনের সমাপনীতে এই দিনও বন্ধ হয়ে গেছে · সর্বশেষ বন্ধ দিন ' +
                 bnDay(report.latest_closed) + '। এই তারিখে আলাদা করে হাতে গোনা নগদ নথিভুক্ত নেই।</p>'
               : '<p class="scale-stamp scale-off">দিন বন্ধ হয়নি</p><p class="member-meta">হাতে গোনা নগদ বইয়ের নগদের সঙ্গে মিলিয়ে দিন বন্ধ করলেই সিল আসবে।</p>';
       return '<section class="balance-scale" data-paid-paisa="' + paidPaisa + '" data-closing-paisa="' + closingPaisa +
         '" data-balanced="' + (diffPaisa === null ? 'unknown' : diffPaisa === 0 ? '1' : '0') + '" aria-label="হিসাবের দাঁড়িপাল্লা">' +
         '<h2>দাঁড়িপাল্লা · শুধু স্ক্রিনে</h2>' +
         '<p class="scale-formula scale-formula-small">আগের বইয়ের নগদ ' + money(report.opening) +
         ' + প্রাপ্তি ' + money(report.received) + ' − প্রদান ' + money(report.paid) +
         ' = বইয়ের নগদ ' + money(report.closing) + '</p>' +
         '<div class="scale-mechanism"><span class="scale-post" aria-hidden="true"></span>' +
         '<div class="scale-beam" style="--tilt:' + tilt.toFixed(2) + 'deg">' +
         '<span class="scale-pan scale-in">প্রাপ্তি + আগের নগদ<br><strong>' + money((paisa(report.opening)+paisa(report.received))/100) + '</strong></span>' +
         '<span class="scale-pan scale-out"><span data-pan-label>' + (shownPaisa===null?'প্রদান + বইয়ের নগদ':'প্রদান + গোনা নগদ') + '</span><br><strong data-counted-out>' +
         money((paidPaisa+(shownPaisa??closingPaisa))/100) + '</strong></span></div></div>' +
         '<p class="scale-diff" data-scale-diff role="status">' + diffText + '</p>' +
         stamp + '</section>';
     })() + '</div><script>' + cashbookScaleScript + '</script>');
}

function ledgerReportPage(date, report, role) {
  const money = bnTaka;
  const matched=report.debit===report.credit;
  const balance=matched?'<p class="trial-ok" role="status">✓ ডেবিট = ক্রেডিট</p>':
    '<p class="trial-warning" role="alert">ডেবিট ও ক্রেডিট মেলেনি। খাতা যাচাই করুন।</p>';
  const accounts = report.accounts.map(row => '<tr><th scope="row">' + escapeHtml(row.label) + '</th>' +
    '<td class="amount">' + (Number(row.debit_balance)?money(row.debit_balance):'—') + '</td><td class="amount">' + (Number(row.credit_balance)?money(row.credit_balance):'—') + '</td></tr>').join('');
  return renderWorkspace('খাতাভিত্তিক স্থিতি','cashbook',role,reportTabs(role,'ledger',date)+
    '<form class="cashbook-date-filter" action="/reports/cashbook" method="get"><input type="hidden" name="view" value="ledger">'+
    '<label for="ledger-day">হিসাবের তারিখ</label><input id="ledger-day" name="day" type="date" value="'+escapeHtml(date)+'" required>'+
    '<button type="submit">রিপোর্ট দেখুন</button></form>'+
    '<section class="report-sheet"><h2>খাতাভিত্তিক স্থিতি</h2><p>'+bnDay(date)+' পর্যন্ত</p>'+
    (accounts ? balance + '<div class="table-scroll"><table><thead><tr><th scope="col">খাত</th><th scope="col">ডেবিট ব্যালেন্স</th>' +
      '<th scope="col">ক্রেডিট ব্যালেন্স</th></tr></thead><tbody>' + accounts + '</tbody><tfoot><tr><th scope="row">মোট</th>' +
      '<td class="amount">' + money(report.debit) + '</td><td class="amount">' + money(report.credit) +
      '</td></tr></tfoot></table></div>' : '<p>এই তারিখ পর্যন্ত খাতায় পোস্ট করা হিসাব নেই।</p>')+'</section>');
}

async function cashbookReport(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin', 'manager'].includes(access.role)) {
    return send(response, 403, render('<p>ক্যাশবুক ও ট্রায়াল ব্যালেন্স অ্যাডমিন এবং ম্যানেজারের জন্য।</p>'));
  }
  const day = url.searchParams.get('day');
  const date = day === null ? localReportDate.format(new Date()) : reportDate(day);
  if (!date || url.searchParams.getAll('day').length>1 || (request.method==='POST' && !day))
    return send(response,400,renderWorkspace('ক্যাশবুক','cashbook',access.role,
      '<p role="alert">সঠিক তারিখ বেছে নিন।</p><a href="/reports/cashbook">আজকের ক্যাশবুক দেখুন</a>'));
  const dateSql = "'" + date + "'::date";
  let notice = '';
  let status = 200;
  let countedInput = '';
  let countedPaisa = null;
  let mismatch = false;
  if (request.method === 'POST') {
    if (!permits('day.close') || !isFormPost(request)) return send(response, 403, render('<p>দিন বন্ধ করার অনুমতি যাচাই করা যায়নি।</p>'));
    const values = await readForm(request);
    if (!values) return send(response, 413, render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
    countedInput = (values.get('counted') ?? '').slice(0,20);
    const counted = normalizedAmount(values.get('counted'), true);
    countedPaisa = counted === null ? null : Math.round(Number(counted)*100);
    if (counted === null || date > localReportDate.format(new Date())) {
      notice = 'তারিখ ও হাতে গোনা নগদ সঠিকভাবে দিন।';
      status = 400;
    } else {
      try {
        await query('SELECT vidyanidhi.close_cash_day(' + singleSociety + ', ' + session.accountId + ', ' + dateSql + ', ' + counted + ');');
        return redirect(response, '/reports/cashbook?day=' + date);
      } catch (error) {
        if (error.databaseCode === '42501') return send(response, 403, render('<p>সমাপনী করার অনুমতি যাচাই করা যায়নি।</p>'));
        const explanation = {
          '22023': 'তারিখ ও হাতে গোনা নগদ সঠিকভাবে দিন।',
          '23505': 'এই তারিখের হিসাব আগেই বন্ধ হয়েছে।',
          '23514': 'হাতে গোনা নগদ ও বইয়ের নগদ মিলছে না। অঙ্কটি আবার যাচাই করুন।',
          '55000': 'আদায়ের রসিদ খাতায় পোস্ট বাকি আছে।',
        };
        notice = explanation[error.databaseCode];
        if (!notice) throw error;
        mismatch = error.databaseCode === '23514';
        status = error.databaseCode === '22023' ? 400 : 409;
      }
    }
  }
  const result = await query([
    'WITH actor AS (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id = ' + session.accountId,
    "AND enabled AND NOT password_change_required AND role IN ('admin','manager') AND society_id = " + singleSociety + '),',
    'lines AS (SELECT j.id, j.entry_day, j.posted_at, j.memo, l.side, l.amount_bdt, l.account_code, a.label',
    'FROM actor JOIN vidyanidhi.journal_entries j ON j.society_id = actor.society_id',
    'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id) = (j.society_id,j.id)',
    'JOIN vidyanidhi.ledger_accounts a ON (a.society_id,a.code) = (l.society_id,l.account_code)',
    'WHERE j.posted_at IS NOT NULL AND j.entry_day <= ' + dateSql + '),',
    "cash AS (SELECT * FROM lines WHERE account_code = 'cash_on_hand'),",
    'cash_totals AS (SELECT',
    "coalesce(sum(CASE WHEN side = 'debit' THEN amount_bdt ELSE -amount_bdt END) FILTER (WHERE entry_day < " + dateSql + '),0) AS opening,',
    "coalesce(sum(amount_bdt) FILTER (WHERE side = 'debit' AND entry_day = " + dateSql + '),0) AS received,',
    "coalesce(sum(amount_bdt) FILTER (WHERE side = 'credit' AND entry_day = " + dateSql + '),0) AS paid FROM cash),',
    'account_totals AS (SELECT account_code, label,',
    "sum(CASE WHEN side='debit' THEN amount_bdt ELSE -amount_bdt END) AS balance FROM lines GROUP BY account_code,label),",
    'recent AS (SELECT id, memo, posted_at,',
    "coalesce(sum(amount_bdt) FILTER (WHERE side='debit'),0) AS received,",
    "coalesce(sum(amount_bdt) FILTER (WHERE side='credit'),0) AS paid FROM cash WHERE entry_day = " + dateSql,
    'GROUP BY id,memo,posted_at ORDER BY posted_at DESC,id DESC LIMIT 51)',
    "SELECT json_build_object('opening', round(opening,2)::text, 'received', round(received,2)::text,",
    "'paid', round(paid,2)::text, 'closing', round(opening+received-paid,2)::text,",
    "'accounts', (SELECT coalesce(json_agg(json_build_object('label',label,",
    "'debit_balance',round(greatest(balance,0),2)::text,'credit_balance',round(greatest(-balance,0),2)::text)",
    "ORDER BY label, account_code),'[]'::json) FROM account_totals),",
    "'debit', (SELECT round(coalesce(sum(greatest(balance,0)),0),2)::text FROM account_totals),",
    "'credit', (SELECT round(coalesce(sum(greatest(-balance,0)),0),2)::text FROM account_totals),",
    "'recent', (SELECT coalesce(json_agg(json_build_object('id',id::text,'time',to_char(posted_at AT TIME ZONE 'Asia/Dhaka','HH24:MI'),'memo',memo,'received',round(received,2)::text,",
    "'paid',round(paid,2)::text,'insured_disbursement',EXISTS (SELECT 1 FROM vidyanidhi.disbursed_loans d",
    "WHERE d.society_id=actor.society_id AND d.journal_id=r.id AND d.insurance_collected_at IS NOT NULL))",
    "ORDER BY posted_at,id),'[]'::json) FROM (SELECT * FROM recent ORDER BY posted_at DESC,id DESC LIMIT 50) r),",
    "'more', (SELECT count(*)>50 FROM recent),",
    "'pending', (" + cashClosingPendingSql(dateSql) + '),',
    "'counted', (SELECT round(counted_bdt,2)::text FROM vidyanidhi.cash_closings WHERE society_id=actor.society_id AND business_day=" + dateSql + '),',
    "'latest_closed', (SELECT max(business_day)::text FROM vidyanidhi.cash_closings WHERE society_id=actor.society_id))",
    'FROM actor CROSS JOIN cash_totals;',
  ].join('\n'),reportQueryOptions);
  if (!result) return send(response, 403, render('<p>ক্যাশবুকের অনুমতি যাচাই করা যায়নি।</p>'));
  const report = JSON.parse(result);
  if (request.method === 'GET' && url.searchParams.get('view') === 'ledger') {
    return send(response, 200, ledgerReportPage(date, report, access.role));
  }
  if (mismatch && countedPaisa !== null) {
    const diffPaisa = countedPaisa - Math.round((Number(report.closing)||0)*100);
    notice = 'হাতে গোনা নগদ ও বইয়ের নগদ মিলছে না — পার্থক্য ' + bnTaka(Math.abs(diffPaisa)/100) +
      ' (গোনা নগদ ' + (diffPaisa < 0 ? 'কম' : 'বেশি') + ')। বইয়ের নগদ ' + bnTaka(report.closing) +
      ', গোনা নগদ ' + bnTaka(countedPaisa/100) + '। অঙ্কটি আবার যাচাই করুন।';
  }
  report.feeReceipts=await admissionReceipts(date);
  return send(response, status, cashbookPage(date, report, access.role, notice, countedInput));
}


const loanLabels = { approved: 'অনুমোদিত', rejected: 'নাকচ', pending: 'পর্যালোচনার অপেক্ষায়' };

function loanOrdinal(value) {
  return ['', '১ম', '২য়', '৩য়', '৪র্থ'][Number(value)] || new Intl.NumberFormat('bn-BD').format(value)+'তম';
}

function loanWorkflowStatus(loan) {
  if(loan.disbursed_on) return ['approved',loan.legacy_reference?'পুরোনো ঋণ নথিভুক্ত':'ঋণ বিতরণ হয়েছে'];
  if(loan.decision==='rejected') return ['rejected',loanLabels.rejected];
  if(loan.member_status!=='active') return ['pending','সদস্য সক্রিয় নেই'];
  if(!loan.decision) return ['pending','ম্যানেজারের সিদ্ধান্তের অপেক্ষায়'];
  if(loan.needs_second && !loan.second_approved) return ['pending','অ্যাডমিনের দ্বিতীয় অনুমোদন বাকি'];
  if(loan.has_active_loan) return ['pending','আগের ঋণ পরিশোধ বাকি'];
  return ['approved','অনুমোদিত · বিতরণ বাকি'];
}

const loanWorkflowFields = "m.status AS member_status,v.legacy_reference,d.disbursed_on::text,d.journal_id::text,d.cycle_no,d.principal_bdt::text AS disbursed_principal,d.insurance_collected_at::text,d.emergency_fund_bdt::text AS insurance_amount, " +
  "vidyanidhi.requires_second_loan_approval(v.requested_bdt) AS needs_second,(a2.application_id IS NOT NULL) AS second_approved, " +
  "EXISTS(SELECT 1 FROM vidyanidhi.disbursed_loans active WHERE (active.society_id,active.member_id)=(v.society_id,v.member_id) AND active.settled_at IS NULL AND active.application_id<>v.id) AS has_active_loan";
const loanWorkflowJoins = ' LEFT JOIN vidyanidhi.disbursed_loans d ON (d.society_id,d.application_id)=(v.society_id,v.id) ' +
  'LEFT JOIN vidyanidhi.loan_second_approvals a2 ON (a2.society_id,a2.application_id)=(v.society_id,v.id) ';

function loanEntry(row, role, accountId) {
  const bn = new Intl.NumberFormat('bn-BD',{maximumFractionDigits:2});
  const profile = '/members/profile?id='+escapeHtml(row.member_id);
  const details = '/loans/review?id='+escapeHtml(row.id);
  const photo = row.has_photo ? '<img class="directory-photo" loading="lazy" decoding="async" src="/members/photo?id='+escapeHtml(row.member_id)+'" alt="" width="36" height="36">' :
    '<span class="directory-photo" aria-hidden="true">'+escapeHtml(new Intl.Segmenter('bn').segment(row.full_name)[Symbol.iterator]().next().value?.segment ?? '')+'</span>';
  const canDecide = role==='manager' && !row.decision && row.submitter_id!==accountId;
  const [statusClass,status] = loanWorkflowStatus(row);
  const freqLabel = {daily:'দৈনিক',weekly:'সাপ্তাহিক',monthly:'মাসিক'}[row.frequency] || 'দৈনিক';
  const term = freqLabel+' · '+(row.installments ? bn.format(row.installments)+' কিস্তি' : 'নীতিমালা অনুযায়ী ১১২ কিস্তি');
  const previous = Number(row.cycle_no)>1 ? 'আগের ঋণ '+(row.prior_settled?'পরিশোধিত':'চক্র '+loanOrdinal(Number(row.cycle_no)-1)) : 'প্রথম আবেদন';
  const officer = escapeHtml(officeRoles[row.submitter_role] || '')+' '+escapeHtml(row.submitted_by_name);
  return '<tr><td data-label="সদস্যের তথ্য"><div class="directory-person">'+photo+'<div><a href="'+profile+'">'+escapeHtml(row.full_name)+'</a>'+
    '<small>ID: '+escapeHtml(row.member_number)+(row.mobile_prefix?' · '+escapeHtml(row.mobile_prefix)+'-XXXXXX':'')+'</small></div></div></td>'+
    '<td data-label="ঋণ চক্র">'+loanOrdinal(row.cycle_no)+' ঋণ<small>'+previous+'</small></td>'+
    '<td class="amount" data-label="পরিমাণ ও মেয়াদ">৳'+bn.format(Number(row.amount))+'<small>'+term+'</small></td>'+
    '<td data-label="তদন্ত ও সুপারিশ">'+officer+'<small>'+escapeHtml(row.purpose)+'</small></td>'+
    '<td data-label="অবস্থা"><span class="loan-status loan-status-'+statusClass+'">'+status+'</span></td>'+
    '<td data-label="কাজ"><div class="directory-actions">'+
    (canDecide&&row.member_status==='active'?'<a class="directory-primary" href="'+details+'&amp;decision=approved#loan-decision">অনুমোদন করুন</a>':'')+
    '<a href="'+details+'">◎ বিস্তারিত</a>'+
    (canDecide?'<a href="'+details+'&amp;decision=rejected#loan-decision">বাতিল</a>':'')+'</div></td></tr>';
}

function loanDirectory(rows, stats, staff, role, accountId, filters, page) {
  const bn = new Intl.NumberFormat('bn-BD');
  const total = Number(rows[0]?.total_count || 0);
  const last = Math.max(1,Math.ceil(total/directoryPageSize));
  const href = (change = {}) => {
    const params = new URLSearchParams(Object.entries({...filters,...change}).filter(([,value])=>value));
    return '/loans'+(params.size?'?'+escapeHtml(params):'');
  };
  const stat = (icon,style,label,value) => '<div><span class="directory-stat-icon '+style+'" aria-hidden="true">'+icon+'</span><span><small>'+label+'</small><strong>'+value+'</strong></span></div>';
  const loanFocus=loanModuleFocus({pending:stats.pending,approved:stats.approved,role});
  const cards = moduleFocusPanel({eyebrow:'ঋণের ডাল',...loanFocus,href:!['/loans/new','/loans?pending=1'].includes(loanFocus.href) && workspaceLinkAllowed(role,loanFocus.href)?loanFocus.href:'',numbers:[
    ['সিদ্ধান্ত বাকি',bn.format(stats.pending)+'টি','আবেদন → সিদ্ধান্ত'],
    ['চলতি মাসে অনুমোদিত',bn.format(stats.approved)+'টি','অনুমোদন → বিতরণ'],
    ['সর্বোচ্চ ঋণ চক্র',Number(stats.max_cycle)?loanOrdinal(stats.max_cycle)+' ঋণ':bn.format(0),'চক্র ইতিহাস'],
  ]});
  const option = (key,value,label) => '<option value="'+escapeHtml(value)+'"'+
    (String(filters[key]||'')===String(value)?' selected':'')+'>'+escapeHtml(label)+'</option>';
  const officerOptions = role==='credit_officer'?'':'<label>অফিসার<select name="officer">'+
    option('officer','','সব অফিসার')+staff.map(item=>option('officer',item.id,staffLabel(item))).join('')+'</select></label>';
  const cycleOptions = [...new Set([1,2,3,4,...(stats.cycles || []),Number(filters.cycle)])]
    .filter(Boolean).sort((a,b)=>a-b).map(value=>option('cycle',value,loanOrdinal(value)+' ঋণ')).join('');
  const filterForm = '<form method="get" action="/loans" class="loan-list-filters">'+officerOptions+
    '<label>ঋণ চক্র<select name="cycle">'+option('cycle','','সব চক্র')+cycleOptions+'</select></label>'+
    (filters.pending?'<input type="hidden" name="pending" value="1">':'')+'<button type="submit">দেখুন</button></form>';
  const pending = '<a class="loan-pending-filter" href="'+href({pending:filters.pending?'':'1'})+'"'+
    (filters.pending?' aria-current="true"':'')+'>'+(filters.pending?'সব আবেদন দেখুন':'সিদ্ধান্ত বাকি')+'</a>';
  const pages = [...new Set([1,2,3,4,page-1,page,page+1,last])].filter(n=>n>=1&&n<=last).sort((a,b)=>a-b);
  const pageLink = (n,label) => '<a href="'+href({page:n})+'"'+(n===page && label===bn.format(n)?' aria-current="page"':'')+'>'+label+'</a>';
  const pagination = '<div class="directory-pagination"><span>'+(total?bn.format((page-1)*directoryPageSize+1)+' থেকে '+bn.format((page-1)*directoryPageSize+rows.length)+' দেখানো হচ্ছে (মোট '+bn.format(total)+')':'মোট ০টি আবেদন')+
    '</span>'+(total?'<nav aria-label="আবেদনের পৃষ্ঠা">'+(page>1?pageLink(page-1,'‹'):'')+pages.map((n,i)=>(i && n-pages[i-1]>1?'<span>…</span>':'')+
    pageLink(n,bn.format(n))).join('')+(page<last?pageLink(page+1,'›'):'')+'</nav>':'')+'</div>';
  const headers = ['সদস্য','ঋণ চক্র','পরিমাণ ও মেয়াদ','তদন্ত ও সুপারিশ','অবস্থা','কাজ'];
  const operator = '<a class="desk-identity" href="/admin/officer?id='+accountId+'">'+(stats.has_photo?'<img src="/admin/officer/photo?id='+accountId+'" alt="">':'<span class="desk-avatar" aria-hidden="true">●</span>')+
    '<span><strong>'+escapeHtml(stats.display_name || officeRoles[role])+'</strong><small>'+officeRoles[role]+'</small></span></a>';
  const picker = '/loans/new';
  return renderWorkspace('ঋণ আবেদন, অনুমোদন ও চক্র','loans',role,
    cards+
    '<section class="directory-frame"><div class="directory-filters approval-tools">'+filterForm+pending+
    (workspaceLinkAllowed(role,picker)?'<a class="directory-primary" href="'+picker+'">＋ নতুন ঋণ আবেদন</a>':'')+'</div>'+
    '<div class="directory-table-wrap"><table class="directory-table approval-table"><thead><tr>'+
    headers.map(label=>'<th scope="col">'+label+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(row=>loanEntry(row,role,accountId)).join('')+'</tbody></table>'+
    (rows.length?'':'<p class="approval-empty">ঋণের কোনো আবেদন পাওয়া যায়নি।</p>')+'</div>'+pagination+'</section>',
    {navActive:filters.pending?'alert-loans':'loans',directory:{action:''},deskSession:operator+'<form method="post" action="/logout"><button>লগ আউট</button></form>'});
}

function loanNotice(message) {
  return message ? '<p role="alert">' + escapeHtml(message) + '</p>' : '';
}

async function societyCalendar(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response, 403, render('<p>ক্যালেন্ডার দেখার অনুমতি নেই।</p>'));
  if (request.method === 'POST') {
    if (access.role !== 'admin' || !isFormPost(request)) return send(response, 403, render('<p>ক্যালেন্ডার বদলানোর অনুমতি নেই।</p>'));
    const form = await readForm(request);
    const day = reportDate(form?.get('day'));
    const action = form?.get('action');
    if (day && isFriday(day)) return send(response, 400, render('<p role="alert">শুক্রবার সাপ্তাহিক ছুটি — এটি সবসময় বন্ধ থাকে, বদলানো যায় না। অন্য দিন বাছুন।</p><p><a href="/office/calendar">ক্যালেন্ডারে ফিরুন</a></p>'));
    if (!day || !['close','open'].includes(action)) return send(response, 400, render('<p>সঠিক তারিখ ও অবস্থা দিন।</p>'));
    const updated = await query([
      'INSERT INTO vidyanidhi.calendar_days (society_id, day, closed, changed_by)',
      "SELECT society_id, '" + day + "'::date, " + (action === 'close') + ', id FROM vidyanidhi.staff_accounts',
      'WHERE id = ' + session.accountId + ' AND society_id = ' + singleSociety,
      "AND role = 'admin' AND enabled AND NOT password_change_required",
      'ON CONFLICT (society_id, day) DO UPDATE SET closed = excluded.closed, changed_by = excluded.changed_by, changed_at = clock_timestamp()',
      'RETURNING day;',
    ].join(' '));
    if (!updated) return send(response, 403, render('<p>ক্যালেন্ডার বদলানোর অনুমতি নেই।</p>'));
    return redirect(response, '/office/calendar');
  }
  const days = await loanCalendarDays(session);
  const form = access.role === 'admin' ? '<form action="/office/calendar" method="post">' +
    '<label for="calendar-day">তারিখ</label><input type="date" id="calendar-day" name="day" required>' +
    '<label for="calendar-action">অবস্থা</label><select id="calendar-action" name="action"><option value="close">বন্ধ</option>' +
    '<option value="open">খোলা</option></select><button type="submit">সংরক্ষণ করুন</button></form>' : '';
  const upcoming = days.filter(day => day >= localReportDate.format(new Date())).slice(0, 60);
  const todayKey=localReportDate.format(new Date());
  const monthParam=url?.searchParams.get('month')||'';
  const monthMatch=/^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthParam);
  const invalidMonth=Boolean(monthParam&&!monthMatch);
  const [cy,cm]=monthMatch?[Number(monthMatch[1]),Number(monthMatch[2])]:todayKey.split('-').map(Number);
  const prevMonth=new Date(Date.UTC(cy,cm-2,1)).toISOString().slice(0,7);
  const nextMonth=new Date(Date.UTC(cy,cm,1)).toISOString().slice(0,7);
  const monthClosed=days.filter(day=>!isFriday(day)&&day.startsWith(cy+'-'+String(cm).padStart(2,'0')));
  const first=new Date(Date.UTC(cy,cm-1,1)); const daysInMonth=new Date(Date.UTC(cy,cm,0)).getUTCDate();
  const closedSet=new Set(days); const bnDay=new Intl.NumberFormat('bn-BD');
  const monthName=new Intl.DateTimeFormat('bn-BD',{month:'long',year:'numeric',timeZone:'UTC'}).format(first);
  let cells=''; for(let i=0;i<first.getUTCDay();i++)cells+='<span></span>';
  for(let d=1;d<=daysInMonth;d++){const key=cy+'-'+String(cm).padStart(2,'0')+'-'+String(d).padStart(2,'0');
    cells+='<span class="calendar-cell'+((isFriday(key)||closedSet.has(key))?' is-closed':'')+(key===todayKey?' is-today':'')+'">'+bnDay.format(d)+((isFriday(key)||closedSet.has(key))?'<small>বন্ধ</small>':'')+'</span>';}
  const grid=(invalidMonth?'<p role="alert">সঠিক মাস বাছুন (YYYY-MM)। চলতি মাস দেখানো হচ্ছে।</p>':'')+'<section class="calendar-grid-wrap"><div class="calendar-nav"><a href="/office/calendar?month='+prevMonth+'" aria-label="আগের মাস">‹ আগের মাস</a><h2>'+monthName+'</h2><a href="/office/calendar?month='+nextMonth+'" aria-label="পরের মাস">পরের মাস ›</a></div>'+'<p class="calendar-empty">'+(monthClosed.length?'শুক্রবার সাপ্তাহিক ছুটি (বদলানো যায় না)। এ মাসে আরও '+bnDay.format(monthClosed.length)+' দিন অ্যাডমিনের ঠিক করা ছুটি।':'শুক্রবার সাপ্তাহিক ছুটি (বদলানো যায় না)। এ মাসে আর কোনো ছুটি নেই।')+'</p>'+'<div class="calendar-week"><span>রবি</span><span>সোম</span><span>মঙ্গল</span><span>বুধ</span><span><abbr title="বৃহস্পতিবার">বৃহঃ</abbr></span><span>শুক্র</span><span>শনি</span></div><div class="calendar-grid">'+cells+'</div></section>';
  return send(response, 200, renderWorkspace('সমিতির ক্যালেন্ডার', 'calendar', access.role, form + grid +
    '<h2>পরবর্তী বন্ধের দিন</h2>' + (upcoming.length ? '<ul class="items">' + upcoming.map(day => '<li><time datetime="' +
      escapeHtml(day) + '">' + escapeHtml(day) + '</time></li>').join('') + '</ul>' : '<p>সামনে কোনো বন্ধের দিন যোগ করা নেই।</p>')));
}

async function loanCalendarDays(session, after = '1000-01-01') {
  return JSON.parse(await query([
    "SELECT coalesce(json_agg(to_char(c.day, 'YYYY-MM-DD') ORDER BY c.day), '[]'::json)",
    'FROM vidyanidhi.calendar_days c JOIN vidyanidhi.staff_accounts a USING (society_id)',
    'WHERE a.id = ' + session.accountId + ' AND a.society_id = ' + singleSociety,
    'AND a.enabled AND NOT a.password_change_required',
    "AND c.closed AND c.day > '" + after + "'::date;",
  ].join(' ')));
}

// Server-side installment schedule for previews: cumulative paisa rounding
// (same as disbursement), due dates skip the society's closed days.
function isFriday(day){return new Date(day+'T00:00:00Z').getUTCDay()===5;}

function loanScheduleRows(amount, count, profitRate, plannedDay, closedDays = []) {
  const [whole, fraction = ''] = String(amount).split('.');
  const principal = BigInt(whole + fraction.padEnd(2, '0').slice(0, 2));
  const total = principal + BigInt(Math.round(Number(principal) * Number(profitRate)));
  const excluded = new Set(closedDays);
  const calendar = plannedDay ? new Date(plannedDay + 'T00:00:00Z') : null;
  const rows = [];
  let prior = 0n;
  for (let number = 1; number <= count; number++) {
    const cumulative = (total * BigInt(number) + BigInt(count) / 2n) / BigInt(count);
    let day = null;
    if (calendar) {
      do {
        calendar.setUTCDate(calendar.getUTCDate() + 1);
        day = calendar.toISOString().slice(0, 10);
      } while (isFriday(day)||excluded.has(day));
    }
    rows.push({number, day, installment: cumulative - prior, remaining: total - cumulative});
    prior = cumulative;
  }
  return {principal, total, rows};
}

function loanPreview(response, item, id, plannedDay, closedDays) {
  const [whole, fraction = ''] = item.amount.split('.');
  const principal = BigInt(whole + fraction.padEnd(2, '0').slice(0, 2));
  // Terms come from loan_products (via the review query), never constants.
  const count = BigInt(item.product_count || 112);
  const profit = BigInt(Math.round(Number(principal) * Number(item.product_profit_rate ?? 0.12)));
  const total = principal + profit;
  const fund = BigInt(Math.round(Number(principal) * Number(item.product_insurance_rate ?? 0.0175)));
  const calendar = plannedDay ? new Date(plannedDay + 'T00:00:00Z') : null;
  const excluded = new Set(closedDays);
  const nextDue = () => {
    if (!calendar) return '—';
    let day;
    do {
      calendar.setUTCDate(calendar.getUTCDate() + 1);
      day = calendar.toISOString().slice(0, 10);
    } while (isFriday(day)||excluded.has(day));
    return day;
  };
  const bnMoney = new Intl.NumberFormat('bn-BD',{minimumFractionDigits:2,maximumFractionDigits:2});
  const bdt = paisa => '৳' + bnMoney.format(Number(paisa) / 100);
  const rows = [];
  let priorTotal = 0n;
  let priorPrincipal = 0n;
  for (let number = 1n; number <= count; number++) {
    const cumulativeTotal = (total * number + count / 2n) / count;
    const cumulativePrincipal = cumulativeTotal * principal / total;
    const installment = cumulativeTotal - priorTotal;
    const principalPart = cumulativePrincipal - priorPrincipal;
    rows.push('<tr><th scope="row">' + bnNum(number) + '</th><td>' + (plannedDay ? bnDay(nextDue()) : '—') + '</td><td class="amount">' + bdt(principalPart) +
      '</td><td class="amount">' + bdt(installment - principalPart) +
      '</td><td class="amount">' + bdt(installment) + '</td></tr>');
    priorTotal = cumulativeTotal;
    priorPrincipal = cumulativePrincipal;
  }
  const facts = printFacts([
    ['সদস্য', item.full_name], ['সদস্য নম্বর', item.member_number], ['আবেদন', id],
    ['মূলধন', bdt(principal)], ['এককালীন মুনাফা (' + bnNum(Math.round(Number(item.product_profit_rate ?? 0.12) * 100)) + '%)', bdt(profit)],
    ['মোট পরিশোধযোগ্য', bdt(total)], ['কিস্তির সংখ্যা', bnNum(count)],
    ['বীমা ১.৭৫% (বিতরণের সময় নগদে)', bdt(fund)],
    ...(plannedDay ? [['প্রস্তাবিত বিতরণের তারিখ', bnDay(plannedDay)]] : []),
  ]);
  return printPage(response, 'ঋণের কিস্তির প্রাক্‌হিসাব', facts +
    '<p>এটি আবেদনের প্রাক্‌হিসাব। বীমার টাকা বিতরণের সময় নগদে নেওয়া হবে, ফেরত হয় না।</p>' +
    '<div class="print-table"><table><thead><tr><th scope="col">কিস্তি</th><th scope="col">তারিখ</th><th scope="col">মূলধন</th><th scope="col">মুনাফা</th>' +
    '<th scope="col">মোট</th></tr></thead><tbody>' + rows.join('') + '</tbody><tfoot><tr><th scope="row" colspan="2">মোট</th>' +
    '<td class="amount">' + bdt(principal) + '</td><td class="amount">' + bdt(profit) +
    '</td><td class="amount">' + bdt(total) + '</td></tr></tfoot></table></div>', '/loans/review?id=' + id);
}

async function loanPaymentPanel(session, id, today) {
  const data = JSON.parse(await query([
    'WITH scope AS (SELECT d.* FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.staff_accounts a USING (society_id)',
    "WHERE a.enabled AND NOT a.password_change_required AND a.role='manager' AND a.id=" + session.accountId,
    'AND d.society_id=' + singleSociety + ' AND d.application_id=' + id + '),',
    'paid AS (SELECT coalesce(sum(p.amount_bdt) FILTER (WHERE p.purpose=\'repayment\'),0) AS repayment,',
    "coalesce(sum(p.amount_bdt) FILTER (WHERE p.purpose='fund'),0) AS fund FROM scope d",
    'JOIN vidyanidhi.loan_receipt_postings p USING (society_id,application_id)),',
    'schedule AS (SELECT x.installment_no,x.due_on,x.principal_bdt+x.profit_bdt AS amount,',
    'sum(x.principal_bdt+x.profit_bdt) OVER (ORDER BY x.installment_no) AS cumulative',
    'FROM scope d JOIN vidyanidhi.loan_installments x USING (society_id,application_id)),',
    'next_due AS (SELECT due_on,least(cumulative-p.repayment,amount) AS required',
    'FROM schedule CROSS JOIN paid p WHERE cumulative>p.repayment ORDER BY installment_no LIMIT 1),',
    'pending AS (SELECT c.id,c.amount_bdt FROM scope d JOIN vidyanidhi.member_assignments a USING (society_id,member_id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id,c.assignment_id)=(a.society_id,a.id)',
    "WHERE (c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date>=d.disbursed_on",
    'AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(c.society_id,c.id))',
    'ORDER BY c.id LIMIT 20), splits AS (SELECT p.id,p.amount_bdt,CASE WHEN p.amount_bdt>=n.required THEN n.required ELSE 0 END AS loan',
    'FROM pending p CROSS JOIN next_due n)',
    "SELECT json_build_object('paid', p.repayment::text, 'balance', (coalesce(d.legacy_principal_due,d.principal_bdt)+d.profit_bdt-p.repayment)::text,",
    "'fund', (CASE WHEN d.insurance_collected_at IS NOT NULL THEN 0 ELSE d.emergency_fund_bdt-p.fund END)::text,'insurance_collected',d.insurance_collected_at IS NOT NULL,",
    "'next_due', (SELECT json_build_object('day',due_on::text,'required',round(required,2)::text) FROM next_due),",
    "'accounts',(SELECT coalesce(json_agg(json_build_object('id',s.id::text,'label',s.label) ORDER BY s.label,s.id), '[]'::json)",
    "FROM vidyanidhi.savings_accounts s WHERE (s.society_id,s.member_id)=(d.society_id,d.member_id) AND s.closed_at IS NULL),",
    "'pending',(SELECT coalesce(json_agg(json_build_object('id',id::text,'amount',round(amount_bdt,2)::text) ORDER BY id),'[]'::json) FROM pending),",
    "'splits',(SELECT coalesce(json_agg(json_build_object('id',id::text,'amount',round(amount_bdt,2)::text,",
    "'loan',round(loan,2)::text,'savings',round(amount_bdt-loan,2)::text) ORDER BY id),'[]'::json) FROM splits),",
    "'overdue', greatest(coalesce((SELECT sum(x.principal_bdt+x.profit_bdt) FROM vidyanidhi.loan_installments x",
    "WHERE (x.society_id,x.application_id)=(d.society_id,d.application_id) AND x.due_on < '" + today + "'::date),0)-p.repayment,0)::text) FROM scope d CROSS JOIN paid p;",
  ].join(' ')) || 'null');
  if (!data) return '';
  const totals = printFacts([['কিস্তি পরিশোধ',bnTaka(data.paid)],['ঋণের অবশিষ্ট',bnTaka(data.balance)],
    ['আজকের আগের বকেয়া',bnTaka(data.overdue)],['ঝুঁকি/বীমা তহবিল বাকি',bnTaka(data.fund)]]);
  const next = data.next_due ? '<p>পুরোনো বাকি কিস্তি · ' + bnDay(data.next_due.day) + ' · ' +
    bnTaka(data.next_due.required) + '</p>' : '';
  const rows = data.splits.map(row => '<tr><th scope="row">' + bnNum(row.id) + '</th>' +
    [row.amount,row.loan,row.savings].map(amount => '<td class="amount">' + bnTaka(amount) + '</td>').join('') + '</tr>').join('');
  const preview = rows ? '<h3>রসিদের ভাগ যাচাই</h3><p>প্রতিটি রসিদের হিসাব বর্তমান বাকি কিস্তি ধরে দেখানো হয়েছে।' +
    ' একটি রসিদ পোস্ট হলে পরেরটির ভাগ বদলাতে পারে।</p><div class="table-scroll"><table>' +
    '<thead><tr><th scope="col">রসিদ</th><th scope="col">আদায়</th><th scope="col">কিস্তিতে</th><th scope="col">সঞ্চয়ে</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></div>' : '';
  const receipts = data.pending.map(row => '<option value="' + escapeHtml(row.id) + '">রসিদ ' + bnNum(row.id) +
    ' · ' + bnTaka(row.amount) + '</option>').join('');
  const accounts = data.accounts.map(row => '<option value="' + escapeHtml(row.id) + '">' + escapeHtml(row.label) + '</option>').join('');
  const form = receipts ? '<form method="post" action="/loans/review?id=' + id + '">' +
    '<input type="hidden" name="action" value="payment"><label for="loan-receipt">আদায়ের রসিদ</label>' +
    '<select id="loan-receipt" name="receipt" required><option value="">রসিদ বাছুন</option>' + receipts + '</select>' +
    '<label for="loan-purpose-post">জমার ধরন</label><select id="loan-purpose-post" name="purpose">' +
    '<option value="repayment">কিস্তি ও সঞ্চয়</option>' + (data.insurance_collected ? '' : '<option value="fund">ঝুঁকি/বীমা তহবিল</option>') + '</select>' +
    '<label for="loan-savings">সঞ্চয়ে টাকা গেলে যে হিসাব ব্যবহার হবে</label>' +
    '<select id="loan-savings" name="account"><option value="">হিসাব বাছুন</option>' + accounts + '</select>' +
    '<button type="submit">রসিদ খাতায় পোস্ট করুন</button></form>' : '';
  return '<h2>পরিশোধ ও বকেয়া</h2>' + totals + next + preview + form;
}

async function secondLoanApproval(request,response) {
  const session = activeSession(request);
  if (!session) return redirect(response,'/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (access.role !== 'admin') return send(response,403,render('<p>শুধু অ্যাডমিন দ্বিতীয় অনুমোদন দিতে পারবেন।</p>'));
  if (request.method === 'POST') {
    if (!isFormPost(request)) return send(response,403,render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    const fields = await readForm(request);
    const id = fields?.get('id');
    if (!validRecordId(id)) return send(response,400,render('<p>সঠিক ঋণ আবেদন বাছুন।</p>'));
    try {
      await query('SELECT vidyanidhi.approve_loan_second(' + singleSociety + ',' + session.accountId + ',' + id + ');');
      return redirect(response,'/loans/second');
    } catch (error) {
      if (error.databaseCode === '22023') return send(response,409,render('<p>ম্যানেজারের অনুমোদন ও আলাদা অ্যাডমিন প্রয়োজন।</p>'));
      if (error.databaseCode === '55000') return send(response,409,render('<p>সদস্য সক্রিয় থাকতে হবে এবং ঋণ বিতরণের আগে দ্বিতীয় অনুমোদন দিতে হবে।</p><p><a href="/loans/second">অনুমোদনের তালিকায় ফিরুন</a></p>'));
      if (error.databaseCode === '42501') return send(response,403,render('<p>দ্বিতীয় অনুমোদনের অনুমতি নেই।</p>'));
      throw error;
    }
  }
  const rows = JSON.parse(await query([
    "SELECT coalesce(json_agg(r ORDER BY r.sort_id), '[]'::json) FROM (",
    'SELECT l.id AS sort_id,l.id::text,m.full_name,m.member_number,l.requested_bdt::text AS amount,l.purpose,',
    '(l.submitted_by<>actor.id AND l.decided_by<>actor.id) AS independent',
    'FROM vidyanidhi.loan_applications l JOIN vidyanidhi.members m ON (m.society_id,m.id)=(l.society_id,l.member_id)',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=l.society_id AND actor.id=' + session.accountId,
    "WHERE actor.enabled AND NOT actor.password_change_required AND actor.role='admin' AND l.society_id=" + singleSociety,
    'AND ' + needsSecondLoanApprovalSql,
    'ORDER BY l.id LIMIT 50) r;',
  ].join(' ')));
  const list = rows.map(row => '<li><strong>' + escapeHtml(row.full_name) + '</strong> · ' + escapeHtml(row.member_number) +
    ' · ' + bnTaka(row.amount) + '<p>' + escapeHtml(row.purpose) + '</p>' +
    (row.independent ? '<form method="post" action="/loans/second"><input type="hidden" name="id" value="' +
      escapeHtml(row.id) + '"><button type="submit">দ্বিতীয় অনুমোদন দিন</button></form>' :
      '<p>এই আবেদন অন্য একজন অ্যাডমিন অনুমোদন করবেন।</p>') + '</li>').join('');
  return send(response,200,renderWorkspace('বড় ঋণের অ্যাডমিন অনুমোদন','loan-approval','admin',
    '<p>যেকোনো ঋণ চক্রে ৳৬০,০০০ বা তার বেশি আবেদন ম্যানেজারের অনুমোদনের পর এখানে আসে।</p>'+
    (list ? '<ul class="items">' + list + '</ul>' : '<p>অ্যাডমিন অনুমোদনের অপেক্ষায় কোনো আবেদন নেই।</p>')));
}

async function loanRoutes(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');

  if (url.pathname === '/loans') {
    const requestedOfficer = url.searchParams.get('officer');
    const requestedCycle = url.searchParams.get('cycle');
    const cycle = /^[1-9][0-9]{0,5}$/.test(requestedCycle ?? '') ? Number(requestedCycle) : 0;
    const pending = url.searchParams.get('pending')==='1' ? '1' : '';
    const pageKey = url.searchParams.get('page') ?? '';
    const page = /^[1-9][0-9]{0,5}$/.test(pageKey) ? Number(pageKey) : 1;
    const staffScope = access.role==='manager'
      ? "(s.id="+session.accountId+" OR (s.role='credit_officer' AND s.supervising_manager_id="+session.accountId+"))"
      : "s.role IN ('manager','credit_officer')";
    const staff = access.role==='credit_officer' ? [] : JSON.parse(await query(
      "SELECT coalesce(json_agg(o ORDER BY o.display_name NULLS LAST,o.username),'[]'::json) FROM (SELECT s.id::text,s.username,s.display_name,s.role FROM vidyanidhi.staff_accounts s WHERE s.society_id="+singleSociety+" AND s.enabled AND "+staffScope+") o;"
    ));
    const officer = staff.some(item=>item.id===requestedOfficer) ? requestedOfficer : '';
    const filters = {officer,cycle,pending};
    const report = JSON.parse(await query([
      'WITH actor AS (SELECT id,society_id,role,display_name,photo_bytes IS NOT NULL AS has_photo FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+' AND society_id='+singleSociety+' AND enabled AND NOT password_change_required),',
      'visible AS (SELECT l.*,a.officer_id,1+(SELECT count(*) FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(l.society_id,l.member_id) AND d.application_id<l.id) AS cycle_no',
      'FROM actor JOIN vidyanidhi.loan_applications l USING(society_id) LEFT JOIN vidyanidhi.member_assignments a ON (a.society_id,a.member_id)=(l.society_id,l.member_id) AND a.released_at IS NULL',
      "WHERE actor.role IN ('admin','manager') OR a.officer_id=actor.id),",
      'filtered AS (SELECT v.*,count(*) OVER() AS total_count FROM visible v WHERE true',
      officer?'AND v.officer_id='+officer:'',
      cycle?'AND v.cycle_no='+cycle:'',
      pending?'AND v.decision IS NULL':'',
      'ORDER BY v.decision IS NOT NULL,v.id DESC LIMIT '+directoryPageSize+' OFFSET '+((page-1)*directoryPageSize)+'),',
      'details AS (SELECT v.id::text,v.id AS sort_id,v.cycle_no,v.total_count,v.requested_bdt::text AS amount,v.decision,v.purpose,v.frequency,'+loanWorkflowFields+',',
      'm.id::text AS member_id,m.photo_bytes IS NOT NULL AS has_photo,m.full_name,m.member_number,left(m.mobile,5) AS mobile_prefix,',
      's.id::text AS submitter_id,s.role AS submitter_role,coalesce(s.display_name,s.username) AS submitted_by_name,',
      '(SELECT count(*) FROM vidyanidhi.loan_installments i WHERE (i.society_id,i.application_id)=(v.society_id,v.id)) AS installments,',
      'coalesce((SELECT d.settled_at<=v.submitted_at FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(v.society_id,v.member_id) AND d.application_id<v.id ORDER BY d.application_id DESC LIMIT 1),false) AS prior_settled',
      'FROM filtered v JOIN vidyanidhi.members m ON (m.society_id,m.id)=(v.society_id,v.member_id) JOIN vidyanidhi.staff_accounts s ON (s.society_id,s.id)=(v.society_id,v.submitted_by)'+loanWorkflowJoins+')',
      "SELECT json_build_object('pending',count(*) FILTER(WHERE decision IS NULL),",
      "'approved',count(*) FILTER(WHERE decision='approved' AND legacy_reference IS NULL AND date_trunc('month',decided_at AT TIME ZONE 'Asia/Dhaka')=date_trunc('month',current_timestamp AT TIME ZONE 'Asia/Dhaka')),",
      "'max_cycle',coalesce(max(cycle_no),0),'cycles',coalesce(json_agg(DISTINCT cycle_no),'[]'::json),",
      "'display_name',(SELECT display_name FROM actor),'has_photo',(SELECT has_photo FROM actor),",
      "'rows',(SELECT coalesce(json_agg(details ORDER BY decision IS NOT NULL,sort_id DESC),'[]'::json) FROM details)) FROM visible;"
    ].join(' ')));
    if (!report.rows.length && page>1) {
      const params = new URLSearchParams(Object.entries(filters).filter(([,value])=>value));
      return redirect(response,'/loans'+(params.size?'?'+params:''));
    }
    return send(response,200,loanDirectory(report.rows,report,staff,access.role,String(session.accountId),filters,page));
  }

  if (url.pathname==='/loans/new' && !url.searchParams.has('id') && request.method==='GET') {
    const term=(url.searchParams.get('q') ?? '').replace(/\u0000/g,'').trim().normalize('NFC').slice(0,100);
    const members=JSON.parse(await query([
      "SELECT coalesce(json_agg(m ORDER BY full_name,id),'[]'::json) FROM (SELECT m.id::text,m.full_name,m.member_number,m.admission_fee_due_bdt IS NOT NULL AND m.admission_fee_journal_id IS NULL AS fee_pending FROM vidyanidhi.members m",
      'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=m.society_id AND actor.id='+session.accountId,
      "WHERE m.society_id="+singleSociety+" AND actor.enabled AND NOT actor.password_change_required AND m.status='active'",
      "AND (actor.role='admin' OR "+loanAssignmentScope('m','actor')+')',
    'AND (strpos(lower(normalize(m.full_name)),lower('+sqlText(term)+'))>0 OR strpos(lower(m.member_number),lower('+sqlText(term)+'))>0)',
      'ORDER BY m.full_name,m.id LIMIT 30) m;'
    ].join(' ')));
    const list=members.map(member=>'<li><a href="'+(member.fee_pending?'/members/profile?id=':'/loans/new?id=')+escapeHtml(member.id)+'">'+escapeHtml(member.full_name)+' · '+escapeHtml(member.member_number)+'</a>'+(member.fee_pending?' <small>ভর্তি ফি বাকি</small>':'')+'</li>').join('');
    return send(response,200,renderWorkspace('নতুন ঋণ আবেদনের সদস্য বাছুন','loans',access.role,
      '<form method="get" action="/loans/new"><label for="loan-member-q">সদস্যের নাম বা নম্বর</label><input id="loan-member-q" name="q" type="search" maxlength="100" value="'+escapeHtml(term)+'"><button>খুঁজুন</button></form>'+
      '<p class="muted">নাম বা নম্বর লিখে খুঁজুন; একবারে সর্বোচ্চ ৩০ জন দেখানো হয়। বরাদ্দপ্রাপ্ত সক্রিয় সদস্যই আসবেন।</p>'+(list?'<ul class="loan-member-picker">'+list+'</ul>':'<p>আবেদনের জন্য সক্রিয় সদস্য পাওয়া যায়নি। বরাদ্দ আছে কি না যাচাই করুন।</p>')+'<p><a href="/loans">ঋণ তালিকায় ফিরুন</a></p>'));
  }

  const id = url.searchParams.get('id');
  if (!validRecordId(id)) return send(response, 404, render('<p>রেকর্ড পাওয়া যায়নি।</p>'));
  if (url.pathname === '/loans/new') {
    const record = await query(
      'SELECT row_to_json(m) FROM (SELECT m.full_name,m.member_number,m.mobile,m.photo_bytes IS NOT NULL AS has_photo,m.admission_fee_due_bdt IS NOT NULL AND m.admission_fee_journal_id IS NULL AS fee_pending,' +
      '(SELECT count(*) FROM vidyanidhi.disbursed_loans d WHERE (d.society_id,d.member_id)=(m.society_id,m.id)) AS loan_cycles,' +
      memberLoanRemainingSql('m.society_id','m.id')+' AS active_remaining,' +
      memberSavingsBalanceSql('m.society_id','m.id')+' AS savings_balance,' +
      "(SELECT coalesce(json_agg(json_build_object('frequency',lp.frequency,'enabled',lp.enabled,'installment_count',lp.installment_count,'profit_rate',lp.profit_rate::text,'insurance_rate',lp.insurance_rate::text) ORDER BY CASE lp.frequency WHEN 'daily' THEN 1 WHEN 'weekly' THEN 2 ELSE 3 END),'[]'::json) FROM vidyanidhi.loan_products lp WHERE lp.society_id=m.society_id) AS products " +
      'FROM vidyanidhi.members m ' +
      'JOIN vidyanidhi.staff_accounts actor ON actor.id=' + session.accountId + ' AND actor.society_id=m.society_id ' +
      'WHERE m.id=' + id + ' AND m.society_id=' + singleSociety +
      " AND m.status='active' AND actor.enabled AND NOT actor.password_change_required AND (actor.role='admin' OR (actor.role IN ('manager','credit_officer') AND "+loanAssignmentScope('m','actor')+')) ) m;'
    );
    if (!record) return send(response, 404, render('<p>আপনার জন্য এই সদস্য পাওয়া যায়নি।</p>'));
    const member = JSON.parse(record);
    if(member.fee_pending)return send(response,409,render('<p>ঋণ আবেদনের আগে ভর্তি ফি পরিশোধ করুন।</p><p><a href="/members/profile?id='+id+'">সদস্যের প্রোফাইল</a></p>'));
    const products = Array.isArray(member.products) ? member.products : [];
    const dailyProduct = products.find(item => item.frequency === 'daily' && item.enabled);
    const activeLoan = member.active_remaining !== null && member.active_remaining !== undefined;
    const page = (status, message = '', key = randomUUID(), values = {}, errors = {}, schedule = '') => {
      const amountFeedback=fieldError('loan-amount',errors.amount), purposeFeedback=fieldError('loan-purpose',errors.purpose);
      const photo = member.has_photo
        ? '<img class="directory-photo" loading="lazy" decoding="async" src="/members/photo?id=' + escapeHtml(id) + '" alt="" width="48" height="48">'
        : '<span class="directory-photo" aria-hidden="true">' + escapeHtml(new Intl.Segmenter('bn').segment(member.full_name)[Symbol.iterator]().next().value?.segment ?? '') + '</span>';
      const memberCard = '<section class="loan-member-card" aria-label="সদস্য">' + photo +
        '<div><strong>' + escapeHtml(member.full_name) + '</strong><small>সদস্য নম্বর · ' + escapeHtml(member.member_number) +
        (member.mobile ? ' · মোবাইল <bdi>' + escapeHtml(member.mobile) + '</bdi>' : '') +
        ' · সঞ্চয়ের স্থিতি ' + (member.savings_balance == null ? 'তথ্য নেই' : bnTaka(member.savings_balance)) + '</small></div>' +
        '<span class="loan-cycle-badge">' + loanOrdinal(Number(member.loan_cycles || 0) + 1) + ' ঋণ</span></section>';
      const activeCard = activeLoan
        ? '<p class="loan-active-warning" role="alert">আগের ঋণ এখনো শোধ হয়নি · বাকি ' + bnTaka(member.active_remaining) +
          '। চলমান ঋণ শোধ না হলে নতুন আবেদন জমা দেওয়া যাবে না।</p>' : '';
      const freqLabel = {daily:'দৈনিক', weekly:'সাপ্তাহিক', monthly:'মাসিক'};
      const segments = ['daily','weekly','monthly'].map(freq => {
        const product = products.find(item => item.frequency === freq);
        const enabled = Boolean(product?.enabled);
        const selected = (values.frequency || 'daily') === freq;
        return '<label class="vn-seg-option' + (enabled ? '' : ' is-disabled') + '">' +
          '<input type="radio" name="frequency" value="' + freq + '"' + (selected ? ' checked' : '') +
          (enabled ? '' : ' disabled aria-disabled="true"') + '><span>' + freqLabel[freq] +
          (enabled ? '' : '<small>নিয়ম ঠিক হয়নি</small>') + '</span></label>';
      }).join('');
      const preview = dailyProduct
        ? '<section class="loan-preview-card" aria-label="হিসাবের প্রাক্‌হিসাব" data-loan-preview ' +
          'data-count="' + escapeHtml(dailyProduct.installment_count) + '" data-profit-rate="' + escapeHtml(dailyProduct.profit_rate) +
          '" data-insurance-rate="' + escapeHtml(dailyProduct.insurance_rate) + '"' +
          (access.loanLimit ? ' data-limit="' + escapeHtml(access.loanLimit) + '"' : '') + '>' +
          '<h2>হিসাবের প্রাক্‌হিসাব</h2><dl class="vn-stagger">' +
          '<div><dt>মূল টাকা</dt><dd data-preview="principal">—</dd></div>' +
          '<div><dt>মুনাফা ১২%</dt><dd data-preview="profit">—</dd></div>' +
          '<div><dt>মোট পরিশোধ</dt><dd data-preview="total">—</dd></div>' +
          '<div><dt>কিস্তি</dt><dd data-preview="installment">পরিমাণ লিখুন</dd></div>' +
          '<div><dt>প্রথম কিস্তি</dt><dd>বিতরণের পরের খোলা দিন থেকে</dd></div>' +
          '<div class="vn-gold-line"><dt>বীমা ১.৭৫% (বিতরণের সময় নগদে)</dt><dd data-preview="insurance">—</dd></div>' +
          '</dl><p class="member-meta" data-preview="limit" role="alert"></p>' +
          '<p class="member-meta">এটি প্রাক্‌হিসাব মাত্র; আসল হিসাব খাতায় পোস্টের সময় সার্ভার করবে।</p></section>'
        : '<p role="alert">দৈনিক ঋণের নিয়ম চালু নেই। অ্যাডমিনকে জানান।</p>';
      const disabled = activeLoan || !dailyProduct;
      return send(response, status,renderWorkspace('নতুন ঋণ আবেদন', 'loans', access.role,
        memberCard + activeCard +
        loanNotice(message) + (access.loanLimit?'<p>নতুন আবেদনের সর্বোচ্চ সীমা ৳'+profileCurrency.format(Number(access.loanLimit))+'</p>':'')+
        (access.role==='manager'?'<p>এই আবেদন অন্য একজন ম্যানেজার পর্যালোচনা করবেন।</p>':
          access.role==='admin'?'<p>৳৬০,০০০ বা তার বেশি ঋণে আবেদনকারী ছাড়া অন্য একজন অ্যাডমিনের অনুমোদন লাগে। একজনই অ্যাডমিন থাকলে দায়িত্বপ্রাপ্ত অফিসারের মাধ্যমে আবেদন জমা দিন।</p>':'')+
        '<div class="loan-application-layout"><form class="loan-application-form" method="post" action="/loans/new?id=' + id + '">' +
        '<input type="hidden" name="request_id" value="' + escapeHtml(key) + '">' +
        '<fieldset class="vn-seg" data-active="daily"><legend>কিস্তির ধরন</legend>' + segments + '</fieldset>' +
        '<label for="loan-amount">ঋণের পরিমাণ (৳)</label><input id="loan-amount" name="amount" inputmode="decimal" autocomplete="off" maxlength="15" value="' +
        escapeHtml(values.amount ?? '') + '" required' + (disabled ? ' disabled' : '') + amountFeedback.attributes + '>' + amountFeedback.text +
        '<label for="loan-purpose">ঋণের উদ্দেশ্য</label>' +
        '<textarea id="loan-purpose" name="purpose" rows="3" maxlength="300" required' + (disabled ? ' disabled' : '') + purposeFeedback.attributes + '>' + escapeHtml(values.purpose ?? '') +
        '</textarea>' + purposeFeedback.text +
        '<p class="member-meta">কিস্তির চেয়ে কম দিলে পুরো টাকা সঞ্চয়ে যাবে। বেশি দিলে বাড়তি টাকা সঞ্চয়ে যাবে। বীমার টাকা ফেরত হয় না।</p>' +
        (schedule ? '<button type="button" class="loan-schedule-trigger" data-preview-loan-schedule hidden>প্রিভিউ দেখুন</button>' : '') +
        '<button type="submit"' + (disabled ? ' disabled aria-disabled="true"' : '') + '>আবেদন পাঠান</button></form>' +
        '<div class="loan-application-preview">'+preview+
        (schedule ? '<section class="loan-schedule-panel" data-loan-schedule aria-label="কিস্তির তালিকা"><h2>কিস্তির তালিকা · ' +
          escapeHtml(member.full_name) + '</h2><p data-loan-schedule-status role="status"></p>' +
          '<div data-loan-schedule-content>' + schedule + '</div></section>' : '') + '</div></div>' +
        '<script>' + loanApplicationPreviewScript + '</script>'));
    };
    if (request.method === 'GET') {
      // Server-calculated installment list (collapsible). Works without JS:
      // a plain GET with the amount and a planned disbursement date.
      const previewAmount = normalizedAmount(url.searchParams.get('amount'));
      const planned = reportDate(url.searchParams.get('disburse')) || localReportDate.format(new Date());
      let schedule = '';
      if (dailyProduct) {
        const formHtml = '<form method="get" action="/loans/new" class="loan-schedule-form">' +
          '<input type="hidden" name="id" value="' + escapeHtml(id) + '">' +
          '<label for="schedule-amount">কিস্তি তালিকার জন্য পরিমাণ (৳)</label>' +
          '<input id="schedule-amount" name="amount" inputmode="decimal" maxlength="15" value="' +
          escapeHtml(url.searchParams.get('amount') || '') + '" required>' +
          '<label for="schedule-day">সম্ভাব্য বিতরণের তারিখ</label>' +
          '<input id="schedule-day" name="disburse" type="date" value="' + planned + '" required>' +
          '<button type="submit">কিস্তি তালিকা দেখুন</button></form>';
        if (url.searchParams.has('amount') && !previewAmount) {
          schedule = '<p role="alert">কিস্তি তালিকার জন্য সঠিক পরিমাণ লিখুন।</p>' + formHtml;
        } else if (previewAmount) {
          const closed = await loanCalendarDays(session, planned);
          const {total, rows} = loanScheduleRows(previewAmount,
            Number(dailyProduct.installment_count), dailyProduct.profit_rate, planned, closed);
          const paisa = value => bnTaka((Number(value) / 100).toFixed(2));
          schedule = '<div class="loan-schedule loan-schedule-result"><dl class="loan-schedule-facts">' +
            '<div><dt>প্রথম কিস্তি</dt><dd>' + paisa(rows[0].installment) + '</dd></div>' +
            '<div><dt>মোট পরিশোধ</dt><dd>' + paisa(total) + '</dd></div>' +
            '<div><dt>শুরু</dt><dd>' + bnDay(rows[0].day) + '</dd></div></dl>' +
            '<p class="member-meta">সার্ভারের হিসাব; বিতরণ ' + bnDay(planned) +
            ' ধরে, বন্ধের দিন বাদে। আসল তারিখ বিতরণের দিন থেকে ঠিক হবে।</p>' +
            '<div class="table-scroll"><table><thead><tr><th scope="col">কিস্তি</th>' +
            '<th scope="col">তারিখ</th><th scope="col">অঙ্ক</th><th scope="col">বাকি</th></tr></thead><tbody>' +
            rows.map(row => '<tr><th scope="row">' + bnNum(row.number) + '</th><td>' + bnDay(row.day) +
              '</td><td class="amount">' + paisa(row.installment) + '</td><td class="amount">' +
              paisa(row.remaining) + '</td></tr>').join('') +
            '</tbody></table></div></div><details><summary>পরিমাণ বা সম্ভাব্য বিতরণের তারিখ বদলান</summary>' + formHtml + '</details>';
        } else {
          schedule = '<details class="loan-schedule"><summary>কিস্তি তালিকা দেখুন</summary>' +
            '<p class="member-meta">পরিমাণ দিলে সার্ভার তারিখসহ পুরো কিস্তি তালিকা হিসাব করে দেখাবে।</p>' +
            formHtml + '</details>';
        }
      }
      return page(200, '', randomUUID(),
        previewAmount ? {amount: url.searchParams.get('amount')} : {}, {}, schedule);
    }
    if (!isFormPost(request)) return page(403, 'অনুমোদন যাচাই করা যায়নি।');
    const form = await readForm(request);
    if (!form) return page(413, 'ফর্মের তথ্য অনেক বড়।');
    const rawAmount = (form.get('amount') ?? '').slice(0, 15);
    const amount = normalizedAmount(form.get('amount'));
    const key = form.get('request_id');
    const purpose = form.get('purpose')?.trim().normalize('NFC') ?? '';
    const validKey = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key ?? '');
    const frequency = form.get('frequency') ?? 'daily';
    const values = { amount: rawAmount, purpose: purpose.slice(0, 300), frequency };
    if (!amount || !validKey || !purpose || purpose.length > 300 || /\u0000/u.test(purpose) || !['daily','weekly','monthly'].includes(frequency)) {
      return page(400, 'সঠিক পরিমাণ ও ঋণের উদ্দেশ্য লিখুন।', validKey ? key : randomUUID(), values,{amount:!amount?'সঠিক টাকার পরিমাণ লিখুন।':'',purpose:!purpose || purpose.length>300 || /\u0000/u.test(purpose)?'ঋণের উদ্দেশ্য লিখুন।':''});
    }
    try {
      await query('SELECT vidyanidhi.submit_loan_application(' + singleSociety + ', ' + session.accountId +
        ', ' + id + ", '" + key + "'::uuid, " + amount + ', ' + sqlText(purpose) + ', ' + sqlText(frequency) + ');');
      return redirect(response, '/loans');
    } catch (error) {
      if (error.databaseCode === '42501') return page(403, 'এই সদস্যের জন্য আবেদন দেওয়ার অনুমতি নেই।');
      if (error.databaseCode === '23505') return page(409, 'এই ফর্ম থেকে আগে আবেদন জমা হয়েছে। নতুন আবেদন হলে আবার জমা দিন।', randomUUID(), values);
      if (error.databaseCode === '22023') return page(400, frequency === 'daily' ? 'সদস্য ও আবেদনের তথ্য আবার যাচাই করুন।' : 'এই কিস্তির ধরনের নিয়ম ঠিক হয়নি, তাই আবেদন নেওয়া যাচ্ছে না।', key, values);
      if (error.databaseCode === '23514') return page(409, 'আবেদনের অঙ্ক বা বর্তমান ঋণসীমা যাচাই করুন।', key, values);
      throw error;
    }
  }

  if (access.role!=='manager' && request.method!=='GET') return send(response,403,render('<p>শুধু ম্যানেজার আবেদন পর্যালোচনা করবেন।</p>'));
  const result = await query(
    'SELECT row_to_json(r) FROM (SELECT m.full_name,m.member_number,v.requested_bdt::text AS amount,v.purpose,v.frequency,(SELECT lp.installment_count FROM vidyanidhi.loan_products lp WHERE (lp.society_id,lp.frequency)=(v.society_id,v.frequency)) AS product_count,(SELECT lp.profit_rate::text FROM vidyanidhi.loan_products lp WHERE (lp.society_id,lp.frequency)=(v.society_id,v.frequency)) AS product_profit_rate,(SELECT lp.insurance_rate::text FROM vidyanidhi.loan_products lp WHERE (lp.society_id,lp.frequency)=(v.society_id,v.frequency)) AS product_insurance_rate,v.decision,v.decision_note,(v.submitted_by=actor.id) AS own_submission,' +
    loanWorkflowFields+' FROM vidyanidhi.loan_applications v JOIN vidyanidhi.members m ON (m.society_id,m.id)=(v.society_id,v.member_id) ' +
    loanWorkflowJoins+'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=v.society_id AND actor.id=' + session.accountId +
    ' WHERE v.id=' + id + ' AND v.society_id=' + singleSociety +
    " AND actor.enabled AND NOT actor.password_change_required AND (actor.role IN ('admin','manager') OR " +
    "(actor.role='credit_officer' AND EXISTS(SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id,a.officer_id)=(v.society_id,v.member_id,actor.id) AND a.released_at IS NULL)))) r;"
  );
  if (!result) return send(response, 404, render('<p>ঋণের আবেদন পাওয়া যায়নি।</p>'));
  const item = JSON.parse(result);
  const [stage,status] = loanWorkflowStatus(item);
  const summary='<p><strong>'+escapeHtml(item.full_name)+'</strong> · '+escapeHtml(item.member_number)+' · '+bnTaka(item.amount)+'</p>'+
    '<p>উদ্দেশ্য: '+escapeHtml(item.purpose)+'</p><p>'+status+'</p>';
  if (access.role!=='manager') return send(response,200,renderWorkspace('ঋণ আবেদনের বিস্তারিত','loans',access.role,summary+
    (item.decision_note?'<p>মন্তব্য: '+escapeHtml(item.decision_note)+'</p>':'')+'<a href="/loans">আবেদনের তালিকায় ফিরুন</a>'));
  const today = localReportDate.format(new Date());
  const receiptView = url.searchParams.get('view');
  if (request.method === 'GET' && ['disbursement-receipt','insurance-receipt'].includes(receiptView)) {
    const insurance = receiptView === 'insurance-receipt';
    if (!item.journal_id || !item.disbursed_on || (insurance && !item.insurance_collected_at)) {
      return send(response,404,render('<p>এই রসিদ পাওয়া যায়নি।</p>'));
    }
    const receiptDigits = new Intl.NumberFormat('bn-BD',{useGrouping:false});
    const number = (insurance?'বী':'ঋ')+'-'+receiptDigits.format(item.disbursed_on.slice(0,4))+'-'+receiptDigits.format(item.journal_id);
    const title = insurance?'বীমা গ্রহণের রসিদ':'ঋণ বিতরণের রসিদ';
    return printPage(response,title,printFacts([
      ['রসিদ নম্বর',number], ['সদস্য',item.full_name], ['সদস্য নম্বর',item.member_number],
      ['ঋণ চক্র',loanOrdinal(item.cycle_no)+' ঋণ'],
      ['তারিখ',insurance?bnDateTime(item.insurance_collected_at):bnDay(item.disbursed_on)],
      ['জার্নাল নম্বর',bnNum(item.journal_id)],
      [insurance?'নগদ গ্রহণ':'নগদ প্রদান',bnTaka(insurance?item.insurance_amount:item.disbursed_principal)],
    ]),'/loans/review?id='+id,number,false,'ঋণ বিতরণে ফিরুন');
  }
  if (request.method === 'GET' && receiptView === 'schedule' && item.journal_id) {
    const rows = JSON.parse(await query([
      'WITH scope AS (SELECT a.society_id FROM vidyanidhi.staff_accounts a WHERE a.id=' + session.accountId,
      "AND a.enabled AND NOT a.password_change_required AND a.role='manager' AND a.society_id=" + singleSociety + '),',
      'payment AS (SELECT coalesce(sum(p.amount_bdt),0) AS paid FROM scope',
      "JOIN vidyanidhi.loan_receipt_postings p USING (society_id) WHERE p.purpose='repayment' AND p.application_id=" + id + '),',
      'schedule AS (SELECT x.installment_no,x.due_on,x.principal_bdt,x.profit_bdt,x.principal_bdt+x.profit_bdt AS total,',
      'coalesce(sum(x.principal_bdt+x.profit_bdt) OVER(ORDER BY x.installment_no ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior',
      'FROM scope JOIN vidyanidhi.loan_installments x USING (society_id) WHERE x.application_id=' + id + '),',
      'progress AS (SELECT s.*,greatest(least(p.paid-s.prior,s.total),0) AS received FROM schedule s CROSS JOIN payment p)',
      "SELECT coalesce(json_agg(json_build_object('no',installment_no,'day',due_on::text,'principal',round(principal_bdt,2)::text,",
      "'profit',round(profit_bdt,2)::text,'total',round(total,2)::text,'paid',round(received,2)::text,",
      "'remaining',round(total-received,2)::text) ORDER BY installment_no),'[]'::json) FROM progress;",
    ].join(' ')));
    if (!rows.length) return send(response, 404, render('<p>কিস্তির তালিকা পাওয়া যায়নি।</p>'));
    const schedule = rows.map(row => {
      const status = row.remaining === '0.00' ? 'মিটেছে' :
        row.day < today ? 'বকেয়া' : row.day === today ? 'আজ পরিশোধযোগ্য' : 'সামনে';
      return '<tr><th scope="row">' + bnNum(row.no) + '</th><td>' + bnDay(row.day) + '</td>' +
        [row.principal,row.profit,row.total,row.paid,row.remaining].map(amount =>
          '<td class="amount">' + bnTaka(amount) + '</td>').join('') + '<td>' + status + '</td></tr>';
    }).join('');
    return printPage(response, 'বিতরণকৃত ঋণের কিস্তির তালিকা',
      printFacts([['সদস্য',item.full_name],['সদস্য নম্বর',item.member_number],
        ['বিতরণের তারিখ',bnDay(item.disbursed_on)],['হিসাব দেখা হয়েছে',bnDay(today)]]) +
      '<div class="print-table"><table><thead><tr><th scope="col">কিস্তি</th><th scope="col">তারিখ</th>' +
      '<th scope="col">আসল</th><th scope="col">মুনাফা</th><th scope="col">মোট</th>' +
      '<th scope="col">জমা</th><th scope="col">বাকি</th><th scope="col">অবস্থা</th></tr></thead><tbody>' +
      schedule + '</tbody></table></div>', '/loans/review?id=' + id);
  }
  const insuranceAmount = Math.round(Number(item.amount) * 175) / 10000;
  const disbursement = item.disbursed_on ? '<p>বিতরণের তারিখ · ' + bnDay(item.disbursed_on) +
    (item.cycle_no ? ' · ' + loanOrdinal(item.cycle_no) + ' ঋণ' : '') +
    (item.insurance_collected_at ? ' · বীমা ' + bnTaka(item.insurance_amount) + ' নগদে গৃহীত' : '') +
    '</p>'+(item.journal_id?'<nav class="loan-receipt-actions" aria-label="বিতরণের রসিদ"><a href="/loans/review?id='+id+
      '&amp;view=disbursement-receipt">ঋণ বিতরণের রসিদ</a>'+
      (item.insurance_collected_at?'<a href="/loans/review?id='+id+'&amp;view=insurance-receipt">বীমা গ্রহণের রসিদ</a>':'')+
      '<a href="/loans/review?id='+id+'&amp;view=schedule">সংরক্ষিত কিস্তি</a>'+
      '<a href="/print/voucher?id='+escapeHtml(item.journal_id)+'">জার্নাল ভাউচার</a></nav>':'') : stage==='approved' ?
    '<details open><summary>বীমা গ্রহণ ও নগদ বিতরণ</summary><form method="post" action="/loans/review?id=' + id + '" data-insurance-form>' +
    '<input type="hidden" name="action" value="disburse"><input type="hidden" name="day" value="' + today + '">' +
    '<section class="insurance-step"><h3><span>ধাপ ১</span> বীমা নগদ গ্রহণ</h3><div class="insurance-cash-layout">'+
    '<span class="vn-shield" aria-hidden="true">✓</span><div><p>মূল টাকার ১.৭৫%</p><strong class="insurance-amount">'+bnTaka(insuranceAmount)+'</strong>'+
    '<label class="allocation-confirm"><input type="checkbox" name="insurance_cash" value="1" required> সদস্যের কাছ থেকে ' +
    bnTaka(insuranceAmount) + ' নগদ পেয়েছি</label><small>এই টাকা ফেরত হয় না।</small></div></div></section>'+
    '<section class="insurance-step"><h3><span>ধাপ ২</span> ঋণ বিতরণ</h3>'+
    '<button type="submit" data-disburse-button>' + bnTaka(item.amount) + ' সদস্যকে দিন ও বিতরণ পোস্ট করুন</button>'+
    '<p class="member-meta">বীমা নগদ গ্রহণ নিশ্চিত হলে বিতরণ করা যাবে। দুটি লেনদেন আজকের ক্যাশবুকে পোস্ট হবে।</p></section></form></details>' : '';
  const plannedDay = reportDate(url.searchParams.get('disbursement'));
  if (request.method === 'GET' && url.searchParams.get('view') === 'preview') {
    if (url.searchParams.has('disbursement') && (!plannedDay || plannedDay > '9998-12-31')) {
      return send(response, 400, render('<p>বিতরণের সঠিক তারিখ দিন।</p>' +
        '<a href="/loans/review?id=' + id + '">আবেদনে ফিরুন</a>'));
    }
    return loanPreview(response, item, id, plannedDay, plannedDay ? await loanCalendarDays(session, plannedDay) : []);
  }
  const payments = item.journal_id ? await loanPaymentPanel(session,id,today) : '';
  const requestedDecision = url.searchParams.get('decision');
  const page = (status, message = '') => send(response, status, renderWorkspace('ঋণ আবেদন পর্যালোচনা', 'loans', access.role,
    summary + loanNotice(message) +
    (item.decision ? (item.decision_note ? '<p>মন্তব্য: ' + escapeHtml(item.decision_note) + '</p>' : '') : item.own_submission ?
      '<p>এই আবেদন অন্য একজন ম্যানেজার পর্যালোচনা করবেন।</p>' :
      '<form id="loan-decision" method="post" action="/loans/review?id=' + id + '">' +
      '<label for="decision">সিদ্ধান্ত</label><select id="decision" name="decision" required><option value="">বাছুন</option>' +
      (item.member_status==='active'?'<option value="approved"'+(requestedDecision==='approved'?' selected':'')+'>অনুমোদন</option>':'')+
      '<option value="rejected"'+(requestedDecision==='rejected'?' selected':'')+'>নাকচ</option></select>' +
      '<label for="decision-note">মন্তব্য (নাকচ করলে কারণ লিখুন)</label>' +
      '<textarea name="note" id="decision-note" rows="3" maxlength="300"></textarea>' +
      '<button type="submit" class="decision-submit">সিদ্ধান্ত সংরক্ষণ করুন</button></form>') +
    disbursement + payments + '<h2>কিস্তির প্রাক্‌হিসাব</h2><form action="/loans/review" method="get">' +
    '<input type="hidden" name="id" value="' + id + '"><input type="hidden" name="view" value="preview">' +
    '<label for="planned-day">প্রস্তাবিত বিতরণের তারিখ</label><input id="planned-day" name="disbursement" type="date" required max="9998-12-31">' +
    '<p>বন্ধের দিন <a href="/office/calendar">সমিতির ক্যালেন্ডার</a> থেকে বাদ যাবে।</p>' +
    '<button type="submit">তারিখসহ কিস্তি দেখুন</button></form>' +
    '<p><a href="/loans/review?id=' + id + '&amp;view=preview">শুধু অঙ্ক দেখুন</a></p>' +
    '<p><a href="/loans">আবেদনের তালিকায় ফিরুন</a></p>'));
  if (request.method === 'GET') return page(200);
  if (!isFormPost(request)) return page(403, 'অনুমোদন যাচাই করা যায়নি।');
  const form = await readForm(request);
  if (!form) return page(413, 'ফর্মের তথ্য অনেক বড়।');
  const action = form.get('action');
  if(!permits(action==='payment'?'collection.entry':action==='disburse'?'loan.disburse':'loan.approve'))return page(403,'এই কাজের অনুমতি নেই।');
  if (action === 'payment' || action === 'disburse') {
    const receipt = form.get('receipt');
    const purpose = form.get('purpose');
    const account = form.get('account') || null;
    const day = reportDate(form.get('day'));
    if (action === 'payment' && (!validRecordId(receipt) || !['repayment','fund'].includes(purpose) ||
      (account !== null && !validRecordId(account)))) return page(400,'সঠিক রসিদ, খাত ও সঞ্চয় হিসাব দিন।');
    if (action === 'disburse' && !day) return page(400,'বিতরণের সঠিক তারিখ দিন।');
    const insuranceCash = form.get('insurance_cash') === '1';
    if (action === 'disburse' && !insuranceCash) return page(400,'আগে বীমার নগদ টাকা পেয়েছেন বলে টিক দিন, তারপর বিতরণ করুন।');
    const base = singleSociety + ',' + session.accountId + ',' + id;
    try {
      const journal = await query(action === 'payment' ?
        'SELECT vidyanidhi.post_loan_receipt(' + base + ',' + receipt + ',' + sqlText(purpose) + ',' + (account ?? 'NULL') + ');' :
        'SELECT vidyanidhi.disburse_loan(' + base + ", '" + day + "'::date, " + (insuranceCash ? 'true' : 'false') + ');');
      return redirect(response,action === 'payment' ? '/print/voucher?id=' + journal : '/loans/review?id=' + id);
    } catch (error) {
      if (error.databaseCode === 'P0001') return page(409,action === 'payment' ? 'এই খাতে রসিদ পোস্ট করার মতো বকেয়া নেই বা অঙ্ক বেশি।' : 'খাতায় পর্যাপ্ত নগদ নেই।');
      if (error.databaseCode === '23505') return page(409,action === 'payment' ? 'রসিদটি আগেই পোস্ট হয়েছে।' : 'সদস্যের চলমান ঋণ আছে।');
      if (error.databaseCode === '23514') return page(409,'শুক্রবার, ঘোষিত ছুটি অথবা দিনের হিসাব বন্ধ।');
      if (error.databaseCode === '55000') return page(409,'অ্যাডমিনের দ্বিতীয় অনুমোদন প্রয়োজন।');
      if (error.databaseCode === '22023') return page(400,action === 'payment' ? 'সদস্যের সঠিক রসিদ ও প্রয়োজনে চালু সঞ্চয় হিসাব দিন।' : 'অনুমোদন ও আজকের তারিখ যাচাই করুন।');
      if (error.databaseCode === '42501') return page(403,'পোস্ট করার অনুমতি নেই।');
      throw error;
    }
  }
  const decision = form.get('decision');
  const note = form.get('note')?.trim().normalize('NFC') ?? '';
  if (!['approved', 'rejected'].includes(decision) || note.length > 300 || /\u0000/u.test(note) || (decision === 'rejected' && !note)) {
    return page(400, 'সিদ্ধান্ত বাছুন এবং নাকচ করলে কারণ লিখুন।');
  }
  try {
    await query('SELECT vidyanidhi.review_loan_application(' + singleSociety + ', ' + session.accountId +
      ', ' + id + ", '" + decision + "', " + sqlText(note) + ');');
    return redirect(response, '/loans/review?id=' + id);
  } catch (error) {
    if (error.databaseCode === '42501') return page(403, 'এই আবেদন পর্যালোচনার অনুমতি নেই।');
    if (error.databaseCode === '55000') return page(409, 'সদস্য সক্রিয় হলে আবেদন অনুমোদন করা যাবে।');
    if (error.databaseCode === '23505') return page(409, 'এই আবেদনে ইতিমধ্যে সিদ্ধান্ত হয়েছে।');
    if (error.databaseCode === '22023') return page(400, 'আবেদন ও সিদ্ধান্তের তথ্য আবার যাচাই করুন।');
    throw error;
  }
}


const auditLabels = {
  member_status_changed: 'সদস্যের অবস্থা পরিবর্তন', member_deleted:'সদস্য স্থায়ীভাবে মুছা হয়েছে', officer_deleted:'অফিসার স্থায়ীভাবে মুছে ফেলা হয়েছে',
  member_factory_reset:'সদস্যের ব্যক্তিগত তথ্য রিসেট', officer_factory_reset:'অফিসারের প্রোফাইল ও সেটিং রিসেট',
  collection_recorded: 'আদায় নথিভুক্ত', savings_posted: 'সঞ্চয় পোস্ট',
  loan_submitted: 'ঋণ আবেদন জমা', loan_approved: 'ঋণ আবেদন অনুমোদন',
  loan_second_approved: 'ঋণের দ্বিতীয় অনুমোদন', loan_rejected: 'ঋণ আবেদন নাকচ', cash_closed: 'দিনের নগদ সমাপনী',
  staff_signed_in:'লগইন', staff_signed_out:'লগ আউট', pin_set:'PIN সেট',pin_reset:'PIN রিসেট / লক খোলা',pin_login_failed:'ভুল PIN',staff_locked:'নিষ্ক্রিয়তায় লক', officer_switch:'অফিসার বদল', officer_created:'অফিসার অ্যাকাউন্ট তৈরি', permission_changed:'পারমিশন পরিবর্তন', officer_password_reset:'অফিসারের পাসওয়ার্ড রিসেট', officer_disabled:'অফিসার নিষ্ক্রিয়', officer_enabled:'অফিসার সক্রিয়', pin_set:'PIN সেট', pin_reset:'PIN রিসেট', pin_login_failed:'ভুল PIN',
  settlement_proposed:'নিষ্পত্তির প্রস্তাব', settlement_approved:'নিষ্পত্তি অনুমোদন', settlement_rejected:'নিষ্পত্তি নাকচ',
  expense_recorded:'খরচ পোস্ট', expense_requested:'খরচ অনুমোদনের অনুরোধ', expense_approved:'খরচ অনুমোদন',
  expense_rejected:'খরচ নাকচ', expense_reversed:'খরচ বাতিল (উল্টো এন্ট্রি)',
};

function auditEntry(row) {
  const base={label:auditLabels[row.event_type] || row.event_type,actor:row.username,record:row.target,device:'—'};
  const device=key=>key==='desktop'?'অফিস পিসি':key==='mobile'?'মোবাইল':'—';
  if(['staff_signed_in','staff_signed_out'].includes(row.event_type)){
    base.device=device(row.target);
    if(base.device!=='—')base.record='—';
  }
  if(!['pin_reset','pin_set','pin_login_failed'].includes(row.event_type))return base;
  let detail;
  if(row.target.startsWith('{')){
    try { detail=JSON.parse(row.target); } catch { return base; }
  }else{
    const legacy=/^(reset|unlock|set) ([0-9]+)$/.exec(row.target);
    if(!legacy)return base;
    detail={action:legacy[1],id:legacy[2],name:row.legacy_name};
  }
  const labels={reset:'PIN রিসেট',unlock:'PIN লক খোলা',set:'PIN সেট',lock:'PIN লক (৫ বার ভুল)',failed:'ভুল PIN'};
  if(!Object.hasOwn(labels,detail.action))return base;
  const name=detail.name||('ID '+detail.id);
  const role=officeRoles[detail.role||row.actor_role];
  return {label:labels[detail.action]+' · '+name,device:device(detail.device),
    actor:row.event_type==='pin_login_failed'?'সিস্টেম':(detail.actor||row.actor_name||row.username)+(role?' ('+role+')':''),
    record:detail.id?'ID '+detail.id:'—',reset:detail.action==='reset'};
}

async function auditLog(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin', 'manager'].includes(access.role)) {
    return send(response, 403, render('<p>অডিট লগ দেখার অনুমতি নেই।</p>'));
  }

  const download=url.searchParams.get('download')==='csv';
  if (download && access.role!=='admin') return send(response,403,render('<p>অডিট ডাউনলোড শুধু অ্যাডমিনের জন্য।</p>'));
  const memberOnly=url.searchParams.get('kind')==='member';
  const dayFilter=memberOnly?url.searchParams.get('day'):null;
  const auditDay=dayFilter===null?null:reportDate(dayFilter);
  if(dayFilter!==null && !auditDay) return send(response,400,render('<p>সদস্য অডিটের সঠিক তারিখ বেছে নিন।</p>'));
  const auditDaySql=auditDay?sqlText(auditDay)+'::date':'';
  const actorFilter=url.searchParams.get('actor')||'';
  const eventFilter=url.searchParams.get('event')||'';
  const fromFilter=url.searchParams.get('from')||'';
  const toFilter=url.searchParams.get('to')||'';
  const fromDay=fromFilter?reportDate(fromFilter):null;
  const toDay=toFilter?reportDate(toFilter):null;
  if ((actorFilter && !validRecordId(actorFilter)) ||
      (eventFilter && !Object.hasOwn(auditLabels,eventFilter)) ||
      (fromFilter && !fromDay) || (toFilter && !toDay) ||
      (fromDay && toDay && fromDay>toDay)) {
    return send(response,400,renderWorkspace('অডিট লগ','audit',access.role,
      '<p role="alert">ফিল্টার যাচাই করুন: কর্মকর্তা, কার্যক্রম ও তারিখের পরিসর (শুরু শেষের আগে) ঠিক দিন।</p>' +
      '<p><a href="/reports/audit">সকল সাম্প্রতিক কার্যক্রম</a></p>'));
  }
  const filterParams=new URLSearchParams(Object.entries({
    ...(memberOnly?{kind:'member'}:{}),...(auditDay?{day:auditDay}:{}),
    ...(actorFilter?{actor:actorFilter}:{}),...(eventFilter?{event:eventFilter}:{}),
    ...(fromDay?{from:fromDay}:{}),...(toDay?{to:toDay}:{}),
  }));
  const memberFilter=filterParams.size?'&amp;'+escapeHtml(filterParams):'';
  const filtered=Boolean(actorFilter||eventFilter||fromDay||toDay);
  const before = download?null:url.searchParams.get('before');
  if (before !== null && !validRecordId(before)) {
    return send(response, 400, renderWorkspace('অডিট লগ', 'audit', access.role, '<p role="alert">অডিট লগের পৃষ্ঠা পাওয়া যায়নি।</p><p><a href="/reports/audit">সাম্প্রতিক কার্যক্রম দেখুন</a></p>'));
  }
  const rows = JSON.parse(await query([
    "SELECT coalesce(json_agg(r ORDER BY r.sort_id DESC),'[]'::json) FROM (",
    "SELECT e.id::text,e.id AS sort_id,e.event_type,e.target,o.username,o.role AS actor_role,o.display_name AS actor_name,"+
    "CASE WHEN e.event_type IN ('pin_reset','pin_set') AND e.target ~ '^(reset|unlock|set) [0-9]+$' THEN "+
    "(SELECT coalesce(nullif(trim(t.display_name),''),t.username) FROM vidyanidhi.staff_accounts t WHERE t.society_id=e.society_id AND t.id::text=split_part(e.target,' ',2)) END AS legacy_name,",
    "to_char(e.event_at AT TIME ZONE 'Asia/Dhaka','YYYY-MM-DD HH24:MI') AS event_time",
    'FROM vidyanidhi.audit_events e JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(e.society_id,e.actor_id)',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=e.society_id AND actor.id=' + session.accountId,
    "WHERE actor.enabled AND NOT actor.password_change_required AND actor.role IN ('admin','manager') AND actor.society_id=" + singleSociety,
    memberOnly?"AND e.event_type IN ('member_status_changed','member_deleted','member_factory_reset')":'',
    actorFilter?'AND e.actor_id='+actorFilter:'',
    eventFilter?'AND e.event_type='+sqlText(eventFilter):'',
    auditDay?"AND e.event_at>=("+auditDaySql+"::timestamp AT TIME ZONE 'Asia/Dhaka') AND e.event_at<(("+auditDaySql+"+1)::timestamp AT TIME ZONE 'Asia/Dhaka')":'',
    fromDay?"AND e.event_at>=('"+fromDay+"'::timestamp AT TIME ZONE 'Asia/Dhaka')":'',
    toDay?"AND e.event_at<(('"+toDay+"'::date+1)::timestamp AT TIME ZONE 'Asia/Dhaka')":'',
    download&&!auditDay&&!fromDay&&!toDay?"AND e.event_at>=(date_trunc('month',current_timestamp AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka')":'',
    download&&!auditDay&&!fromDay&&!toDay?"AND e.event_at<((date_trunc('month',current_timestamp AT TIME ZONE 'Asia/Dhaka')+interval '1 month') AT TIME ZONE 'Asia/Dhaka')":'',
    before === null ? '' : 'AND e.id < ' + before,
    'ORDER BY e.id DESC'+(download?'':' LIMIT 51')+') r;',
  ].join('\n'),reportQueryOptions));
  if (download) {
    const quote=value=>{
      const raw=String(value ?? '');
      const safe=/^\s*[=+\-@]|^[\t\r\n]/.test(raw)?"'"+raw:raw;
      return '"'+safe.replaceAll('"','""')+'"';
    };
    const records=[['ঢাকা সময়','কার্যক্রম','কর্মকর্তা','ডিভাইস','রেকর্ড'],...rows.map(row=>{
      const e=auditEntry(row);
      return [row.event_time,e.label,e.actor,e.device,e.record];
    })];
    return response.writeHead(200,{...securityHeaders,'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="vidyanidhi-audit-'+(auditDay||localReportDate.format(new Date()).slice(0,7))+'.csv"','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})
      .end('\ufeff'+records.map(record=>record.map(quote).join(',')).join('\r\n')+'\r\n');
  }
  const actors = JSON.parse(await query(
    "SELECT coalesce(json_agg(a ORDER BY a.name),'[]'::json) FROM (" +
    "SELECT s.id::text,coalesce(nullif(btrim(s.display_name),''),s.username) AS name,s.role " +
    'FROM vidyanidhi.staff_accounts s WHERE s.society_id=' + singleSociety + ') a;'));
  const filterForm = '<form method="get" action="/reports/audit" class="audit-filters">' +
    (memberOnly?'<input type="hidden" name="kind" value="member">' +
      (auditDay?'<input type="hidden" name="day" value="'+auditDay+'">':''):'') +
    '<label for="audit-actor">কর্মকর্তা</label><select id="audit-actor" name="actor">' +
    '<option value="">সব কর্মকর্তা</option>' +
    actors.map(actor => '<option value="' + escapeHtml(actor.id) + '"' +
      (actor.id===actorFilter?' selected':'') + '>' + escapeHtml(actor.name) + ' · ' +
      escapeHtml(officeRoles[actor.role] || actor.role) + '</option>').join('') + '</select>' +
    '<label for="audit-event">কার্যক্রম</label><select id="audit-event" name="event">' +
    '<option value="">সব কার্যক্রম</option>' +
    Object.entries(auditLabels).map(([value,label]) => '<option value="' + value + '"' +
      (value===eventFilter?' selected':'') + '>' + escapeHtml(label) + '</option>').join('') + '</select>' +
    '<label for="audit-from">তারিখ থেকে</label><input id="audit-from" name="from" type="date" value="' +
    escapeHtml(fromDay || '') + '">' +
    '<label for="audit-to">তারিখ পর্যন্ত</label><input id="audit-to" name="to" type="date" value="' +
    escapeHtml(toDay || '') + '">' +
    '<button type="submit">ফিল্টার করুন</button>' +
    (filtered?'<a href="/reports/audit' + (memberOnly?'?kind=member'+(auditDay?'&amp;day='+auditDay:''):'') + '">ফিল্টার সরান</a>':'') +
    '</form>';
  const entries = rows.slice(0, 50);
  let highlighted=false;
  const list = entries.map(row => {
    const e=auditEntry(row);
    const mark=e.reset&&!highlighted;
    if(mark)highlighted=true;
    return '<tr'+(mark?' class="audit-pin-reset"':'')+'><td>'+bnDateTime(row.event_time)+'</td><th scope="row">'+
      escapeHtml(e.label)+'</th><td><bdi>'+escapeHtml(e.actor)+'</bdi></td><td>'+escapeHtml(e.device)+'</td><td>'+
      escapeHtml(e.record)+'</td></tr>';
  }).join('');
  const table = list ? '<div class="table-scroll"><table><thead><tr><th scope="col">ঢাকা সময়</th><th scope="col">কার্যক্রম</th>' +
    '<th scope="col">কর্মকর্তা</th><th scope="col">ডিভাইস</th><th scope="col">রেকর্ড</th></tr></thead><tbody>' + list + '</tbody></table></div>'
    : '<p>এই পৃষ্ঠায় কোনো কার্যক্রম নেই।</p>';
  return send(response, 200, renderWorkspace(memberOnly?'সদস্যের অবস্থা পরিবর্তন ও বাতিলের অডিট':'অডিট লগ', 'audit', access.role,
    (auditDay?'<p>হিসাবের তারিখ <time datetime="'+auditDay+'">'+bnDay(auditDay)+'</time></p>':'')+
    filterForm +
    (access.role==='admin'?'<p><a href="/reports/audit?download=csv'+memberFilter+'">'+(filtered||auditDay?'ফিল্টার করা অডিট CSV':'চলতি মাসের অডিট CSV')+'</a></p>':'')+table +
    (before !== null || memberOnly || filtered ? '<p><a href="/reports/audit">সকল সাম্প্রতিক কার্যক্রম</a></p>' : '') +
    (!rows.length?'<p>'+(filtered?'এই ফিল্টারে কোনো কার্যক্রম নেই।':'এখনো অডিট কার্যক্রম নথিভুক্ত হয়নি। লগইন, লগ আউট, অ্যাকাউন্ট তৈরি ও পারমিশন পরিবর্তন এখন থেকে এখানে নথিভুক্ত হবে।')+'</p>':'')+
    (rows.length > 50 ? '<p><a href="/reports/audit?before=' + escapeHtml(entries.at(-1).id) + memberFilter+'">আরও পুরোনো কার্যক্রম</a></p>' : '')));
}


async function loanArrearsReport(request,response,url) {
  const session = activeSession(request);
  if (!session) return redirect(response,'/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>ঋণের বকেয়া রিপোর্ট দেখার অনুমতি নেই।</p>'));

  const rawPage = url.searchParams.get('page') ?? '1';
  if (!/^[1-9][0-9]{0,5}$/.test(rawPage)) return send(response,400,render('<p>সঠিক পৃষ্ঠা বেছে নিন।</p>'));
  const page = Number(rawPage);
  const offset = (page-1)*100;
  const today = localReportDate.format(new Date());
  const selected=reportDate(url.searchParams.get('day')??today);
  if(!selected || selected>today || url.searchParams.getAll('day').length>1)
    return send(response,400,render('<p>আজ বা আগের কোনো সঠিক তারিখ বেছে নিন।</p><a href="/reports/loan-arrears">আজকের বকেয়া ঋণ</a>'));
  const day = "'" + selected + "'::date";
  const cutoff="(("+day+" + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')";
  const report = JSON.parse(await query([
    'WITH scope AS (SELECT d.society_id,d.application_id,m.full_name,m.member_number,',
    "coalesce(nullif(trim(st.display_name),''),st.username,'বরাদ্দ নেই') AS officer",
    'FROM vidyanidhi.disbursed_loans d JOIN vidyanidhi.members m ON (m.society_id,m.id)=(d.society_id,d.member_id)',
    'LEFT JOIN LATERAL (SELECT ma.officer_id FROM vidyanidhi.member_assignments ma',
    'WHERE (ma.society_id,ma.member_id)=(d.society_id,d.member_id) AND ma.assigned_at<'+cutoff,
    'AND (ma.released_at IS NULL OR ma.released_at>='+cutoff+') ORDER BY ma.assigned_at DESC,ma.id DESC LIMIT 1) assignment ON true',
    'LEFT JOIN vidyanidhi.staff_accounts st ON (st.society_id,st.id)=(d.society_id,assignment.officer_id)',
    'JOIN vidyanidhi.staff_accounts a ON a.society_id=d.society_id AND a.id=' + session.accountId,
    "WHERE d.disbursed_on<="+day+" AND (d.settled_at IS NULL OR d.settled_at>="+cutoff+") AND a.enabled AND NOT a.password_change_required AND a.role IN ('admin','manager') AND d.society_id=" + singleSociety + '),',
    'paid AS (SELECT s.society_id,s.application_id,coalesce(sum(p.amount_bdt),0) AS amount FROM scope s',
    'LEFT JOIN vidyanidhi.loan_receipt_postings p ON (p.society_id,p.application_id)=(s.society_id,s.application_id)',
    "AND p.purpose='repayment' AND EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.id)=(p.society_id,p.journal_id) AND j.posted_at IS NOT NULL AND j.entry_day<="+day+") GROUP BY s.society_id,s.application_id),",
    'periods AS (SELECT x.society_id,x.application_id,x.due_on,x.principal_bdt+x.profit_bdt AS amount,',
    'sum(x.principal_bdt+x.profit_bdt) OVER(PARTITION BY x.society_id,x.application_id ORDER BY x.installment_no) AS running',
    'FROM scope s JOIN vidyanidhi.loan_installments x USING (society_id,application_id) WHERE x.due_on<=' + day + '),',
    'balances AS (SELECT s.application_id,s.full_name,s.member_number,s.officer,',
    'greatest(coalesce(max(x.running) FILTER (WHERE x.due_on<' + day + '),0)-p.amount,0) AS overdue,',
    'greatest(coalesce(max(x.running),0)-p.amount,0) AS due_to_date,',
    'count(*) FILTER (WHERE x.running>p.amount AND x.amount>0 AND x.due_on<'+day+') AS installments,',
    'min(x.due_on) FILTER (WHERE x.running>p.amount AND x.due_on<' + day + ') AS oldest',
    'FROM scope s JOIN paid p USING (society_id,application_id)',
    'LEFT JOIN periods x USING (society_id,application_id)',
    'GROUP BY s.application_id,s.full_name,s.member_number,s.officer,p.amount),',
    'shown AS (SELECT * FROM balances WHERE overdue>0 ORDER BY oldest NULLS LAST,application_id LIMIT 100 OFFSET ' + offset + ')',
    "SELECT json_build_object('count',count(*) FILTER (WHERE overdue>0),'visible_count',count(*) FILTER (WHERE overdue>0),",
    "'overdue',round(coalesce(sum(overdue),0),2)::text,'today',round(coalesce(sum(due_to_date-overdue),0),2)::text,",
    "'rows',(SELECT coalesce(json_agg(json_build_object('id',application_id::text,'name',full_name,'number',member_number,'officer',officer,'installments',installments,",
    "'overdue',round(overdue,2)::text,'today',round(due_to_date-overdue,2)::text,'oldest',oldest::text)",
    "ORDER BY oldest NULLS LAST,application_id),'[]'::json) FROM shown)) FROM balances;",
  ].join(' '),reportQueryOptions));
  const lastPage = Math.max(1,Math.ceil(report.visible_count/100));
  if (page > lastPage) return redirect(response,'/reports/loan-arrears?day='+selected+'&page='+lastPage +
    (url.searchParams.get('view') === 'print' ? '&view=print' : ''));
  const rows = report.rows.map(row => '<tr><th scope="row">' +
    (access.role === 'manager' ? '<a href="/loans/review?id=' + escapeHtml(row.id) + '">' + escapeHtml(row.name) + '</a>' : escapeHtml(row.name)) +
    ' ('+escapeHtml(row.number)+')</th><td>'+escapeHtml(row.officer)+'</td><td>'+bnNum(row.installments)+
    '</td><td class="amount">'+bnTaka(row.overdue)+'</td></tr>').join('');
  const content='<section class="report-sheet"><h2>বকেয়া ঋণ</h2><p>'+bnDay(selected)+' · '+bnNum(report.count)+'টি ঋণ · মোট বকেয়া '+bnTaka(report.overdue)+'</p>'+
    (rows ? '<div class="table-scroll"><table><thead><tr><th scope="col">সদস্য</th><th scope="col">অফিসার</th>'+
      '<th scope="col">বকেয়া কিস্তি</th><th scope="col">টাকা</th></tr></thead><tbody>'+rows+'</tbody></table></div>'
      : '<p>নির্বাচিত দিনের আগে কোনো বকেয়া নেই।</p>')+
    (Number(report.today)?'<p>নির্বাচিত দিনের কিস্তি বাকি '+bnTaka(report.today)+' (বকেয়ার বাইরে)</p>':'')+
    (lastPage>1?'<p>পৃষ্ঠা '+bnNum(page)+' / '+bnNum(lastPage)+'। মোটে সব ঋণ ধরা হয়েছে।</p>':'')+'</section>';
  const path='/reports/loan-arrears?day='+selected+'&page=';
  const link=escapeHtml(path);
  const paging=(page>1?'<a href="'+link+(page-1)+'">আগের পৃষ্ঠা</a> ':'')+
    (page<lastPage?'<a href="'+link+(page+1)+'">পরের পৃষ্ঠা</a>':'');
  if(url.searchParams.get('view')==='print')return printPage(response,'ঋণের বকেয়া রিপোর্ট',content,path+page);
  return send(response,200,renderWorkspace('ঋণের বকেয়া রিপোর্ট','arrears',access.role,
    reportTabs(access.role,'arrears',selected)+'<form class="cashbook-date-filter" method="get" action="/reports/loan-arrears">'+
    '<label for="arrears-day">হিসাবের তারিখ</label><input type="date" id="arrears-day" name="day" value="'+selected+'" max="'+today+'" required>'+
    '<button type="submit">রিপোর্ট দেখুন</button><a href="'+link+page+'&amp;view=print">প্রিন্ট / PDF</a></form>'+content+paging));
}

async function annualAudit(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response, 403, render('<p>বার্ষিক অডিট দেখার অনুমতি নেই।</p>'));

  const today = localReportDate.format(new Date());
  const thisYear = Number(today.slice(0,4));
  const currentEndYear = today.slice(5) >= '07-01' ? thisYear + 1 : thisYear;
  const raw = url.searchParams.get('year') ?? String(currentEndYear);
  const year = Number(raw);
  if (!/^20[0-9]{2}$/.test(raw) || year > currentEndYear) {
    return send(response,400,render('<p>অর্থবছর শেষ হওয়ার সঠিক সাল দিন।</p><a href="/reports/annual">বর্তমান অর্থবছর দেখুন</a>'));
  }
  const from = (year-1) + '-07-01';
  const end = year + '-06-30';
  const through = end < today ? end : today;
  const report = JSON.parse(await query([
    'WITH actor AS (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id=' + session.accountId,
    "AND enabled AND NOT password_change_required AND role IN ('admin','manager') AND society_id=" + singleSociety + '),',
    'lines AS (SELECT j.id,j.entry_day,l.account_code,l.side,l.amount_bdt,a.label,a.account_kind FROM actor',
    'JOIN vidyanidhi.journal_entries j USING (society_id)',
    'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)',
    'JOIN vidyanidhi.ledger_accounts a ON (a.society_id,a.code)=(l.society_id,l.account_code)',
    "WHERE j.posted_at IS NOT NULL AND j.entry_day<='" + through + "'::date),",
    'stats AS (SELECT account_code,label,account_kind,',
    "coalesce(sum(CASE WHEN side='debit' THEN amount_bdt ELSE -amount_bdt END) FILTER (WHERE entry_day<'" + from + "'::date),0) AS opening,",
    "coalesce(sum(amount_bdt) FILTER (WHERE side='debit' AND entry_day>='" + from + "'::date),0) AS debit,",
    "coalesce(sum(amount_bdt) FILTER (WHERE side='credit' AND entry_day>='" + from + "'::date),0) AS credit",
    'FROM lines GROUP BY account_code,label,account_kind), balances AS (SELECT *,opening+debit-credit AS balance FROM stats)',
    "SELECT json_build_object('entries',(SELECT count(DISTINCT id) FROM lines WHERE entry_day>='" + from + "'::date),",
    "'totals',json_build_array(round(coalesce(sum(debit),0),2)::text,round(coalesce(sum(credit),0),2)::text,",
    'round(coalesce(sum(greatest(balance,0)),0),2)::text,round(coalesce(sum(greatest(-balance,0)),0),2)::text),',
    "'position',json_build_object(",
    "'assets',round(coalesce(sum(balance) FILTER (WHERE account_kind='asset'),0),2)::text,",
    "'liabilities',round(coalesce(sum(-balance) FILTER (WHERE account_kind='liability'),0),2)::text,",
    "'equity',round(coalesce(sum(-balance) FILTER (WHERE account_kind='equity'),0),2)::text,",
    "'unclosed',round(coalesce(sum(-balance) FILTER (WHERE account_kind IN ('revenue','expense')),0),2)::text,",
    "'funding',round(coalesce(sum(-balance) FILTER (WHERE account_kind<>'asset'),0),2)::text,",
    "'income',round(coalesce(sum(credit-debit) FILTER (WHERE account_kind='revenue'),0),2)::text,",
    "'expense',round(coalesce(sum(debit-credit) FILTER (WHERE account_kind='expense'),0),2)::text,",
    "'net',round(coalesce(sum(credit-debit) FILTER (WHERE account_kind IN ('revenue','expense')),0),2)::text),",
    "'rows',coalesce(json_agg(json_build_object('label',label,'opening',round(opening,2)::text,",
    "'debit',round(debit,2)::text,'credit',round(credit,2)::text,'balance',round(balance,2)::text)",
    "ORDER BY label,account_code),'[]'::json)) FROM balances;",
  ].join(' '),reportQueryOptions));
  const currency = new Intl.NumberFormat('bn-BD',{minimumFractionDigits:2,maximumFractionDigits:2});
  const amount = value => '৳' + currency.format(value.startsWith('-') ? value.slice(1) : value);
  const balance = value => amount(value) + (value === '0.00' ? '' : value.startsWith('-') ? ' ক্রেডিট' : ' ডেবিট');
  const rows = report.rows.map(row => '<tr><th scope="row">' + escapeHtml(row.label) +
    '</th><td class="amount">' + balance(row.opening) + '</td><td class="amount">' + amount(row.debit) +
    '</td><td class="amount">' + amount(row.credit) + '</td><td class="amount">' + balance(row.balance) + '</td></tr>').join('');
  const totals = printFacts([['মোট লেনদেন ডেবিট',amount(report.totals[0])],
    ['মোট লেনদেন ক্রেডিট',amount(report.totals[1])],['শেষের মোট ডেবিট ব্যালেন্স',amount(report.totals[2])],
    ['শেষের মোট ক্রেডিট ব্যালেন্স',amount(report.totals[3])]], {grouped:true});
  const table = rows ? '<div class="table-scroll" role="region" tabindex="0" aria-labelledby="annual-trial-title"><table><thead><tr><th scope="col">খাত</th><th scope="col">শুরুর ব্যালেন্স</th>' +
    '<th scope="col">বছরের ডেবিট</th><th scope="col">বছরের ক্রেডিট</th><th scope="col">শেষের ব্যালেন্স</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table></div>' : '<p class="annual-empty">এই সময় পর্যন্ত খাতায় পোস্ট করা হিসাব নেই।</p>';
  const signed = value => (value.startsWith('-') ? '−' : '') + amount(value);
  const p = report.position;
  const fiscalYear = new Intl.NumberFormat('bn-BD',{useGrouping:false});
  const statements = '<div class="annual-statements"><section class="annual-card"><h3>আয় ও ব্যয়</h3>' + printFacts([
    ['মোট আয়',signed(p.income)],['মোট ব্যয়',signed(p.expense)],['উদ্বৃত্ত / ঘাটতি',signed(p.net)],
  ]) + '</section><section class="annual-card"><h3>আর্থিক অবস্থান</h3>' + printFacts([
    ['মোট সম্পদ',signed(p.assets)],['মোট দায়',signed(p.liabilities)],['মূলধন',signed(p.equity)],
    ['সমাপনী খাতে স্থানান্তর বাকি নিট আয়-ব্যয়',signed(p.unclosed)],['দায়, মূলধন ও নিট আয়-ব্যয়',signed(p.funding)],
  ]) + '</section></div>';
  const period = '<section class="annual-period" aria-labelledby="annual-period-title">' +
    '<h3 id="annual-period-title">অর্থবছর ' + fiscalYear.format(year-1) + '–' + fiscalYear.format(year) + '</h3>' +
    printFacts([['অর্থবছরের সময়সীমা',bnDay(from) + ' – ' + bnDay(end)],
      ['যে তারিখ পর্যন্ত হিসাব',bnDay(through)],['পোস্ট করা জার্নাল',bnNum(report.entries)]], {grouped:true}) + '</section>';
  const trial = '<section class="annual-card annual-trial"><h3 id="annual-trial-title">খাতভিত্তিক ট্রায়াল ব্যালেন্স</h3>' +
    '<div class="annual-trial-totals">' + totals + '</div>' + table + '</section>';
  const path = '/reports/annual?year=' + year;
  const print = url.searchParams.get('view') === 'print';
  const controls = print ? '' : '<div class="annual-controls"><form method="get" action="/reports/annual">' +
    '<label for="audit-year">অর্থবছর শেষ হওয়ার সাল</label><div class="annual-year-controls">' +
    '<input name="year" id="audit-year" type="number" min="2000" max="' + currentEndYear + '" value="' + year + '" required>' +
    '<button type="submit">রিপোর্ট দেখুন</button></div></form>' +
    '<a href="' + path + '&amp;view=print" class="annual-print-link">প্রিন্ট / PDF</a></div>';
  const content = '<article class="annual-report">' + period + controls + statements + trial + '</article>';
  if (print) return printPage(response,'বার্ষিক অডিট রিপোর্ট',content,path);
  return send(response,200,renderWorkspace('বার্ষিক অডিট রিপোর্ট','annual',access.role,content));
}

const printAction = "document.getElementById('print-page').addEventListener('click', () => window.print());";
const printActionHash = createHash('sha256').update(printAction).digest('base64');



function receiptAmountWords(amount) {
  const words='শূন্য এক দুই তিন চার পাঁচ ছয় সাত আট নয় দশ এগারো বারো তেরো চৌদ্দ পনেরো ষোলো সতেরো আঠারো উনিশ বিশ একুশ বাইশ তেইশ চব্বিশ পঁচিশ ছাব্বিশ সাতাশ আটাশ ঊনত্রিশ ত্রিশ একত্রিশ বত্রিশ তেত্রিশ চৌত্রিশ পঁয়ত্রিশ ছত্রিশ সাঁইত্রিশ আটত্রিশ ঊনচল্লিশ চল্লিশ একচল্লিশ বিয়াল্লিশ তেতাল্লিশ চুয়াল্লিশ পঁয়তাল্লিশ ছেচল্লিশ সাতচল্লিশ আটচল্লিশ ঊনপঞ্চাশ পঞ্চাশ একান্ন বাহান্ন তিপ্পান্ন চুয়ান্ন পঞ্চান্ন ছাপ্পান্ন সাতান্ন আটান্ন ঊনষাট ষাট একষট্টি বাষট্টি তেষট্টি চৌষট্টি পঁয়ষট্টি ছেষট্টি সাতষট্টি আটষট্টি ঊনসত্তর সত্তর একাত্তর বাহাত্তর তিয়াত্তর চুয়াত্তর পঁচাত্তর ছিয়াত্তর সাতাত্তর আটাত্তর ঊনআশি আশি একাশি বিরাশি তিরাশি চুরাশি পঁচাশি ছিয়াশি সাতাশি আটাশি ঊননব্বই নব্বই একানব্বই বিরানব্বই তিরানব্বই চুরানব্বই পঁচানব্বই ছিয়ানব্বই সাতানব্বই আটানব্বই নিরানব্বই'.split(' ');
  const [whole,fraction='']=String(amount).split('.');
  function speak(value) {
    if(value<100) return words[value];
    const [unit,label]=[[10000000,'কোটি'],[100000,'লক্ষ'],[1000,'হাজার'],[100,'শত']].find(([size])=>value>=size);
    const rest=value%unit;
    return speak(Math.floor(value/unit))+' '+label+(rest?' '+speak(rest):'');
  }
  const paisa=Number(fraction.padEnd(2,'0'));
  return speak(Number(whole))+' টাকা'+(paisa?' '+speak(paisa)+' পয়সা':'')+' মাত্র';
}

function fdrReceiptPage(record) {
  const currency=new Intl.NumberFormat('bn-BD',{minimumFractionDigits:2,maximumFractionDigits:2});
  const day=new Intl.DateTimeFormat('bn-BD',{dateStyle:'long',timeZone:'Asia/Dhaka'});
  const showDay=value=>day.format(new Date(value+'T00:00:00Z'));
  const dateBoxes=record.entry_day.split('-').reverse().join('').split('').map(digit=>'<b>'+digit+'</b>').join('');
  const facts=[['সদস্য নম্বর',record.member_number],['চুক্তি নম্বর',record.reference],['মেয়াদপূর্তি',showDay(record.matures_on)],['পোস্ট করেছেন',record.officer]];
  const signatures=['আদায়কারী কর্মকর্তা','হিসাব কর্মকর্তা','ম্যানেজার','সভাপতি','সাধারণ সম্পাদক'];
  return '<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>এফডিআর মূল জমার রসিদ | বিদ্যানিধি</title>'+favicon+'<style>'+
    '*,*::before,*::after{box-sizing:border-box}body{margin:0;background:#edf2ef;color:#18382f;font:15px/1.45 var(--brand-font)}.tools{max-width:850px;margin:18px auto;display:flex;justify-content:space-between;padding:0 12px}.tools a,.tools button{font:inherit;background:#0c6048;color:#fff;padding:8px 14px;border:0;border-radius:8px;text-decoration:none;cursor:pointer}.sheet{position:relative;isolation:isolate;width:min(850px,calc(100% - 24px));margin:0 auto 24px;padding:20px;border:2px solid #276553;border-radius:14px;background:#fff;overflow:hidden}.seal-mark{position:absolute;z-index:-1;width:32%;max-width:230px;left:50%;top:50%;transform:translate(-50%,-50%);opacity:.10;object-fit:contain}.head{display:flex;align-items:center;gap:12px;border-bottom:2px solid #286753;padding-bottom:9px}.head img{width:54px;height:54px;object-fit:contain;border-radius:50%}.head h1{font-size:clamp(17px,3vw,23px);margin:0}.head p{margin:2px 0}.serial{margin-left:auto;text-align:right;white-space:nowrap;font-size:13px}.pay{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:14px 0 10px}.pay h2{margin:0;font-size:22px}.amount{background:#e9f5ef;border:1px solid #a8cbbb;padding:8px 12px;border-radius:8px;font-size:24px;white-space:nowrap}.facts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:0}.facts div{border-top:1px solid #a8c1b6;padding-top:5px;overflow-wrap:anywhere}.facts dt{font-size:12px}.facts dd{margin:1px 0 0;font-weight:700}.sign{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin-top:48px;text-align:center;font-size:12px}.sign div{border-top:1px solid #315b4e;padding-top:5px}.sample{font-size:12px;margin:10px 0 0}@media screen and (max-width:550px){.head,.pay{flex-wrap:wrap}.serial{width:100%;text-align:left}.facts{grid-template-columns:repeat(2,minmax(0,1fr))}.sign{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:36px}}@page{size:A4 portrait;margin:12mm}@media print{body{background:white;font-size:11pt}.tools{display:none}.sheet{width:100%;margin:0;padding:5mm;break-inside:avoid;print-color-adjust:exact;-webkit-print-color-adjust:exact}.sign{margin-top:14mm}.head h1{font-size:15pt}}'+
    ' .sheet{max-width:190mm;border-radius:3px;background-color:#fbfdfb;background-image:repeating-linear-gradient(155deg,transparent 0 9px,#43896b09 9px 10px,transparent 10px 15px)}.date-boxes{display:inline-flex;margin-left:5px;vertical-align:middle}.date-boxes b{border:1px solid #527c6c;min-width:16px;padding:2px;text-align:center;font-size:12px}.date-boxes b+b{border-left:0}.pay{align-items:end;border-bottom:1px solid #77998c;padding-bottom:4px}.pay h2{font-size:19px}.amount{border:2px solid #276553;border-radius:2px;background:#fff}.serial{line-height:1.8}.sign{margin-top:38px}.amount-words{border-bottom:1px solid #77998c;padding:0 0 6px;margin:0 0 9px}.receipt-caption{font-weight:700;letter-spacing:.02em}@media print{.sheet{max-width:186mm}}</style><div class="tools"><a href="/reports/term-deposits?kind=fdr">এফডিআর তালিকায় ফিরুন</a><button id="print-page" type="button">প্রিন্ট / PDF</button></div>'+
    '<main class="sheet"><img class="seal-mark" src="'+logoPath+'" alt="" aria-hidden="true"><header class="head"><img src="'+logoPath+'" alt="সমিতির লোগো">'+
    '<div><h1>'+escapeHtml(societyName.replace(/লিমিটেড$/, 'লিঃ'))+'</h1><p class="receipt-caption">এফডিআর মূল জমার রসিদ</p></div><div class="serial">রসিদ নং '+escapeHtml(record.id)+'<br>তারিখ <span class="date-boxes" aria-label="'+showDay(record.entry_day)+'">'+dateBoxes+'</span>'+'</div></header>'+
    '<section class="pay"><div>জমা গ্রহণ করা হলো যার নামে<h2>'+escapeHtml(record.full_name)+'</h2></div><strong class="amount">৳'+currency.format(record.amount)+'</strong></section>'+
    '<p class="amount-words">কথায় <strong>'+escapeHtml(receiptAmountWords(record.amount))+'</strong></p>'+
    '<dl class="facts">'+facts.map(([key,value])=>'<div><dt>'+key+'</dt><dd>'+escapeHtml(value)+'</dd></div>').join('')+'</dl>'+
    '<div class="sign" aria-label="স্বাক্ষরের জায়গা">'+signatures.map(role=>'<div>'+role+'</div>').join('')+'</div>'+
    '</main><script>'+printAction+'</script></html>';
}

async function printFdrReceipt(request,response,url) {
  const session=activeSession(request);
  if (!session) return redirect(response,'/login');
  const access=await officerAccess(session);
  if (!access) return redirect(response,'/login');
  if (session.temporary || access.temporary) return redirect(response,'/password/change');
  if (!['admin','manager'].includes(access.role)) return send(response,403,render('<p>এই রসিদ অ্যাডমিন ও ম্যানেজারের জন্য।</p>'));
  const id=url.searchParams.get('id');
  if (!validRecordId(id)) return send(response,404,render('<p>রসিদ পাওয়া যায়নি।</p>'));
  const row=await query(
    'SELECT row_to_json(r) FROM (SELECT j.id::text,j.entry_day,t.reference,t.matures_on,m.full_name,m.member_number,'+
    ' debit.amount_bdt::text AS amount,a.username AS officer FROM vidyanidhi.fdr_deposit_postings f '+
    'JOIN vidyanidhi.term_deposit_contracts t ON (t.society_id,t.id)=(f.society_id,f.contract_id) '+
    'JOIN vidyanidhi.members m ON (m.society_id,m.id)=(t.society_id,t.member_id) '+
    'JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(f.society_id,f.journal_id) '+
    'JOIN vidyanidhi.staff_accounts a ON (a.society_id,a.id)=(j.society_id,j.created_by) '+
    "JOIN vidyanidhi.journal_lines debit ON (debit.society_id,debit.journal_id)=(j.society_id,j.id) AND debit.account_code='cash_on_hand' AND debit.side='debit' "+
    'WHERE j.posted_at IS NOT NULL AND f.society_id='+singleSociety+' AND f.journal_id='+id+') r;'
  );
  if (!row) return send(response,404,render('<p>রসিদ পাওয়া যায়নি।</p>'));
  return send(response,200,fdrReceiptPage(JSON.parse(row)));
}

function printPage(response, title, body, back, receiptNumber = '', nextReceipt = false, backLabel = '') {
  const printButton = '<button id="print-page" type="button">প্রিন্ট / PDF</button>';
  const backLink = '<a href="'+escapeHtml(back)+'">'+(backLabel || (nextReceipt?'পরের সদস্য →':receiptNumber?'দৈনিক রিপোর্টে ফিরুন':'ফিরে যান'))+'</a>';
  response.writeHead(200, {
    ...securityHeaders,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; script-src 'sha256-" +
      printActionHash + "'",
  }).end('<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escapeHtml(title) + ' | বিদ্যানিধি</title>' + favicon + '<style>' + watermarkStyle +
    'body{font:100%/1.55 var(--brand-font);background:var(--canvas);color:var(--ink);margin:0;padding:clamp(.8rem,4vw,3rem)}' +
    'main{max-width:46rem;margin:auto;background:#fff;padding:clamp(1rem,5vw,2.5rem);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow-1);overflow-wrap:anywhere}' +
    'header{display:flex;align-items:center;gap:1rem;border-bottom:2px solid var(--brand-accent);padding-bottom:.8rem;margin-bottom:1rem}header img{display:block;width:clamp(3.5rem,13vw,5rem);height:auto;flex:none;object-fit:contain;padding:3px}header p{margin:0;color:#535c70}h1{font-size:1.45rem;margin:.2rem 0}h2{margin:.8rem 0}' +
    'nav{display:flex;align-items:center;justify-content:space-between;gap:.6rem;max-width:46rem;margin:0 auto .75rem}' +
    'button{font:inherit;padding:.45rem .85rem;border:0;border-radius:var(--radius-sm);color:white;background:var(--brand-action);cursor:pointer}a{color:var(--brand-action)}' +
    ':focus-visible{outline:3px solid var(--brand-focus);outline-offset:3px}' +
    'dl{display:grid;grid-template-columns:minmax(7rem,10rem) 1fr;gap:.4rem;margin-bottom:1.2rem}dt{color:#505a6d}dd{margin:0;font-weight:650}' +
    '.print-table,.table-scroll{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{padding:.45rem;border-bottom:1px solid #ccd3df;text-align:start}td.amount{white-space:nowrap;text-align:end}' +
    'tfoot th,tfoot td{font-weight:700;border-top:2px solid #333}.sum{font-size:1.45rem;font-weight:750;margin-top:.5rem}' +
    '@media print{nav,.screen-motto{display:none}.print-table,.table-scroll{overflow:visible}.print-table th,.print-table td,.table-scroll th,.table-scroll td{padding:.23rem}body{padding:0;background:white;color:black}main{max-width:none;padding:0;border:0;box-shadow:none}tr{break-inside:avoid}@page{margin:14mm}}' +
    '.print-table-scroll{max-width:100%;overflow-x:auto}@media print{.print-table-scroll{overflow:visible}}' +
    '.amount-words{border-bottom:1px solid #9db8ab;padding-bottom:.4rem}.receipt-sign{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1.2rem;margin-top:3.2rem;text-align:center;font-size:.85rem}.receipt-sign div{border-top:1px solid #315b4e;padding-top:.35rem}@media print{.receipt-sign{margin-top:16mm}}' +
    (body.startsWith('<article class="annual-report">')?
      '.annual-report h3{margin:.6rem 0;font-size:1rem}.annual-report dl{margin:.3rem 0 0;grid-template-columns:minmax(0,2fr) minmax(0,1fr)}.annual-report dd{text-align:end}.annual-report dl>div{display:contents}.annual-statements{display:grid;gap:1rem}.annual-period,.annual-card{border-top:1px solid var(--line);padding:.6rem 0}.annual-trial .table-scroll{margin-top:.75rem}.annual-trial table{font-size:.875rem}@media print,screen and (min-width:50rem){.annual-statements{grid-template-columns:repeat(2,minmax(0,1fr))}}@media print{.annual-period,.annual-statements{break-inside:avoid}.annual-trial thead{display:table-header-group}}':'')+
    '@media screen{body.receipt-preview{background:#ede7d7;padding:0 0 1.5rem}.receipt-preview nav{position:sticky;top:0;z-index:2;max-width:none;margin:0 0 clamp(1rem,4vw,2rem);padding:.65rem clamp(.75rem,3vw,2rem);flex-wrap:wrap;background:#303c36;color:#fff}.receipt-preview nav span{flex:1 0 11rem}.receipt-preview nav button{color:#17312a;background:linear-gradient(105deg,#ecd08b,#c9a24a)}.receipt-preview nav a{color:#17312a;background:#f4f2e9;border-radius:.65rem;padding:.45rem .8rem;text-decoration:none}.receipt-preview main{max-width:34rem;margin-inline:auto;border-radius:.2rem;box-shadow:0 1rem 2rem #182c2830}.receipt-preview header{justify-content:center;text-align:center}.receipt-preview h2{font-size:1.15rem}.receipt-preview dl{grid-template-columns:minmax(7rem,10rem) minmax(0,1fr)}@media(max-width:36rem){.receipt-preview main{margin-inline:.75rem}}}' +
    (body.includes('class="nid-sheet"')?
      '@page{size:A4 portrait;margin:12mm}.nid-sheet figure{margin:0 0 4mm;text-align:center;break-inside:avoid}.nid-sheet img{display:block;width:100%;height:95mm;object-fit:contain}.nid-sheet figcaption{font-size:10pt;margin-bottom:1mm}@media print{header{margin:0;padding:0}header img{width:12mm}h1,h2{font-size:12pt;margin:2mm 0}.print-watermark{display:none}}':'')+
    '</style><body' + (receiptNumber?' class="receipt-preview"':'') + '><nav>' +
    (receiptNumber?'<span>প্রিন্ট প্রিভিউ · রসিদ '+escapeHtml(receiptNumber)+'</span>':'') +
    (receiptNumber ? printButton+backLink : backLink+printButton)+'</nav>' +
    printWatermark + '<main><header><img src="' + logoPath + '" alt="" width="80" height="80"><div><p class="screen-motto">' + motto +
    '</p><h1>' + escapeHtml(societyName) + '</h1></div></header><h2>' +
    escapeHtml(title) + '</h2>' + body + '</main><script>' + printAction + '</script></body></html>');
}

function printFacts(pairs, {grouped = false} = {}) {
  return '<dl>' + pairs.map(([label, value]) => {
    const fact = '<dt>' + escapeHtml(label) + '</dt><dd>' + escapeHtml(value) + '</dd>';
    return grouped ? '<div>' + fact + '</div>' : fact;
  }).join('') + '</dl>';
}

async function printRecord(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');

  const id = url.searchParams.get('id');
  if (!validRecordId(id)) return send(response, 404, render('<p>রেকর্ড পাওয়া যায়নি।</p>'));

  if (url.pathname === '/print/receipt') {
    const row = await query([
      'SELECT row_to_json(r) FROM (SELECT c.id::text,c.amount_bdt::text AS amount,m.full_name,m.member_number,',
      "to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka','YYYY-MM-DD HH24:MI') AS received,",
      'coalesce(o.display_name,o.username) AS collector,coalesce(rec.display_name,rec.username) AS entered_by,rec.role AS entered_role,(c.recorded_by IS NOT NULL AND c.recorded_by<>a.officer_id) AS proxy_entry,j.id::text AS journal_id,allocation.breakdown FROM vidyanidhi.member_collections c',
      'JOIN vidyanidhi.member_assignments a ON (a.society_id,a.id)=(c.society_id,c.assignment_id)',
      'JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id)',
      'JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(a.society_id,a.officer_id)',
      'LEFT JOIN vidyanidhi.staff_accounts rec ON (rec.society_id,rec.id)=(c.society_id,c.recorded_by)',
      'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=c.society_id AND actor.id=' + session.accountId,
      'LEFT JOIN vidyanidhi.journal_entries j ON j.society_id=c.society_id AND j.collection_id=c.id AND j.posted_at IS NOT NULL',
      'LEFT JOIN LATERAL (SELECT json_object_agg(line.account_code,line.amount) AS breakdown FROM (',
      'SELECT l.account_code,round(sum(l.amount_bdt),2)::text AS amount FROM vidyanidhi.journal_lines l',
      "WHERE (l.society_id,l.journal_id)=(j.society_id,j.id) AND l.side='credit'",
      'GROUP BY l.account_code) line) allocation ON true',
      'WHERE c.id=' + id + ' AND actor.society_id=' + singleSociety + ' AND actor.enabled AND NOT actor.password_change_required',
      "AND (actor.role IN ('admin','manager') OR (actor.role='credit_officer' AND a.officer_id=actor.id))) r;",
    ].join('\n'));
    if (!row) return send(response, 404, render('<p>আদায়ের রসিদ পাওয়া যায়নি।</p>'));
    const data = JSON.parse(row);
    const allocation = Object.entries({
      loan_principal_receivable: 'ঋণের আসল', loan_profit_income: 'ঋণের মুনাফা',
      member_savings_payable: 'সঞ্চয়ে জমা', emergency_fund_payable: 'ঝুঁকি/বীমা তহবিল',
    }).flatMap(([code,label]) => data.breakdown?.[code] ? [[label,bnTaka(data.breakdown[code])]] : []);
    const details = allocation.length ? '<h3>খাতায় জমার ভাগ</h3>' + printFacts(allocation) : '';
    const fromDesk = url.searchParams.get('from') === 'desk';
    const collectorLabel = data.proxy_entry && data.entered_by
      ? data.collector + ' (এন্ট্রি: ' + (officeRoles[data.entered_role] ? officeRoles[data.entered_role] + ' ' : '') + data.entered_by + ')'
      : data.collector;
    return printPage(response, 'আদায়ের রসিদ', printFacts([
      ['রসিদ নম্বর', bnNum(data.id)], ['সদস্য', data.full_name], ['সদস্য নম্বর', data.member_number],
      ['আদায়ের সময়', bnDateTime(data.received)], ['দায়িত্বপ্রাপ্ত ও এন্ট্রিকারী', collectorLabel],
      ['খাতায় অবস্থা', data.journal_id ? 'পোস্ট হয়েছে · জার্নাল ' + bnNum(data.journal_id) : 'পোস্ট অপেক্ষমাণ'],
    ]) + '<p class="sum">আদায় ' + bnTaka(data.amount) + '</p>' +
    '<p class="amount-words">কথায় <strong>' + escapeHtml(receiptAmountWords(data.amount)) + '</strong></p>' +
    details +
    '<div class="receipt-sign" aria-label="স্বাক্ষরের জায়গা">' +
    ['সদস্যের স্বাক্ষর','আদায়কারী কর্মকর্তা','ম্যানেজার'].map(role => '<div>' + role + '</div>').join('') +
    '</div>', fromDesk?'/collection?focus=search#collection-member-search':'/reports/daily', bnNum(data.id), fromDesk);
  }

  if (!['admin', 'manager'].includes(access.role)) return send(response, 403, render('<p>ভাউচার দেখার অনুমতি নেই।</p>'));
  const row = await query([
    'WITH entry AS (SELECT j.society_id,j.id,j.entry_day,j.memo,j.collection_id,o.username',
    'FROM vidyanidhi.journal_entries j JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(j.society_id,j.created_by)',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=j.society_id AND actor.id=' + session.accountId,
    'WHERE j.id=' + id + ' AND j.posted_at IS NOT NULL AND actor.society_id=' + singleSociety,
    "AND actor.enabled AND NOT actor.password_change_required AND actor.role IN ('admin','manager')),",
    'lines AS (SELECT l.line_number,a.label,l.side,round(l.amount_bdt,2)::text AS amount FROM entry e',
    'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(e.society_id,e.id)',
    'JOIN vidyanidhi.ledger_accounts a ON (a.society_id,a.code)=(l.society_id,l.account_code))',
    "SELECT json_build_object('id',e.id::text,'day',e.entry_day::text,'memo',e.memo,'operator',e.username,",
    "'receipt',e.collection_id::text,'lines',(SELECT json_agg(lines ORDER BY line_number) FROM lines),",
    "'total',(SELECT round(sum(amount::numeric),2)::text FROM lines WHERE side='debit')) FROM entry e;",
  ].join('\n'));
  if (!row) return send(response, 404, render('<p>পোস্ট করা ভাউচার পাওয়া যায়নি।</p>'));
  const data = JSON.parse(row);
  const details = [['ভাউচার নম্বর', bnNum(data.id)], ['হিসাবের তারিখ', bnDay(data.day)], ['বিবরণ', data.memo], ['নথিভুক্ত করেছেন', data.operator]];
  if (data.receipt) details.push(['আদায়ের রসিদ', bnNum(data.receipt)]);
  const lines = data.lines.map(line => '<tr><th scope="row">' + escapeHtml(line.label) + '</th><td class="amount">' +
    (line.side === 'debit' ? bnTaka(line.amount) : '—') + '</td><td class="amount">' +
    (line.side === 'credit' ? bnTaka(line.amount) : '—') + '</td></tr>').join('');
  return printPage(response, 'হিসাবের ভাউচার', printFacts(details) +
    '<table><thead><tr><th scope="col">হিসাবের খাত</th><th scope="col">ডেবিট</th><th scope="col">ক্রেডিট</th></tr></thead><tbody>' +
    lines + '</tbody><tfoot><tr><th scope="row">মোট</th><td class="amount">' + bnTaka(data.total) +
    '</td><td class="amount">' + bnTaka(data.total) + '</td></tr></tfoot></table>', '/reports/cashbook?day=' + data.day);
}

const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
  for (const [name, value] of Object.entries(securityHeaders)) response.setHeader(name, value);
  try {
    const asset = workspaceAssets.get(request.url.split('?',1)[0]);
    if (asset && ['GET','HEAD'].includes(request.method)) {
      return response.writeHead(200,{
        'Content-Type':asset.type,
        'Content-Length':asset.body.length,
        'Cache-Control':'public, max-age=86400',
        'X-Content-Type-Options':'nosniff',
      }).end(request.method==='HEAD'?undefined:asset.body);
    }
    if (request.url === logoPath && ['GET', 'HEAD'].includes(request.method)) {
      return response.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': logoBytes.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      }).end(request.method === 'HEAD' ? undefined : logoBytes);
    }
    if (request.url === '/healthz') {
      if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
      try {
        await query('SELECT 1;');
        return send(response, 200, '{"status":"ok","database":"ok"}', 'application/json; charset=utf-8');
      } catch {
        return send(response, 503, '{"status":"unavailable","database":"unavailable"}', 'application/json; charset=utf-8');
      }
    }
    if (request.method === 'GET' && request.url === '/') return redirect(response, '/login');
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/install' && request.method === 'GET') {
      return send(response,200,installAppPage());
    }
    if (url.pathname === '/login') {
      const requestedRole=url.searchParams.get('role');
      const targetRole=['manager','credit_officer'].includes(requestedRole)?requestedRole:'';
      const next=officeReturnPath(url.searchParams.get('next'));
      const prefill=(url.searchParams.get('email') ?? '').trim().toLowerCase();
      const email=validEmail(prefill)?prefill:'';
      const switching=url.searchParams.get('switch')==='1';
      if (request.method === 'GET') {
        try { await loadOfficeSession(request,response); } catch {}
        const existing=activeSession(request);
        if (switching && ((!email && !targetRole) || !(await canStartOfficerSwitch(existing,email)))) {
          return redirect(response,existing?'/office':'/login');
        }
        // An explicit officer-switch/lock email shows the form even with a
        // live session; signing in then revokes the previous browser token.
        if (existing && !existing.temporary && !targetRole && !email && !switching) return redirect(response,next||'/office');
        if (existing?.temporary) return redirect(response,'/password/change');
        if(switching && email && !url.searchParams.has('password')){
          const state=await query("SELECT CASE WHEN pin_locked_until>now() THEN 'locked' WHEN pin_hash LIKE 'temp:%' THEN 'temp' ELSE 'set' END FROM vidyanidhi.staff_accounts WHERE "+pinScope+" AND pin_hash IS NOT NULL AND username="+sqlText(email));
          if(state)return send(response,200,pinSwitchPage(email,state==='locked'?pinLocked:'',state==='temp'));
        }
        return send(response,200,loginPage('',targetRole,next,email,switching));
      }
      if (request.method === 'POST') return await login(request,response,targetRole,next,switching);
    }
    await loadOfficeSession(request,response);
    if (request.url === '/password/change' && ['GET', 'POST'].includes(request.method)) {
      return await changeTemporaryPassword(request, response);
    }
    if (request.method === 'POST' && url.pathname === '/logout' && sameOrigin(request)) {
      const nextRole=['manager','credit_officer'].includes(url.searchParams.get('next_role'))?url.searchParams.get('next_role'):'';
      const nextEmailRaw=(url.searchParams.get('next_email') ?? '').trim().toLowerCase();
      const nextEmail=validEmail(nextEmailRaw)?nextEmailRaw:'';
      const session = activeSession(request);
      if (url.searchParams.has('next_role') || url.searchParams.has('next_email')) {
        if ((!nextRole && !nextEmail) || !(await canStartOfficerSwitch(session,nextEmail))) {
          return redirect(response,session?'/office':'/login');
        }
        return redirect(response,switchLoginPath(nextRole,'',nextEmail));
      }
      const deskLogout=request.headers['x-office-logout']==='desk';
      if(deskLogout && session && request.headers['x-office-account']!==String(session.accountId))
        return send(response,409,'{}','application/json');
      // Only record success once the session and its photo transfers are revoked.
      await revokeOfficeSession(request);
      if(session){try{
        await query('INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,id,'+sqlText('staff_signed_out')+','+sqlText('logout')+' FROM vidyanidhi.staff_accounts WHERE id='+session.accountId+' AND society_id='+singleSociety+';');
      }catch{}}
      response.setHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
      if(deskLogout)return send(response,204,'','application/json');
      return redirect(response, '/login');
    }
    if(url.pathname==='/office/unlock')return await unlockOffice(request,response);
    if (url.pathname === '/office/lock') {
      // Revoke before issuing an account-bound reauthentication challenge.
      if (request.method !== 'POST' || !sameOrigin(request))
        return send(response,403,JSON.stringify({error:'origin'}),'application/json; charset=utf-8');
      const lockSession = activeSession(request);
      if (!lockSession || lockSession.temporary)
        return send(response,401,JSON.stringify({error:'expired'}),'application/json; charset=utf-8');
      if(request.headers['x-office-account'] && request.headers['x-office-account']!==lockSession.accountId)
        return send(response,409,'{}','application/json; charset=utf-8');
      const scope=request.headers['x-office-scope'];
      if(scope && scope!==hashOfficeToken(lockSession.tokenHash).slice(0,24))
        return send(response,409,'{}','application/json; charset=utf-8');
      const lockAccess = await officerAccess(lockSession);
      if (!lockAccess?.sharedPc)
        return send(response,403,JSON.stringify({error:'not-shared'}),'application/json; charset=utf-8');
      await loadOfficerIdentity(request,response,lockSession);
      const lockEmail = response.officeIdentity?.email || '';
      // Deleting the staff session below cascades its photo transfers.
      try{await query('INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) SELECT society_id,id,'+sqlText('staff_locked')+','+sqlText('idle-lock')+' FROM vidyanidhi.staff_accounts WHERE id='+lockSession.accountId+' AND society_id='+singleSociety+';');}catch{}
      const removed=await query('DELETE FROM vidyanidhi.staff_sessions WHERE token_hash='+sqlText(lockSession.tokenHash)+' RETURNING staff_id');
      sessionState.delete(lockSession.tokenHash);
      delete request.officeSession;
      if(!removed)return send(response,401,'{}','application/json; charset=utf-8');
      response.setHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
      let challenge='';
      if(canSwitchOfficerRole(lockAccess.role) && await query("SELECT id FROM vidyanidhi.staff_accounts WHERE "+pinScope+" AND id="+lockSession.accountId+" AND pin_hash LIKE 'scrypt$%'")){
        challenge=randomBytes(32).toString('hex');
        idleChallenges.set(challenge,{id:lockSession.accountId,until:lockSession.expiresAt});
        setTimeout(()=>idleChallenges.delete(challenge),Math.max(0,lockSession.expiresAt-Date.now())).unref();
      }
      return send(response,200,JSON.stringify({challenge,login:loginPath('','',lockEmail)}),'application/json; charset=utf-8');
    }
    if (url.pathname === '/office/session') return await officeSessionStatus(request,response,url);
    if (url.pathname === '/office/alert-counts' && request.method==='GET') return await alertCounts(request,response);
    if (request.method === 'GET') response.officeReturn = officeReturnPath(request.url);
    const session = activeSession(request);
    if (session && !session.temporary) {
      response.officeSession = session;
      await loadOfficerIdentity(request,response,session);
      const auth=await query("SELECT a.role,concat_ws(',',string_agg(p.key,','),CASE WHEN a.can_manage_assignments THEN 'member.assign' END) FROM vidyanidhi.staff_accounts a LEFT JOIN vidyanidhi.staff_permissions p ON (p.society_id,p.staff_id)=(a.society_id,a.id) WHERE a.id="+session.accountId+" AND a.society_id="+singleSociety+" AND a.enabled GROUP BY a.role,a.can_manage_assignments");
      const [role,keys='']=auth.split('|');
      if(!role)return redirect(response,'/login');
      if(role!=='admin'){
        permissionContext.enterWith(new Set(keys.split(',')));
        const key=url.pathname==='/members' && (request.method==='POST'||url.searchParams.has('register'))?'member.create':pageGrants.get(url.pathname);
        if(['/members/contact','/members/identity','/members/status','/members/basic','/members/delete'].includes(url.pathname))return send(response,403,render('<p>শুধু অ্যাডমিন সদস্যের তথ্য বদলাতে পারবেন।</p>'));
        if(!permits(key) || (key==='collection.entry' && collectionDevice(request)==='mobile' && !permits('collection.mobile')))
          return send(response,403,render('<p>এই কাজের অনুমতি নেই।</p>'));
      }
    }
    if(url.pathname===factoryResetPath && ['GET','POST'].includes(request.method))
      return await factoryReset(request,response,url);
    if(url.pathname==='/office/staff-pins' && ['GET','POST'].includes(request.method))
      return await staffPins(request,response,session);
    if ([officerPermissionsPath,'/admin/officers','/admin/permissions'].includes(url.pathname) && ['GET','POST'].includes(request.method)) {
      return await adminOfficers(request,response,url);
    }
    if ((url.pathname === '/members/profile' && ['GET','POST'].includes(request.method)) ||
        (['/members/photo','/members/nid-image'].includes(url.pathname) && request.method === 'GET') ||
        (['/members/contact','/members/identity','/members/status','/members/basic','/members/delete'].includes(url.pathname) && request.method === 'POST')) return await memberProfile(request,response,url);
    if (['/photo-transfer','/photo-transfer/qr','/photo-transfer/image','/photo-transfer/status'].includes(url.pathname) && request.method==='GET' ||
        ['/photo-transfer/start','/photo-transfer/nid'].includes(url.pathname) && request.method==='POST' ||
        url.pathname==='/photo-transfer/phone' && ['GET','POST'].includes(request.method)) return await photoTransfer(request,response,url);
    if (url.pathname === '/admin/officer/members' && ['GET','POST'].includes(request.method)) return await officerBulkMembers(request,response,url);
    if (url.pathname === quickAssignmentPath && ['GET','POST'].includes(request.method)) return await quickAssignment(request,response,url);
    if ((url.pathname === '/admin/officer' && ['GET','POST'].includes(request.method)) || (url.pathname==='/admin/officer/photo' && request.method==='GET')) return await officerProfile(request,response,url);
    if (url.pathname === '/members/nid' && ['GET','POST'].includes(request.method)) return await memberNid(request,response,url);
    if (url.pathname === '/members/import' && ['GET','POST'].includes(request.method)) {
      return await importMemberNames(request, response);
    }
    if (url.pathname === '/office/calendar' && ['GET','POST'].includes(request.method)) {
      return await societyCalendar(request, response, url);
    }
    if (url.pathname === '/loans/second' && ['GET','POST'].includes(request.method)) return await secondLoanApproval(request,response);
    if (url.pathname === '/loans' && request.method === 'GET' ||
        ['/loans/new', '/loans/review'].includes(url.pathname) && ['GET','POST'].includes(request.method)) {
      return await loanRoutes(request, response, url);
    }
    if (['/print/receipt','/print/voucher'].includes(url.pathname) && request.method === 'GET') {
      return await printRecord(request, response, url);
    }
    if (url.pathname === '/reports/loan-arrears' && request.method === 'GET') return await loanArrearsReport(request,response,url);
    if (url.pathname === '/print/fdr-receipt' && request.method === 'GET') return printFdrReceipt(request,response,url);
    if (url.pathname === '/reports/term-deposits/settlement' && ['GET','POST'].includes(request.method)) return await termDepositSettlement(request,response,url);
    if (url.pathname === '/reports/term-deposits/settlements' && request.method === 'GET') return await pendingSettlementProposals(request,response);
    if (url.pathname === '/reports/term-deposits/schedule' && ['GET','POST'].includes(request.method)) return await dpsSchedule(request,response,url);
    if (url.pathname === '/reports/term-deposits/policy' && ['GET','POST'].includes(request.method)) return await termDepositPolicy(request,response,url);
    if (url.pathname === '/reports/term-deposits' && ['GET','POST'].includes(request.method)) return await termDepositRegister(request,response,url);
    if (url.pathname==='/reports/opening-balances/template' && request.method==='GET') return await openingTemplate(request,response,url);
    if (url.pathname === '/reports/opening-balances' && ['GET','POST'].includes(request.method)) return await openingBalanceReview(request,response);
    if(url.pathname==='/members/admission-fee'&&request.method==='POST')return await admissionFeeAction(request,response,session);
    if (url.pathname === '/reports/monthly-payables' && ['GET','POST'].includes(request.method)) return await monthlyPayables(request,response,url);
    if (url.pathname === '/reports/expenses/receipt' && request.method === 'GET') return await expenseReceiptPhoto(request,response,url);
    if (url.pathname === '/reports/expenses' && ['GET','POST'].includes(request.method)) return await expenseVouchers(request,response,url);
    if (url.pathname === '/reports/closing' && ['GET','POST'].includes(request.method)) return await closingOverview(request,response,url);
    if (url.pathname === '/reports/annual' && request.method === 'GET') return await annualAudit(request,response,url);
    if (url.pathname === '/reports/audit' && request.method === 'GET') {
      return await auditLog(request, response, url);
    }
    if (url.pathname === '/reports/cashbook' && ['GET', 'POST'].includes(request.method)) {
      return await cashbookReport(request, response, url);
    }
    if (url.pathname === '/reports/daily' && request.method === 'GET') {
      return await dailyReport(request, response, url);
    }
    if (url.pathname === '/collection' && request.method === 'GET') return await collectionDesk(request,response,url);
    if (url.pathname === '/collection/quick' && request.method === 'POST') return await quickCollection(request,response);
    if (url.pathname === '/members/savings' && ['GET', 'POST'].includes(request.method)) {
      return await memberSavings(request, response, url);
    }
    if (url.pathname === '/members/collection' && ['GET', 'POST'].includes(request.method)) {
      return await memberCollection(request, response, url);
    }
    if (url.pathname === '/members/assignment' && ['GET', 'POST'].includes(request.method)) {
      return await memberAssignment(request, response, url);
    }
    if (url.pathname === '/office/admin/member-management' && request.method==='GET') return redirect(response,'/members'+url.search);
    if (url.pathname === '/members' && ['GET', 'POST'].includes(request.method)) {
      return await members(request, response, url);
    }
    if (url.pathname==='/office/search' && request.method==='GET') return await officeSearch(request,response,url);
    if (url.pathname===adminDashboardPath && (request.method==='GET' || (request.method==='POST' && url.searchParams.get('view')==='settings'))) return await adminMaster(request,response,url);
    if (request.method === 'GET' && url.pathname === '/office') {
      const session = activeSession(request);
      if (!session) return redirect(response, '/login');
      const access = await officerAccess(session);
      if (!access) return redirect(response, '/login');
      if (session.temporary || access.temporary) return redirect(response, '/password/change');
      if (access.role==='admin') return redirect(response,adminDashboardPath);
      const date = localReportDate.format(new Date());
      const summary=await officeSummary(session,date);
      return send(response,200,officeDashboard(access.role,date,summary,session.accountId,
        access.canRegister && access.photoSync,access.sharedPc));
    }
    return send(response, 404, render('<p>পাতাটি পাওয়া যায়নি।</p>'));
  } catch (error) {
    const code = error.databaseCode || error.code;
    console.error('Request failed', request.method, typeof code === 'string' ? code : error.name);
    if (!response.headersSent && !response.destroyed) send(response, 503, render('<h1>পাতাটি এখন খোলা যাচ্ছে না</h1><p>একটু পরে আবার চেষ্টা করুন।</p><p><a href="/office">অফিসে ফিরুন</a></p>'));
    else if (!response.writableEnded) response.destroy();
  }
});

function assertUtf8Encoding(encoding) {
  if (String(encoding).trim().toUpperCase() !== 'UTF8')
    throw new Error('ডাটাবেজের encoding UTF8 নয় (' + encoding + ') — বাংলা খোঁজ ভুল হবে, তাই অ্যাপ বন্ধ থাকল। UTF8 ডাটাবেজ ব্যবহার করুন।');
  return true;
}
async function verifyDatabaseEncoding() {
  assertUtf8Encoding(await query('SHOW server_encoding;'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  databaseName(); // Fail at startup, never silently serve a default database.
  publicOrigin(); // Fail at startup, not silently in QR codes.
  verifyDatabaseEncoding()
    .then(() => server.listen(3100, '127.0.0.1'))
    .catch(error => { console.error(error.message); process.exit(1); });
}

export { pinSwitchPage, assertUtf8Encoding, phonePhotoPage, photoTransferDesktopPage, readProfilePhoto, officerSwitchPanel, acquireCheckSlot, releaseCheckSlot, bnNum, bnTaka, bnDay, bnDateTime, assignmentPage, memberPage, memberMissingGroups, photoTransferProgress, securityHeaders, adminMasterPage, loginPage, databaseName, tesseractUnavailable, settlementProfitCap, termDepositSettlementPage, officerPanel, cashbookPage, dashboardInsight, dailyReportPage, renderMemberDirectory, collectionDenialMessage, collectionChangeNote, monthlyChart, setupSequence, closingModuleFocus, collectionDeskPage, depositModuleFocus, expenseModuleFocus, expensePage, receiptAmountWords, loanScheduleRows, loanDirectory, loanModuleFocus, memberProfileFocus, profileRingPanel, moduleFocusPanel, officeDashboard, collectionPage, logoBytes, mobileWorkspaceNavigation, normalizedAmount, officeSessionHash, readForm, startPhotoTransfer, transferredPhoto, consumeTransferredPhoto, claimTransferredPhoto, loadPhotoTransfer, renderWorkspace, sectionNavigation, simpleNavigation, server, workspaceSecurityPolicy };
