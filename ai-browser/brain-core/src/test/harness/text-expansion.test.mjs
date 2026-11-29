import {createRequire} from 'node:module';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {delimiter, join} from 'node:path';
import assert from 'node:assert/strict';
import {test,before,after} from 'node:test';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const reader=readFileSync(new URL('../../../../app/src/main/assets/sitebrain/content.js',import.meta.url),'utf8');
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.CHROMIUM||undefined});});
after(async()=>{await browser?.close();});
function verify(before,after,memory){
 const root=process.env.FIXTURE_CORE_CHECKOUT;assert.ok(root);assert.ok(process.env.FIXTURE_CORE_CLASSPATH);
 const cp=process.env.FIXTURE_CORE_CLASSPATH+delimiter+join(root,'ai-browser/brain-core/build/classes/kotlin/lab');
 const result=spawnSync(process.env.JAVA_BIN||'/usr/lib/jvm/java-17-openjdk-amd64/bin/java',['-cp',cp,'com.appgate.brain.lab.TextExpansionProbeKt'],{input:JSON.stringify({before,after,...(memory?{memory}:{})}),encoding:'utf8',timeout:15000,maxBuffer:1048576});
 assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
}
async function trial(kind,memory){
 const page=await browser.newPage({viewport:{width:412,height:915}});
 const description=kind==='scroll'||kind==='inner-scroll'?'X<br><br>'+('Synthetic description with useful condition and delivery details. '.repeat(12)):'Synthetic description with useful condition and delivery details. '.repeat(12);
 const effects={unclip:"d.style.maxHeight='none';b.remove()",footer:"document.querySelector('footer').append(' Unrelated footer update. '.repeat(20));b.remove()",append:"d.append(' Newly supplied description details. '.repeat(12));d.style.maxHeight='none';b.remove()",button:"b.remove()",scroll:"d.scrollTop=40;b.remove()",contents:"d.style.maxHeight='none';b.remove()",clipped:"d.style.maxHeight='none';b.remove()",starved:"d.style.maxHeight='none';b.remove()",replacement:"d.replaceWith(d.cloneNode(true));document.querySelector('#description').style.maxHeight='none';b.remove()",route:"d.style.maxHeight='none';history.pushState({},'', '/item/2');b.remove()"};
 const disclosures=kind==='starved'?Array.from({length:16},(_,i)=>`<button aria-expanded="false">Menu ${i}</button>`).join(''):'';
 const label=kind==='more'?'More':kind==='details'?'View details':'Read more';
 const control=`<button id="expand" ${kind==='adjacent'||kind==='wrapped'?'':'aria-controls="description"'}>${label}</button>`;
 const html=`<!doctype html><style>body{font:16px/20px sans-serif}#description{max-height:40px;overflow:hidden;width:320px}#clip{height:40px;overflow:hidden}${kind==='contents'?'section{display:contents}':''}${kind==='clipped'?'#description{position:absolute;clip:rect(0,320px,40px,0)}':''}</style><main><h1>Synthetic item</h1><p>$100 Description and condition</p>${disclosures}<section><div id="description">${kind==='inner-scroll'?'<div id="clip">'+description+'</div>':description}</div>${kind==='wrapped'?'<div>'+control+'</div>':control}</section></main><footer>Unrelated footer</footer><script>document.querySelector('#expand').onclick=()=>{const d=document.querySelector('#description'),b=document.querySelector('#expand');${kind==='inner-scroll'?"document.querySelector('#clip').scrollTop=40;b.remove()":effects[kind]||effects.unclip}};</script>`;
 try{
  await page.route('**/*',r=>new URL(r.request().url()).hostname==='expansion.fixture.invalid'?r.fulfill({contentType:'text/html',body:html}):r.abort());await page.addInitScript(reader);await page.goto('https://expansion.fixture.invalid/item/1');
  const before=await page.evaluate(()=>window.__brainObserve());const control=before.elements.find(e=>e.name===label);assert.ok(control);
  const result=await page.evaluate(c=>window.__brainExecute(c),{cmd:'click',id:control.id,guardMode:'TRAIN',expectedDocumentId:before.documentId,expectedUrl:before.url});assert.equal(result.ok,true);
  await page.evaluate(()=>window.__brainExecute({cmd:'settle',capMs:1000}));const after=await page.evaluate(()=>window.__brainObserve());
  if(kind!=='route')assert.equal(after.url,before.url);assert.equal(after.documentId,before.documentId);assert.equal(after.elements.some(e=>e.name===label),false);
  if(kind==='unclip')assert.equal(before.detailText,after.detailText,'clipping does not change sampled content');
  return verify(before,after,memory);
 }finally{await page.close();}
}
for(const [kind,expected]of [['unclip','VERIFIED'],['footer','FAILED'],['append','VERIFIED'],['button','FAILED'],['scroll','AMBIGUOUS'],['inner-scroll','AMBIGUOUS'],['contents','VERIFIED'],['clipped','AMBIGUOUS'],['starved','VERIFIED'],['replacement','AMBIGUOUS'],['route','AMBIGUOUS'],['more','VERIFIED'],['details','VERIFIED'],['adjacent','VERIFIED'],['wrapped','VERIFIED']])test('target-bound expansion: '+kind,async()=>{const result=await trial(kind);assert.equal(result.status,expected,JSON.stringify(result));});

test('browser-generated visible expansion completes a lesson and survives disk/JVM reload',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'visible-expansion-'));
 try{
  const first=await trial('unclip',directory);assert.equal(first.engine_verified,true,JSON.stringify(first));assert.equal(first.new_lessons,1);assert.equal(first.clicks,1);assert.equal(first.retained_after_reload,true);assert.equal(first.teacher_calls,0);
  const second=await trial('wrapped',directory);assert.equal(second.engine_verified,true,JSON.stringify(second));assert.equal(second.retained_before,true);assert.equal(second.new_lessons,0);assert.equal(second.clicks,1);assert.equal(second.retained_after_reload,true);assert.equal(second.teacher_calls,0);
 }finally{rmSync(directory,{recursive:true,force:true});}
});
