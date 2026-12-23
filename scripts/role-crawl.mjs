// Role crawler: signs in as admin, manager and credit officer and opens every
// sidebar / phone-menu link at 1366px and 360px, then checks the content and
// header links exposed by those pages. Reports HTTP status, page errors,
// horizontal overflow and duplicate menu links; screenshots go to
// VIDYANIDHI_CRAWL_OUT (default /tmp/crawl).
// Usage: createdb vidyanidhi_test_crawl && VIDYANIDHI_CRAWL_DB=vidyanidhi_test_crawl node scripts/role-crawl.mjs
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
const db=process.env.VIDYANIDHI_CRAWL_DB||'';
if(!/^vidyanidhi_test_[a-z0-9_]+$/.test(db)) throw Error('Set VIDYANIDHI_CRAWL_DB to an empty vidyanidhi_test_* database');
const sql=input=>execFileSync('psql',['-X','-w','-Atq','-v','ON_ERROR_STOP=1','-d',db],{input,encoding:'utf8'}).trim();
const dir=new URL('../db/migrations/',import.meta.url);
for (const f of readdirSync(dir).filter(f=>/^\d{3}_.+\.sql$/.test(f)).sort()) sql(readFileSync(new URL(f,dir),'utf8'));
const password='crawl-pass-123456';
const salt=randomBytes(16);
const hash='scrypt$32768$8$3$'+salt.toString('hex')+'$'+scryptSync(password,salt,64,{N:32768,r:8,p:3,maxmem:64*1024*1024}).toString('hex');
sql(`INSERT INTO vidyanidhi.societies(name) VALUES ('বিদ্যানিধি পরীক্ষা');
INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required,display_name) VALUES
 (1,'admin@example.test','${hash}','admin',true,false,'অ্যাডমিন'),
 (1,'manager@example.test','${hash}','manager',true,false,'ম্যানেজার'),
 (1,'officer@example.test','${hash}','credit_officer',true,false,'ক্রেডিট অফিসার');
UPDATE vidyanidhi.staff_accounts SET supervising_manager_id=2 WHERE id=3;`);
try { sql(`INSERT INTO vidyanidhi.members(society_id,member_number,full_name) SELECT 1,'M-'||n,'সদস্য '||n FROM generate_series(1,6) n;
INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) SELECT 1,id,3 FROM vidyanidhi.members;`); } catch(e){ console.log('seed skipped:',String(e.stderr||e).split('\n')[0]); }
// Browser cookies use __Host- and Secure, so the local crawl needs real TLS.
const tlsDir=mkdtempSync(join(tmpdir(),'vn-crawl-tls-'));
const keyPath=join(tlsDir,'key.pem'), certPath=join(tlsDir,'cert.pem');
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
  '-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1',
  '-keyout',keyPath,'-out',certPath],{stdio:'ignore'});
const app=spawn(process.execPath,['--input-type=module','-e',
  'import {server} from "./server.mjs"; import {createServer} from "node:https"; import {readFileSync} from "node:fs"; const tls=createServer({key:readFileSync(process.env.CRAWL_TLS_KEY),cert:readFileSync(process.env.CRAWL_TLS_CERT)},server.listeners("request")[0]); tls.listen(0,"127.0.0.1",()=>console.log(tls.address().port));'],
  {cwd:new URL('../',import.meta.url),env:{...process.env,VIDYANIDHI_DB_NAME:db,CRAWL_TLS_KEY:keyPath,CRAWL_TLS_CERT:certPath},stdio:['ignore','pipe','pipe']});
let serverErr=''; app.stderr.on('data',d=>serverErr+=d);
const port=Number((await once(app.stdout,'data'))[0]); const origin='https://127.0.0.1:'+port;
const browser=await chromium.launch({executablePath:process.env.VIDYANIDHI_CHROME});
const out=process.env.VIDYANIDHI_CRAWL_OUT||'/tmp/crawl'; mkdirSync(out,{recursive:true});
const report=[];
async function collectContentLinks(page, links) {
  const source=new URL(page.url());
  const destinations=await page.locator('main a[href^="/"], header a[href^="/"]').evaluateAll(anchors=>
    anchors.filter(anchor=>!anchor.closest('.session-notice,.idle-lock'))
      .map(anchor=>({href:anchor.getAttribute('href').split('#')[0],text:anchor.textContent.trim().replace(/\s+/g,' ')})));
  for(const {href,text} of destinations){
    if(!href||href.startsWith('//')||/logout|signout/.test(href)||links.has(href))continue;
    links.set(href,{source:source.pathname+source.search,text});
  }
}
for (const [role,email] of [['admin','admin@example.test'],['manager','manager@example.test'],['credit_officer','officer@example.test']]) {
  for (const [label,viewport] of [['pc',{width:1366,height:820}],['phone',{width:360,height:780}]]) {
    const ctx=await browser.newContext({ignoreHTTPSErrors:true,viewport,isMobile:label==='phone',hasTouch:label==='phone'});
    const page=await ctx.newPage();
    const errors=[]; page.on('pageerror',e=>errors.push('pageerror '+e.message)); page.on('console',m=>{ if(m.type()==='error') errors.push('console '+m.text()); });
    await page.goto(origin+'/login');
    await page.fill('input[name=email]',email); await page.fill('input[name=password]',password);
    const expected=role==='admin'?'/office/admin-dashboard':'/office';
    try {
      await Promise.all([page.waitForURL(url=>url.pathname===expected,{timeout:15000}),page.click('form[action^="/login"] button[type=submit]')]);
    } catch(error) {
      report.push({role,label,landing:page.url(),linkCount:0,error:'Login did not reach '+expected});
      await ctx.close();
      continue;
    }
    await page.waitForLoadState('domcontentloaded');
    const landing=page.url();
    const links=await page.evaluate(()=>[...document.querySelectorAll('nav a[href^="/"], .sidebar a[href^="/"], .mobile-dock a[href^="/"], details.mobile-more a[href^="/"]')]
      .map(a=>({href:a.getAttribute('href'),text:a.textContent.trim().replace(/\s+/g,' '),nav:(a.closest('nav')?.getAttribute('aria-label')||a.closest('[class]')?.className||'').slice(0,40)})));
    const hrefs=[...new Set(links.map(l=>l.href.split('#')[0]))].filter(h=>!/logout|signout/.test(h));
    const contentLinks=new Map();
    await collectContentLinks(page,contentLinks);

    const dupes={}; for(const l of links){ const k=l.nav+'|'+l.href; dupes[k]=(dupes[k]||0)+1; }
    const dup=Object.entries(dupes).filter(([,n])=>n>1).map(([k,n])=>k+' x'+n);
    report.push({role,label,landing,linkCount:hrefs.length,dup,links:links.map(l=>l.nav+' :: '+l.text+' -> '+l.href)});
    for (const href of hrefs) {
      if(new URL(href,origin).searchParams.has('download')){
        const resp=await ctx.request.get(origin+href).catch(()=>null);
        report.push({role,label,href,status:resp?.status(),final:resp?.url().replace(origin,''),errors:[]});
        await resp?.dispose();
        continue;
      }
      errors.length=0;
      const resp=await page.goto(origin+href).catch(e=>null);
      await page.waitForTimeout(350);
      const m=await page.evaluate(()=>{ const w=innerWidth; const wide=[...document.querySelectorAll('body *')].filter(e=>{const r=e.getBoundingClientRect(); const cs=getComputedStyle(e); return r.width>0&&r.right>w+2&&cs.position!=='fixed'&&!e.closest('[style*="overflow"],.table-scroll,.directory-frame,table,pre')}).slice(0,3).map(e=>e.tagName+'.'+(e.className||'').toString().split(' ')[0]+':'+Math.round(e.getBoundingClientRect().right));
        return {overflow:document.documentElement.scrollWidth>innerWidth+1, sw:document.documentElement.scrollWidth, wide, title:document.querySelector('h1')?.textContent.trim().slice(0,50)||'', alert:document.querySelector('[role=alert]')?.textContent.trim().slice(0,90)||''}; });
      const name=role+'-'+label+href.replace(/[^a-z0-9]+/gi,'_')+'.png';
      await page.screenshot({path:out+'/'+name,fullPage:false});
      report.push({role,label,href,status:resp?.status(),final:page.url().replace(origin,''),...m,errors:[...errors]});
      if(resp?.status()===200 && !page.url().includes('/login'))await collectContentLinks(page,contentLinks);
    }
    for(const [href,source] of contentLinks){
      if(hrefs.includes(href))continue;
      const resp=await ctx.request.get(origin+href).catch(()=>null);
      report.push({role,label,href,...source,status:resp?.status(),final:resp?.url().replace(origin,''),errors:[]});
      await resp?.dispose();
    }
    await ctx.close();
  }
}
await browser.close(); app.kill();
rmSync(tlsDir,{recursive:true,force:true});
writeFileSync(out+'/report.json',JSON.stringify(report,null,1)); writeFileSync(out+'/server.log',serverErr);
const problems=report.filter(x=>(x.linkCount===0)||(x.dup&&x.dup.length)||(x.href&&(x.status!==200||x.final?.startsWith('/login')||x.overflow||x.errors.length)));
for (const p of problems) console.log('PROBLEM',JSON.stringify(p).slice(0,300));
console.log(problems.length?problems.length+' problem(s)':'OK: no problems', '-', report.length, 'entries');
process.exitCode=problems.length?1:0;
