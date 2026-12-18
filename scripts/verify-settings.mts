import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-settings-'));
const output = path.join(root, 'dist/settings-preview');
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(temp, 'preload.cjs'), `
const {contextBridge}=require('electron');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let current={base_url:'https://api.example.com/v1',model:'muse-preview',visible_models:['muse-preview'],embed_base_url:'https://api.example.com/v1',embed_model:'example-embed'};
let personal={about:'I build Electron apps on Windows, mostly in TypeScript.',respond:'Explain why before how, with a small example.',detail:'detailed',facts:[{id:'a',text:'I prefer TypeScript over JavaScript',at:''},{id:'b',text:'I am learning Rust',at:''}]};
let lessons=[{id:'l1',project:'d:\\\\work\\\\muse-agent',task:'run the tests',problem:'pytest -q failed (pytest is not recognized).',fix:'python -m pytest -q',source:'tool',at:'',count:2},{id:'l2',project:'d:\\\\work\\\\site',task:'make the header blue',problem:'The user said the result was wrong: "it should be the footer"',fix:'',source:'user',at:'',count:1}];
let boxState={state:'disconnected',tools:0},boxListener=()=>{};
let researchState={key_set:false,openalex_key_set:false,openalex_mailto:''},researchCalls=[];
const api={getConfig:async()=>({llm:{...current},sentinel:{mode:'auto'},memory:{enabled:false}}),
getProjectScope:async()=>({ok:true,project:null}),listProjects:async()=>[],listSessions:async()=>[],memoryStatus:async()=>({enabled:false}),
getSettings:async()=>({...current,embed_key_set:true,has_key:true}),
saveSettings:async patch=>{await pause(650);current={...current,...patch};return {ok:true,model:patch.model}},
selectModel:async model=>{if(!current.visible_models.includes(model))return {ok:false,error:'Not selected'};current.model=model;return {ok:true,...current}},
personalGet:async()=>({ok:true,personal}),personalUpdate:async p=>{personal={...personal,...Object.fromEntries(Object.entries(p).filter(([,v])=>v!==undefined))};return {ok:true,personal}},personalAdd:async text=>{const fact={id:String(Date.now()),text,at:''};personal={...personal,facts:[...personal.facts,fact]};return {ok:true,fact,personal}},personalRemove:async id=>{personal={...personal,facts:personal.facts.filter(f=>f.id!==id)};return {ok:true,personal}},lessonsList:async()=>({ok:true,lessons}),lessonsRemove:async id=>{lessons=lessons.filter(l=>l.id!==id);return {ok:true,lessons}},fetchModels:async o=>{await pause(300);if(/groq/.test(o&&o.base_url||''))return {ok:true,models:['openai/gpt-oss-120b','llama-3.3-70b-versatile'],preferred:'openai/gpt-oss-120b',provider:'Groq'};return {ok:true,models:['muse-preview','muse-reasoning']}},freeProviders:async()=>[{id:'gemini',label:'Google Gemini',base_url:'https://generativelanguage.googleapis.com/v1beta/openai',key_url:'https://aistudio.google.com/apikey',note:'Generous free tier, no card needed.'},{id:'groq',label:'Groq',base_url:'https://api.groq.com/openai/v1',key_url:'https://console.groq.com/keys',note:'Very fast open models, about 1,000 requests a day free.'}],mcpList:async()=>[],
boxStatus:async()=>boxState,onBoxStatus:cb=>{boxListener=cb;return()=>{}},
boxConnect:async()=>{boxState={state:'authorizing',tools:0};boxListener(boxState);await pause(350);boxState={state:'connected',tools:3};boxListener(boxState);return {ok:true,...boxState}},
boxDisconnect:async()=>{boxState={state:'disconnected',tools:0};boxListener(boxState);return {ok:true}},boxOpenDesktop:async()=>({ok:true}),boxCancel:async()=>({ok:true}),
researchStatus:async()=>({key_set:!!researchState.key_set,openalex_key_set:!!researchState.openalex_key_set,openalex_mailto:researchState.openalex_mailto||''}),
researchSave:async patch=>{researchCalls.push(patch);researchState={...researchState,key_set:!!patch.semantic_scholar_api_key,openalex_mailto:patch.openalex_mailto||''};return {ok:true,...researchState}}};
for(const name of ['onAgentEvent','onApprovalRequest','onApprovalResolved','onApprovalExpired','onSessionReset','onQuestion'])api[name]=()=>()=>{};
contextBridge.exposeInMainWorld('muse',api);
`);
fs.writeFileSync(path.join(temp, 'verify.cjs'), `
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=${JSON.stringify(root)},output=${JSON.stringify(output)},baseline=${process.argv.includes('--baseline')};
app.setPath('userData',path.join(__dirname,'profile'));
app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const pause=ms=>new Promise(r=>setTimeout(r,ms));const errors=[];let win;
app.whenReady().then(async()=>{try{
 win=new BrowserWindow({width:1280,height:820,useContentSize:true,show:false,webPreferences:{offscreen:true,preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 win.webContents.on('console-message',event=>{if(event.level==='error')errors.push(event.message)});
 win.webContents.on('did-fail-load',(_e,code,description)=>errors.push(description));
 const js=code=>win.webContents.executeJavaScript(code).catch(()=>{throw Error("page step failed: "+code.slice(0,140))});
 await win.loadFile(path.join(root,'app/renderer/index.html'));win.webContents.startPainting();
 await js("document.getElementById('splash')?.remove();setTimeout(()=>setAdvancedView(true),0);setAdvancedView(true);openSettings()");await pause(450);
 const shot=async name=>{await pause(200);fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage()).toPNG())};
 await shot(baseline?'before':'connection');
 if(!baseline){
  assert.equal(await js("document.getElementById('settings').getAttribute('aria-busy')"),'false');
  await js("document.getElementById('btn-fetch').click()");await pause(450);
  assert.equal(await js("document.querySelectorAll('#model-results-settings .model-picker-row').length"),2);
  assert.equal(await js("document.getElementById('model-list').hasAttribute('list')"),false,'Native datalist must be replaced');
  await js("document.getElementById('btn-model-options').click();document.querySelectorAll('#model-results-settings input[type=checkbox]')[1].click()");
  assert.equal(await js("document.getElementById('chat-models-summary').textContent"),'2 models visible in chat');await shot('model-library');
  await js("document.getElementById('model-list').value='muse-reasoning';document.getElementById('model-list').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('btn-save').click()");
  assert.equal(await js("document.getElementById('btn-save').disabled"),true);
  assert.equal(await js("document.getElementById('settings-close').disabled"),true);
  await shot('saving');await pause(700);
  assert.equal(await js('settingsOpen'),true,'Save confirmation should remain visible');
  assert.equal(await js("document.getElementById('btn-save').textContent"),'Saved');
  assert.equal(await js("document.getElementById('f-key').value"),'');
  await shot('saved');
  // free online services: a chip fills the endpoint, a pasted key picks a model
  assert.equal(await js("document.querySelectorAll('#free-chips .free-chip').length"),2,'free services are offered');
  await js("document.querySelector('.free-chip[data-id=groq]').click()");await pause(150);
  assert.equal(await js("document.getElementById('f-base').value"),'https://api.groq.com/openai/v1');
  assert.equal(await js("document.getElementById('f-key').value"),'','no other key is carried over');
  assert.match(await js("document.getElementById('free-hint').textContent"),/Get your free Groq key/);
  await js("const k=document.getElementById('f-key');k.value='example-key';k.dispatchEvent(new Event('input',{bubbles:true}));k.dispatchEvent(new Event('paste',{bubbles:true}))");await pause(700);
  assert.equal(await js("document.getElementById('model-list').value"),'openai/gpt-oss-120b','the suggested model is filled in');
  assert.match(await js("document.getElementById('models-status').textContent"),/Muse picked openai.gpt-oss-120b/);
  await js("document.getElementById('free-providers').scrollIntoView({block:'start'})");await shot('free-provider');
  await js("closeSettings();document.getElementById('chat-model-trigger').click()");await shot('chat-models');
  assert.equal(await js("document.querySelectorAll('#model-results-chat .model-picker-row').length"),2);
  await js("document.querySelector('#model-results-chat .model-picker-select').click()");await pause(100);
  assert.equal(await js("document.getElementById('chat-model-label').textContent"),'muse-preview');
  await js('openSettings()');await pause(100);
  await js("document.getElementById('tab-workspace').click()");await pause(250);
 // research keys: presence only, saved through the OS vault by the main process
 assert.equal(await js("!!document.getElementById('research-s2-key')"),true,'research key field exists');
 assert.match(await js("document.getElementById('research-key-state').textContent"),/free pools/i,'no key = free pools');
 await js("document.getElementById('research-s2-key').value='sk-test-123';document.getElementById('research-oa-mail').value='me@example.com';document.getElementById('btn-research-save').click()");
 await pause(400);
 assert.equal(await js("document.getElementById('research-s2-key').value"),'','the key never stays in the field');
 assert.match(await js("document.getElementById('research-key-state').textContent"),/saved securely/i,'key presence is reported');
 await shot('workspace');
 // Settings → You: what Muse knows about the user and how to answer
 await js("document.getElementById('tab-you').click()");await pause(400);await shot('you');
 assert.equal(await js("document.getElementById('you-about').value"),'I build Electron apps on Windows, mostly in TypeScript.');
 assert.equal(await js("document.querySelectorAll('#you-facts li').length"),2);
 assert.equal(await js("document.querySelector('.you-detail [aria-checked=true]').dataset.detail"),'detailed');
 await js("document.querySelectorAll('.you-fact-del')[1].click()");await pause(200);
 assert.equal(await js("document.querySelectorAll('#you-facts li').length"),1,'a fact can be deleted');
 await js("document.querySelector('.you-detail [data-detail=brief]').click()");await pause(200);
 assert.match(await js("document.getElementById('you-detail-hint').textContent"),/^Brief/);
 // lessons from mistakes: listed per project folder, and each can be deleted
 assert.equal(await js("document.querySelectorAll('#you-lessons li').length"),2);
 assert.match(await js("document.querySelector('#you-lessons .you-lesson-meta').textContent"),/muse-agent · while: run the tests/);
 await js("document.getElementById('you-lessons').scrollIntoView({block:'center'})");await pause(300);await shot('you-lessons');
 await js("document.querySelector('#you-lessons .you-fact-del').click()");await pause(200);
 assert.equal(await js("document.querySelectorAll('#you-lessons li').length"),1,'a lesson can be deleted');
 await js("document.getElementById('tab-workspace').click()");await pause(200);
 // every appearance button stays inside the panel, in Shiva and at narrow widths
 await js("setTheme('shiva');document.getElementById('theme-picker').scrollIntoView({block:'center'})");await pause(1500);await shot('workspace-shiva');
 assert.equal(await js("(()=>{const p=document.getElementById('theme-picker').getBoundingClientRect();return [...document.querySelectorAll('#theme-picker button')].every(b=>{const r=b.getBoundingClientRect();return r.left>=p.left-1&&r.right<=p.right+1})&&document.getElementById('theme-picker').scrollWidth<=document.getElementById('theme-picker').clientWidth+1})()"),true,'Appearance buttons fit in Shiva');
 win.setContentSize(760,600);await pause(400);await js("document.getElementById('theme-picker').scrollIntoView({block:'center'})");await shot('workspace-shiva-compact');
 assert.equal(await js("(()=>{const p=document.getElementById('theme-picker').getBoundingClientRect();return [...document.querySelectorAll('#theme-picker button')].every(b=>{const r=b.getBoundingClientRect();return r.left>=p.left-1&&r.right<=p.right+1})&&document.getElementById('theme-picker').scrollWidth<=document.getElementById('theme-picker').clientWidth+1})()"),true,'Appearance buttons fit in a compact window');
 win.setContentSize(1280,820);await js("setTheme('instrument')");await pause(1200);
  assert.equal(await js("document.getElementById('btn-save').hidden"),true,'Workspace applies immediately');
  await js("document.getElementById('tab-mcp').click()");await shot('box-settings');
  await js("document.getElementById('box-settings-connect').click()");await pause(450);
  await js("closeSettings();document.getElementById('box-toolbar-open').click()");await shot('box-connected');
  assert.equal(await js("document.getElementById('box-panel-status').textContent"),'Connected');
  assert.equal(await js("document.getElementById('box-panel-open').disabled"),false);
  await js("handleAgentEvent({type:'tool_call',id:'box-example',name:'mcp__box__shell',args:{command:'example task'}});setTheme('light')");await shot('box-light');
  win.setContentSize(375,700);await pause(150);await shot('box-narrow');
  assert.equal(await js("document.getElementById('box-panel').getBoundingClientRect().right<=innerWidth"),true);
  await js("document.getElementById('box-panel-close').click();setTheme('dark');openSettings()");win.setContentSize(1280,820);await pause(150);
  await js("document.getElementById('tab-connection').click();document.getElementById('connection-advanced').open=true;document.getElementById('f-embed-key').scrollIntoView({block:'center'})");await shot('advanced');
  assert.equal(await js("document.getElementById('embed-key-state').textContent"),'Key saved');
  assert.ok(await js("document.getElementById('f-embed-key').placeholder.includes('saved key')"));
  await js("closeSettings();openSettings()");await pause(100);
  assert.equal(await js("document.getElementById('embed-key-state').textContent"),'Key saved','Saved key indicator must survive reopening');
  assert.equal(await js("document.getElementById('f-embed-key').value"),'','Saved key must not be sent to the renderer');
  await js("setTheme('light')");await shot('light');
  win.setContentSize(760,600);await pause(150);await shot('compact');
  assert.equal(await js("document.getElementById('btn-save').getBoundingClientRect().bottom<=innerHeight"),true);
  assert.equal(await js("document.getElementById('settings').scrollWidth<=document.getElementById('settings').clientWidth"),true,'Settings should not scroll horizontally');
  win.setContentSize(375,700);await pause(150);await shot('narrow');
  assert.equal(await js("document.getElementById('btn-save').getBoundingClientRect().bottom<=innerHeight"),true,'Narrow window actions should remain visible');
  assert.equal(await js("document.getElementById('settings').scrollWidth<=document.getElementById('settings').clientWidth"),true,'Narrow settings should not overflow');
  await js("closeSettings();document.getElementById('chat-model-trigger').click()");await shot('narrow-models');
  assert.equal(await js("document.getElementById('model-menu-chat').getBoundingClientRect().right<=innerWidth"),true);
  assert.equal(await js("document.getElementById('model-menu-chat').getBoundingClientRect().top>=0"),true);
  // Claude: Use Claude fills the connection and shows its options card.
  await js("document.body.click();openSettings()");win.setContentSize(1280,820);await pause(450);
  assert.equal(await js("document.getElementById('claude-options').hidden"),true,'Claude card stays hidden for other providers');
  await js("document.getElementById('btn-use-claude').click()");await pause(150);
  assert.equal(await js("document.getElementById('f-base').value"),'https://api.anthropic.com/v1');
  assert.equal(await js("document.getElementById('claude-options').hidden"),false);
  await js("document.getElementById('claude-options').scrollIntoView({block:'start'})");await shot('claude');
  win.setContentSize(375,700);await pause(150);
  await js("document.getElementById('f-claude-effort').scrollIntoView({block:'start'})");await shot('claude-narrow');
  assert.equal(await js("document.getElementById('settings').scrollWidth<=document.getElementById('settings').clientWidth"),true,'Claude card should not overflow');
 }
 assert.deepEqual(errors,[],'Renderer console/load errors');console.log('PASS: native Settings preview '+output);win.destroy();app.exit(0);
}catch(error){console.error(error);if(win)win.destroy();app.exit(1)}});
setTimeout(()=>{console.error("verify timed out; errors:",errors);app.exit(1)},75000).unref();
`);
try {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  // MUSE_VERIFY_ELECTRON_ARGS adds Chromium switches (e.g. --no-sandbox) on hosts that need them.
  const extra = String(process.env.MUSE_VERIFY_ELECTRON_ARGS || '').split(/\s+/).filter(Boolean);
  const result = spawnSync(require('electron'), [...extra, path.join(temp, 'verify.cjs')], { cwd: root, env, stdio: 'inherit', timeout: 90000, windowsHide: true });
  if (result.error || result.status !== 0) throw result.error || new Error(`Settings verification failed (exit ${result.status})`);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
