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
 const effects={preclick:'b.remove()', changedPassage:"d.textContent='Replacement schedule update. '.repeat(60);d.style.maxHeight='none';b.remove()",unclip:"d.style.maxHeight='none';b.remove()",footer:"document.querySelector('footer').append(' Unrelated footer update. '.repeat(20));b.remove()",append:"d.append(' Newly supplied description details. '.repeat(12));d.style.maxHeight='none';b.remove()",button:"b.remove()",scroll:"d.scrollTop=40;b.remove()",contents:"d.style.maxHeight='none';b.remove()",clipped:"d.style.maxHeight='none';b.remove()",starved:"d.style.maxHeight='none';b.remove()",replacement:"d.replaceWith(d.cloneNode(true));document.querySelector('#description').style.maxHeight='none';b.remove()",route:"d.style.maxHeight='none';history.pushState({},'', '/item/2');b.remove()"};
 const disclosures=kind==='starved'?Array.from({length:16},(_,i)=>`<button aria-expanded="false">Menu ${i}</button>`).join(''):'';
 const label=kind==='more'?'More':kind==='details'?'View details':'Read more';
 const control=`<button id="expand" ${kind==='adjacent'||kind==='wrapped'?'':'aria-controls="description"'}>${label}</button>`;
 const html=`<!doctype html><style>body{font:16px/20px sans-serif}#description{max-height:40px;overflow:hidden;width:320px}#clip{height:40px;overflow:hidden}${kind==='contents'?'section{display:contents}':''}${kind==='clipped'?'#description{position:absolute;clip:rect(0,320px,40px,0)}':''}</style><main><h1>Synthetic item</h1><p>$100 Description and condition</p>${disclosures}<section><div id="description">${kind==='inner-scroll'?'<div id="clip">'+description+'</div>':description}</div>${kind==='wrapped'?'<div>'+control+'</div>':control}</section></main><footer>Unrelated footer</footer><script>document.querySelector('#expand').onclick=()=>{const d=document.querySelector('#description'),b=document.querySelector('#expand');${kind==='inner-scroll'?"document.querySelector('#clip').scrollTop=40;b.remove()":effects[kind]||effects.unclip}};</script>`;
 try{
  await page.route('**/*',r=>new URL(r.request().url()).hostname==='expansion.fixture.invalid'?r.fulfill({contentType:'text/html',body:html}):r.abort());await page.addInitScript(reader);await page.goto('https://expansion.fixture.invalid/item/1');
  await page.evaluate(()=>window.__brainExecute({cmd:'settle',capMs:1800}));
  const before=await page.evaluate(()=>window.__brainObserve());const control=before.elements.find(e=>e.name===label);assert.ok(control);
  if(kind==='preclick') await page.locator('#description').evaluate(d=>{d.style.maxHeight='none'});
  const result=await page.evaluate(c=>window.__brainExecute(c),{cmd:'click',id:control.id,guardMode:'TRAIN',expectedDocumentId:before.documentId,expectedUrl:before.url});assert.equal(result.ok,true);
  await page.evaluate(()=>window.__brainExecute({cmd:'settle',capMs:1000}));const after=await page.evaluate(()=>window.__brainObserve());
  if(kind!=='route')assert.equal(after.url,before.url);assert.equal(after.documentId,before.documentId);assert.equal(after.elements.some(e=>e.name===label),false);
  if(kind==='unclip')assert.equal(before.detailText,after.detailText,'clipping does not change sampled content');
  return verify(before,after,memory);
 }finally{await page.close();}
}
for(const [kind,expected]of [['unclip','VERIFIED'],['footer','FAILED'],['preclick','AMBIGUOUS'],['changedPassage','AMBIGUOUS'],['append','VERIFIED'],['button','FAILED'],['scroll','AMBIGUOUS'],['inner-scroll','AMBIGUOUS'],['contents','VERIFIED'],['clipped','AMBIGUOUS'],['starved','VERIFIED'],['replacement','AMBIGUOUS'],['route','AMBIGUOUS'],['more','VERIFIED'],['details','VERIFIED'],['adjacent','VERIFIED'],['wrapped','VERIFIED']])test('target-bound expansion: '+kind,async()=>{const result=await trial(kind);assert.equal(result.status,expected,JSON.stringify(result));});

test('browser-generated visible expansion completes a lesson and survives disk/JVM reload',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'visible-expansion-'));
 try{
  const first=await trial('unclip',directory);assert.equal(first.engine_verified,true,JSON.stringify(first));assert.equal(first.new_lessons,1);assert.equal(first.clicks,1);assert.equal(first.retained_after_reload,true);assert.equal(first.teacher_calls,0);
  const second=await trial('wrapped',directory);assert.equal(second.engine_verified,true,JSON.stringify(second));assert.equal(second.retained_before,true);assert.equal(second.new_lessons,0);assert.equal(second.clicks,1);assert.equal(second.retained_after_reload,true);assert.equal(second.teacher_calls,0);
 }finally{rmSync(directory,{recursive:true,force:true});}
});

async function bindingCase(run, markup) {
  const page = await browser.newPage({viewport:{width:412,height:915}});
  try {
    const prose = 'Synthetic description material for a bicycle with useful details. '.repeat(12);
    const fixture = '<style>#d{width:300px;line-height:20px;max-height:40px;overflow:hidden}</style>' +
      '<main><h1>Practice bicycle</h1><p>Price $500. Listing description</p>' + markup(prose) +
      '<button id="other">Miscellaneous</button></main><footer id="foot"></footer>';
    await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:fixture}));
    await page.addInitScript(reader);
    await page.goto('https://expansion.fixture.invalid/item/1');
    const observe = () => page.evaluate(()=>window.__brainObserve());
    const click = async (state, name) => {
      const id = state.elements.find(e=>e.name === name).id;
      const cmd = {cmd:'click',id,expectedDocumentId:state.documentId,expectedUrl:state.url};
      assert.equal((await page.evaluate(c=>window.__brainExecute(c),cmd)).ok,true);
      return state.textExpansion.targets.find(t=>t.control === id);
    };
    await run({page,observe,click});
  } finally { await page.close(); }
}
const buttonHtml = '<button id="more" aria-controls="d">Read more</button>';
test('binding survives removing an inline button from the measured prose', () =>
  bindingCase(async ({page,observe,click}) => {
    await page.evaluate(()=>{ document.querySelector('#more').onclick = e => {
      document.querySelector('#d').style.maxHeight='none'; e.currentTarget.remove();
    };});
    const pre = await click(await observe(),'Read more');
    const post = (await observe()).textExpansion.clicked;
    assert.equal(post.reason,'MEASURED');
    assert.equal(post.targetToken,pre.targetToken);
    assert.ok(post.visibleChars-pre.visibleChars > 40);
  }, prose=>'<div id="d">'+prose+buttonHtml+'</div>')
);
test('binding distinguishes successive clicks on the same control and expires after a different action', () =>
  bindingCase(async ({page,observe,click}) => {
    const initial = await click(await observe(),'Read more');
    const middle = await observe();
    assert.equal(middle.textExpansion.clicked.controlToken,initial.controlToken);
    const second = await click(middle,'Read more');
    assert.notEqual(second.controlToken,initial.controlToken);
    assert.equal((await observe()).textExpansion.clicked.controlToken,second.controlToken);
    const before = await observe();
    const value = await page.evaluate(s=>window.__brainExecute({cmd:'wait',ms:1,expectedDocumentId:s.documentId,expectedUrl:s.url}),before);
    assert.equal(value.ok,true);
    assert.equal((await observe()).textExpansion.clicked,null);
  }, prose=>'<p id="d">'+prose+'</p>'+buttonHtml)
);
test('binding rejects a footer descendant and a changed aria target', () =>
  bindingCase(async ({page,observe,click}) => {
    await page.evaluate(()=>{const p=document.createElement('p');p.id='extra';p.textContent='Unrelated footer text. '.repeat(8);document.querySelector('footer').append(p);document.querySelector('#more').setAttribute('aria-controls','extra');});
    let state = await observe();
    const wrong = state.textExpansion.targets.find(r=>r.control===state.elements.find(e=>e.name==='Read more').id);
    assert.notEqual(wrong?.reason,'MEASURED');
    await page.locator('#more').evaluate(b=>b.setAttribute('aria-controls','d'));
    state = await observe();
    await page.evaluate(()=>{ const b=document.querySelector('#more');b.setAttribute('aria-controls','extra');b.onclick=()=>document.querySelector('#d').style.maxHeight='none'; });
    await click(state,'Read more');
    assert.notEqual((await observe()).textExpansion.clicked?.reason,'MEASURED');
  }, prose=>'<p id="d">'+prose+'</p>'+buttonHtml)
);
test('binding cannot learn from an increase in target width alone', () =>
  bindingCase(async ({page,observe,click}) => {
    await page.locator('#more').evaluate(b=>b.onclick=()=>document.querySelector('#d').style.width='720px');
    const pre = await click(await observe(),'Read more');
    const post = (await observe()).textExpansion.clicked;
    assert.ok(post?.reason!=='MEASURED'||post.visibleChars-pre.visibleChars<=40);
  }, prose=>'<p id="d">'+prose+'</p>'+buttonHtml)
);
test('binding uses bounded geometry reads for a clipped description', () =>
  bindingCase(async ({page,observe}) => {
    await page.evaluate(()=>{window.geometryReads=0;for(const name of ['getClientRects','getBoundingClientRect']){
      const original=Range.prototype[name];Range.prototype[name]=function(){window.geometryReads++;return original.apply(this,arguments);};
    }});
    const state=await observe();assert.equal(state.textExpansion.targets[0].reason,'MEASURED');
    assert.ok(await page.evaluate(()=>window.geometryReads)<128);
  }, prose=>'<p id="d">'+prose+'</p>'+buttonHtml)
);
