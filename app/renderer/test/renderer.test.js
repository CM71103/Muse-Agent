'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../renderer.js'),'utf8');
class Node {
  get childNodes(){return this.children;} get firstChild(){return this.children[0]||null;}
  constructor(tag='div'){this.tagName=tag;this.children=[];this.style={};this.listeners={};this.value='';this._text='';this.disabled=false;this.hidden=false;this.classes=new Set();this.classList={add:(x)=>this.classes.add(x),remove:(x)=>this.classes.delete(x),contains:(x)=>this.classes.has(x),toggle:(x,on)=>{const v=on===undefined?!this.classes.has(x):on;v?this.classes.add(x):this.classes.delete(x);return v;}};const self=this;Object.defineProperty(this,'textContent',{get(){return self.children.length?self.children.map(c=>String(c.textContent??'')).join(''):self._text;},set(v){self._text=String(v);self.children=[];},configurable:true});}
  append(...n){for(const x of n){this.children.push(x);if(typeof x==='object')x.parent=this;}}
  prepend(n){this.children.unshift(n);n.parent=this;}
  replaceChildren(...n){this.children=[];this.append(...n);}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);}
  get firstElementChild(){return this.children[0];}
  addEventListener(k,fn){(this.listeners[k]??=[]).push(fn);}
  setAttribute(k,v){this[k]=v;}
  removeAttribute(k){delete this[k];}
  focus(){this.doc.activeElement=this;}
  click(){for(const fn of this.listeners.click||[])fn({target:this});}
  querySelector(){return this.children.find(n=>n.tagName==='button');}
  querySelectorAll(){return this.descendants();}
  descendants(){const out=[];const walk=(n)=>{for(const c of n.children||[]){out.push(c);walk(c);}};walk(this);return out;}
}
function setup(overrides={}) {
  const nodes=new Map();const document={activeElement:null,createElement:tag=>{const n=new Node(tag);n.doc=document;return n;},createElementNS:(ns,tag)=>{const n=new Node(tag);n.doc=document;n.namespaceURI=ns;return n;},createTextNode:text=>({textContent:text}),getElementById:id=>{if(!nodes.has(id)){const n=document.createElement('div');n.id=id;nodes.set(id,n);}return nodes.get(id);}};
  document.body=document.createElement('body');
  document.createDocumentFragment=()=>document.createElement('fragment');
  document.querySelectorAll=(sel)=>document.body.querySelectorAll(sel);
  let event, approval, resolved, designOptions, projectChange;const designEvents=[];const muse={onAgentEvent:cb=>event=cb,onApprovalRequest:cb=>approval=cb,onApprovalResolved:cb=>resolved=cb,onProjectChange:cb=>projectChange=cb,onSessionReset:()=>{},onQuestion:()=>()=>{},onApprovalExpired:()=>()=>{},cancel:async()=>({ok:true}),answerQuestion:async()=>({ok:true}),getConfig:async()=>({llm:{model:'test'},hands:{enabled:false},sentinel:{mode:'ask'}}),memoryStatus:async()=>({enabled:false}),listSessions:async()=>[],reset:async()=>({ok:true}),...overrides};
  const visualMessageListeners=[];const window={muse,MuseDesign:{create:options=>{designOptions=options;return{busyChanged(){},setBusy:value=>designEvents.push({type:'busy',value}),agentEvent:value=>designEvents.push({type:value.type,name:value.name})};}},addEventListener:(name,fn)=>{if(name==='message')visualMessageListeners.push(fn);},confirm:()=>true,visualMessageListeners};
  const c=vm.createContext({document,window,console,setTimeout:()=>{},setInterval:()=>1,clearInterval:()=>{},navigator:{clipboard:{writeText:async()=>{}}},Blob,URL});
  // Match real HTML script order: shared global scope must not redeclare names.
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../lib/i18n.js'),'utf8'),c);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../lib/subagent-cards.js'),'utf8'),c);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../lib/settings-panel.js'),'utf8'),c);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../lib/activity-cards.js'),'utf8'),c);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../lib/model-picker.js'),'utf8'),c);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../lib/box-panel.js'),'utf8'),c);
  vm.runInContext(source,c);
  return {c,muse,nodes,event:ev=>event(ev),approval:req=>approval(req),resolved:result=>resolved(result),projectChange:()=>projectChange,designOptions:()=>designOptions,designEvents,run:s=>vm.runInContext(s,c)};
}
test('visual artifacts render as full-width interactive content, not a framed mini-browser',async()=>{
 const t=setup({visualRead:async()=>({ok:true,html:'<!doctype html><html><head></head><body><main><button>Next step</button></main></body></html>'})});
 t.run("addVisualPageChip({path:'gateway-flow.html',report:'1 figure · 1 flow',check:'passed'})");
 await new Promise(resolve=>setImmediate(resolve));
 const artifact=t.nodes.get('transcript').children.at(-1);
 assert.equal(artifact.tagName,'section');assert.equal(artifact.className,'sysnote action-chip visual-page');
 const iframe=artifact.descendants().find(n=>n.tagName==='iframe');assert.ok(iframe);
 assert.equal(iframe.sandbox,'allow-scripts');assert.equal(iframe.scrolling,'no');assert.equal(iframe.srcdoc,undefined);
 assert.match(iframe.src,/^blob:/);assert.match(iframe.title,/Interactive visual artifact/);
 assert.ok(artifact.descendants().some(n=>n.textContent==='folder'));
 assert.equal(artifact.descendants().some(n=>n.textContent==='open'||n.textContent==='shrink'),false);
 const listeners=t.c.window.visualMessageListeners;
 assert.ok(listeners?.length);
 iframe.contentWindow={};
 listeners[0]({source:iframe.contentWindow,data:{type:'muse-visual-height',height:840}});
 assert.equal(iframe.style.height,'840px');
 listeners[0]({source:{},data:{type:'muse-visual-height',height:1200}});
 assert.equal(iframe.style.height,'840px','another frame cannot resize the artifact');
});

test('send rejection clears busy, thinking and disabled controls',async()=>{const t=setup({send:async()=>{throw Error('offline');}});await t.run("input.value='hello'; submit()");assert.equal(t.run('busy'),false);assert.equal(t.run('thinkingEl'),null);assert.equal(t.nodes.get('send').disabled,false);assert.equal(t.run('transcriptMessages[0].text'),'hello');});
test('task status explains thinking, response writing and tool use accessibly',()=>{const t=setup();t.run('showThinking(true)');let status=t.nodes.get('transcript').children.at(-1);assert.equal(status.role,'status');assert.equal(status['aria-live'],'polite');assert.equal(status.children[0].textContent,'Thinking…');t.event({type:'delta',text:'Hello'});assert.equal(status.children[0].textContent,'Writing response…');t.event({type:'tool_call',name:'read_file',id:'tool-1',args:{}});assert.equal(status.children[0].textContent,'Using read file…');t.event({type:'done'});assert.equal(t.run('thinkingEl'),null);});
test('design studio receives agent phases and busy transitions for live progress',()=>{const t=setup();t.run('setBusy(true)');t.event({type:'tool_call',name:'run_command',id:'tool-1',args:{}});t.event({type:'tool_result',name:'run_command',id:'tool-1',result:{ok:true}});t.event({type:'done'});assert.deepEqual(t.designEvents.map(event=>event.type),['busy','tool_call','tool_result','done','busy']);assert.equal(t.designEvents[1].name,'run_command');assert.equal(t.designEvents[0].value,true);assert.equal(t.designEvents.at(-1).value,false);});
test('mobile sessions drawer opens and closes with matching accessible state',()=>{const t=setup();t.run("window.matchMedia=()=>({matches:true,addEventListener(){}})");const body=t.c.document.body;assert.equal(body.classList.contains('mobile-history-open'),false);t.nodes.get('btn-history').click();assert.equal(body.classList.contains('mobile-history-open'),true);assert.equal(t.nodes.get('btn-history')['aria-expanded'],'true');t.nodes.get('history-backdrop').click();assert.equal(body.classList.contains('mobile-history-open'),false);assert.equal(t.nodes.get('btn-history')['aria-expanded'],'false');});
test('private-read notice is concise, non-alarming and does not repeat the local path',()=>{const t=setup();t.event({type:'info',text:'sentinel: private data read (C:\\Users\\person\\Desktop\\Project\\DESIGN.md); egress now limited to allowlist'});const note=t.nodes.get('transcript').children.at(-1);assert.equal(note.className,'sysnote sentinel');assert.equal(note.role,'status');assert.match(note.textContent,/Network access is limited to approved hosts/);assert.doesNotMatch(note.textContent,/C:\\Users/);});
test('a streaming reply is formatted as it arrives, not shown as one run-on line',()=>{const t=setup();t.event({type:'delta',text:'Steps:\n\n1. Edit the file\n2. Run '});t.event({type:'delta',text:'it\n\n```python\nfrom fastapi import FastAPI\n'});t.run('flushStreamingRender()');const body=t.nodes.get('transcript').children.at(-1).children[1];const tags=body.children.map(c=>c.tagName);assert.ok(tags.includes('ol'),'the numbered list is a list while streaming');assert.ok(body.children.some(c=>c.className==='codeblock'),'an open code block already shows as code');assert.doesNotMatch(body.textContent,/```/,'no raw fence marks');});
test('streamed assistant text appears immediately and is replaced by the formatted final message',async()=>{const t=setup();t.event({type:'delta',text:'Fast '});t.event({type:'delta',text:'answer'});t.run('flushStreamingRender()');let draft=t.nodes.get('transcript').children.at(-1);assert.equal(draft.className,'msg assistant streaming-draft');assert.equal(draft.children[1].textContent,'Fast answer');t.event({type:'message',text:'Fast answer'});assert.equal(t.nodes.get('transcript').children.at(-1).className,'msg assistant');assert.equal(t.run('transcriptMessages.at(-1).text'),'Fast answer');});
test('project scope changes from Design Studio refresh the main project label and path',async()=>{let folder='D:\\Projects\\First';const t=setup({getProjectScope:async()=>({ok:true,project:folder,projectId:'project-1'}),listProjects:async()=>[]});await new Promise(resolve=>setImmediate(resolve));assert.equal(t.nodes.get('btn-project').textContent,'First');folder='D:\\Projects\\Second';t.projectChange()();await new Promise(resolve=>setImmediate(resolve));assert.equal(t.nodes.get('btn-project').textContent,'Second');assert.equal(t.nodes.get('project-path').value,folder);});
test('activity steps are named in plain words',()=>{const t=setup();const say=(n,a)=>t.run(`stepPhrase(${JSON.stringify(n)},${JSON.stringify(a)})`);assert.equal(say('read_file',{path:'src/config.ts'}),'Read config.ts');assert.equal(say('shell',{command:'npm test'}),'Ran npm test');assert.equal(say('web_fetch',{url:'https://example.com/a'}),'Opened example.com');assert.equal(say('mcp__srv__list_tables',{}),'Used list tables');});
test('approval cards explain well-known commands and make no guess for others',()=>{const t=setup();const ex=c=>t.run(`explainCommand(${JSON.stringify(c)})`);assert.match(ex('npm run test'),/Runs the project's tests/);assert.match(ex('cd app && npm install'),/Installs packages/);assert.match(ex('git push origin main'),/Uploads your commits/);assert.match(ex('Remove-Item -Recurse build'),/Deletes files/);assert.equal(ex('frobnicate --all'),'');});
test('a shell approval offers Allow for this session only when main says it can be remembered',async()=>{const calls=[];const t=setup({respondApproval:async(id,ok,remember)=>{calls.push([id,ok,remember]);return{ok:true,remembered:remember};}});t.approval({id:'a',tool:'shell',args:{command:'npm test'},canRemember:true});assert.equal(t.nodes.get('btn-allow-session').hidden,false);assert.match(t.nodes.get('approval-description').textContent,/Runs the project's tests/);await t.run('answerApproval(true,true)');assert.deepEqual(calls[0],['a',true,true]);t.approval({id:'b',tool:'shell',args:{command:'rm -rf x'},canRemember:false});assert.equal(t.nodes.get('btn-allow-session').hidden,true);});
test('a known error shows the button that fixes it',()=>{const t=setup();t.run("reportError(new Error('No API key. Set MUSE_LLM_API_KEY or llm.api_key in config.toml'))");const note=t.nodes.get('transcript').children.at(-1);assert.match(note.textContent,/did not accept your API key/);const row=note.children.find(c=>c.className==='sysnote-actions');assert.ok(row,'actions row');assert.equal(row.children[0].textContent,'Open model settings');});
test('simple view is the default and Show advanced tools is remembered',()=>{const saved=[];const t=setup({setLayout:async p=>{saved.push(p);return{ok:true};}});assert.equal(t.c.document.body.classList.contains('simple-view'),true);t.nodes.get('btn-advanced').click();assert.equal(t.c.document.body.classList.contains('simple-view'),false);assert.equal(t.nodes.get('advanced-label').textContent,'Hide advanced tools');assert.equal(saved.at(-1).advanced,true);});
test('rate-limit failure is actionable and is not duplicated between event and send result',async()=>{const error='LLM HTTP 429: {"error":{"message":"rate limiting: inference request per min rate reached","code":3021}}';let t;t=setup({send:async()=>{t.event({type:'error',text:error});return{ok:false,error};}});await t.run("input.value='guided brief'; submit()");let notes=t.nodes.get('transcript').children.filter(node=>String(node.className||'').includes('sysnote'));assert.equal(notes.length,1);assert.match(notes[0].textContent,/request limit \(HTTP 429\)/);assert.match(notes[0].textContent,/Wait briefly or switch models/);const late=setup({send:async()=>({ok:false,error})});await late.run("input.value='guided brief'; submit()");late.event({type:'error',text:error});notes=late.nodes.get('transcript').children.filter(node=>String(node.className||'').includes('sysnote'));assert.equal(notes.length,1,'a late duplicate event should be suppressed too');});
test('empty response token limit is explained without exposing provider internals',()=>{const t=setup();t.run("reportError(new Error('The model returned no text after using its 1024-token response limit. LENGTH_NO_OUTPUT'))");const note=t.nodes.get('transcript').children.at(-1);assert.match(note.textContent,/used its response limit without returning an answer/);assert.doesNotMatch(note.textContent,/LENGTH_NO_OUTPUT|1024-token/);});
test('guided build accepts the send immediately while the app response is still pending',async()=>{let finishSend,sent='';const t=setup({send:text=>{sent=text;return new Promise(resolve=>finishSend=resolve);}});const options=t.designOptions();assert.equal(options.submitBrief('complete guided brief'),true);assert.equal(sent,'complete guided brief');assert.equal(t.run('busy'),true);assert.equal(options.submitBrief('duplicate guided brief'),false);finishSend({ok:true,text:'done'});await new Promise(resolve=>setImmediate(resolve));assert.equal(t.run('busy'),false);});

const connectionSettings={base_url:'https://models.example/v1',model:'original',has_key:true,embed_key_set:true};
function editSetting(t,id,value){t.nodes.get(id).value=value;for(const fn of t.nodes.get(id).listeners.input||[])fn();}
const saveConnection=t=>t.nodes.get('btn-save').listeners.click[0]();

test('embedding key is visibly saved after saving, reopening, and a fresh renderer without resending it',async()=>{
 let stored=false;const patches=[];const bridge={getSettings:async()=>({...connectionSettings,embed_base_url:'https://embed.fixture/v1',embed_key_set:stored}),
 saveSettings:async patch=>{patches.push(patch);if(patch.embed_api_key)stored=true;return {ok:true,model:patch.model};}};
 const t=setup(bridge);await t.run('openSettings()');assert.equal(t.nodes.get('embed-key-state').textContent,'Using chat key');
 editSetting(t,'f-embed-key','synthetic-embedding-key');assert.equal(t.nodes.get('embed-key-state').textContent,'Not saved yet');
 assert.match(t.nodes.get('embed-key-hint').textContent,/Click Save connection/);await saveConnection(t);
 assert.equal(patches[0].embed_api_key,'synthetic-embedding-key');assert.equal(t.nodes.get('f-embed-key').value,'');
 assert.equal(t.nodes.get('embed-key-state').textContent,'Key saved');assert.match(t.nodes.get('f-embed-key').placeholder,/saved key/);
 assert.equal(t.nodes.get('btn-embed-eye').disabled,true);
 t.run('closeSettings()');await t.run('openSettings()');assert.equal(t.nodes.get('embed-key-state').textContent,'Key saved');
 assert.match(t.nodes.get('embed-key-hint').textContent,/do not need to enter it again/);
 editSetting(t,'model-list','another-model');await saveConnection(t);assert.equal(Object.hasOwn(patches[1],'embed_api_key'),false);
 const fresh=setup(bridge);await fresh.run('openSettings()');assert.equal(fresh.nodes.get('embed-key-state').textContent,'Key saved');
 assert.equal(fresh.nodes.get('f-embed-key').value,'');assert.doesNotMatch(fresh.nodes.get('embed-key-hint').textContent,/synthetic-embedding-key/);
});

test('with no embeddings URL the built-in model needs no key',async()=>{
 const t=setup({getSettings:async()=>({...connectionSettings,embed_base_url:'',embed_key_set:false})});
 await t.run('openSettings()');assert.equal(t.nodes.get('embed-key-state').textContent,'Not needed');
 assert.match(t.nodes.get('embed-key-hint').textContent,/built-in model/);assert.match(t.nodes.get('embed-key-summary').textContent,/free, no key/);
 editSetting(t,'f-embed-base','https://embed.fixture/v1');assert.equal(t.nodes.get('embed-key-state').textContent,'Using chat key');
});

test('failed embedding-key save is never shown as stored and retains the entry for retry',async()=>{
 const t=setup({getSettings:async()=>({...connectionSettings,embed_key_set:false}),saveSettings:async()=>({ok:false,error:'Could not store key'})});
 await t.run('openSettings()');editSetting(t,'f-embed-key','unsaved-synthetic-key');await saveConnection(t);
 assert.equal(t.nodes.get('embed-key-state').textContent,'Not saved yet');assert.equal(t.nodes.get('f-embed-key').value,'unsaved-synthetic-key');
 assert.equal(t.nodes.get('btn-embed-eye').disabled,false);assert.match(t.nodes.get('settings-err').textContent,/Could not store key/);
});

test('connection save is single-flight, keeps progress visible and clears typed keys after success',async()=>{
 let release,calls=0,patch;const t=setup({getSettings:async()=>connectionSettings,saveSettings:value=>{calls++;patch=value;return new Promise(resolve=>release=resolve);}});
 await t.run('openSettings()');assert.equal(t.nodes.get('btn-save').disabled,true);
 editSetting(t,'model-list','new-model');editSetting(t,'f-key','typed-secret');
 const pending=saveConnection(t);await saveConnection(t);assert.equal(calls,1);
 assert.equal(t.nodes.get('btn-save').textContent,'Saving…');assert.equal(t.nodes.get('settings-close').disabled,true);
 t.run('closeSettings()');assert.equal(t.run('settingsOpen'),true);
 assert.equal(Object.hasOwn(patch,'embed_api_key'),false,'blank embedding key preserves the stored credential');
 release({ok:true,model:'new-model'});await pending;
 assert.equal(t.run('settingsOpen'),true);assert.equal(t.nodes.get('btn-save').textContent,'Saved');
 assert.equal(t.nodes.get('btn-save').disabled,true);assert.equal(t.nodes.get('settings-close').disabled,false);
 assert.equal(t.nodes.get('f-key').value,'');assert.doesNotMatch(t.nodes.get('settings-model-preview').textContent,/typed-secret/);
 assert.equal(t.nodes.get('settings-endpoint-preview').textContent,'models.example');
});

test('failed connection saves preserve edits and allow retry',async()=>{
 let calls=0;const t=setup({getSettings:async()=>connectionSettings,saveSettings:async()=>{calls++;if(calls===1)throw Error('Disk unavailable');return {ok:true,model:'next'};}});
 await t.run('openSettings()');editSetting(t,'model-list','next');await saveConnection(t);
 assert.match(t.nodes.get('settings-err').textContent,/Disk unavailable/);assert.equal(t.nodes.get('btn-save').disabled,false);
 assert.equal(t.nodes.get('model-list').value,'next');assert.equal(t.nodes.get('btn-save').textContent,'Try again');
 await saveConnection(t);assert.equal(calls,2);assert.equal(t.nodes.get('btn-save').textContent,'Saved');
});

test('connection form validates before IPC and tab actions match immediate workspace preferences',async()=>{
 let calls=0;const t=setup({getSettings:async()=>connectionSettings,saveSettings:async()=>{calls++;return {ok:true};}});
 await t.run('openSettings()');editSetting(t,'f-base','invalid');await saveConnection(t);
 assert.equal(calls,0);assert.match(t.nodes.get('settings-err').textContent,/valid endpoint/);
 assert.equal(t.nodes.get('settings-close').disabled,false);
 editSetting(t,'f-base','https://models.example/v1');editSetting(t,'model-list','');await saveConnection(t);
 assert.equal(calls,0);assert.match(t.nodes.get('settings-err').textContent,/enter a model/);
 t.nodes.get('tab-workspace').click();assert.equal(t.nodes.get('btn-save').hidden,true);
 t.nodes.get('tab-connection').click();assert.equal(t.nodes.get('btn-save').hidden,false);
});

test('settings model library is exempt from the backdrop visibility mask',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
 assert.match(html,/body\.settings-open > #model-menu-settings\s*\{visibility:visible\}/);
 assert.match(html,/<section id="model-menu-settings" class="model-picker-menu"/);
});

test('model discovery supplies selectable choices without marking a connection as saved or tested',async()=>{
 const t=setup({getSettings:async()=>connectionSettings,fetchModels:async()=>({ok:true,models:['fast','reasoning']})});
 await t.run('openSettings()');await t.nodes.get('btn-fetch').listeners.click[0]();
 assert.match(t.nodes.get('models-status').textContent,/2 models found/);
 t.nodes.get('model-results-settings').children[1].children[0].click();assert.equal(t.nodes.get('model-list').value,'reasoning');
 assert.equal(t.nodes.get('connection-state').textContent,'Unsaved changes');assert.equal(t.nodes.get('btn-save').disabled,false);
});

test('late model discovery cannot replace choices after an endpoint edit or unlock an active save',async()=>{
 let fetchDone,saveDone;const t=setup({getSettings:async()=>connectionSettings,
 fetchModels:()=>new Promise(resolve=>fetchDone=resolve),saveSettings:()=>new Promise(resolve=>saveDone=resolve)});
 await t.run('openSettings()');const fetching=t.nodes.get('btn-fetch').listeners.click[0]();
 editSetting(t,'f-base','https://other.example/v1');editSetting(t,'model-list','new');
 const saving=saveConnection(t);fetchDone({ok:true,models:['old-endpoint-model']});await fetching;
 assert.doesNotMatch(t.nodes.get('model-results-settings')?.textContent||'',/old-endpoint-model/);assert.equal(t.nodes.get('btn-fetch').disabled,true);
 assert.equal(t.nodes.get('btn-save').disabled,true);saveDone({ok:true,model:'new'});await saving;
 assert.equal(t.nodes.get('btn-fetch').disabled,false);
});

test('settings shortlist checkboxes save chat visibility and survive reopening without a native datalist',async()=>{
 let saved={...connectionSettings,visible_models:['original']};let patch;
 const t=setup({getSettings:async()=>saved,fetchModels:async()=>({ok:true,models:['original','fast']}),
 saveSettings:async value=>{patch=value;saved={...saved,...value};return {ok:true,model:value.model};}});
 await t.run('openSettings()');await t.nodes.get('btn-fetch').listeners.click[0]();
 const check=t.nodes.get('model-results-settings').children[1].children[1].children[0];check.checked=true;check.listeners.change[0]();
 assert.equal(t.nodes.get('btn-save').disabled,false);await saveConnection(t);
 assert.deepEqual(Array.from(patch.visible_models),['original','fast']);assert.equal(t.nodes.get('chat-model-label').textContent,'original');
 t.run('closeSettings()');t.nodes.get('chat-model-trigger').click();
 assert.equal(t.nodes.get('model-results-chat').children.length,2);
 await t.run('openSettings()');assert.equal(t.nodes.get('chat-models-summary').textContent,'2 models visible in chat');
 assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'../index.html'),'utf8'),/<datalist|list="models-dl"/);
});

test('chat picker switches a saved model once without losing the typed message and retains the old model on failure',async()=>{
 let release,calls=0;const t=setup({getConfig:async()=>({llm:{model:'one',visible_models:['one','two']},sentinel:{mode:'ask'}}),
 selectModel:()=>{calls++;return new Promise(resolve=>release=resolve);}});
 await t.run('refreshStatus()');t.nodes.get('input').value='Keep my draft';t.nodes.get('chat-model-trigger').click();
 const choose=t.nodes.get('model-results-chat').children[1].children[0];const pending=choose.listeners.click[0]();await choose.listeners.click[0]();
 assert.equal(calls,1);assert.equal(t.nodes.get('send').disabled,true);assert.equal(t.nodes.get('chat-model-label').textContent,'one');
 release({ok:false,error:'Could not save model'});await pending;
 assert.equal(t.nodes.get('chat-model-label').textContent,'one');assert.match(t.nodes.get('chat-model-error').textContent,/Could not save/);
 assert.equal(t.nodes.get('send').disabled,false);
 const retry=t.nodes.get('model-results-chat').children[1].children[0].listeners.click[0]();release({ok:true,model:'two'});await retry;
 assert.equal(t.nodes.get('chat-model-label').textContent,'two');assert.equal(t.nodes.get('tag-model').textContent,'two');
 assert.equal(t.nodes.get('input').value,'Keep my draft');assert.equal(t.nodes.get('model-menu-chat').hidden,true);
});

test('chat picker respects empty lists, search, and active agent work',async()=>{
 const t=setup();t.run("modelUI.sync({model:'active-hidden',visible_models:[]})");t.nodes.get('chat-model-trigger').click();
 assert.match(t.nodes.get('model-results-chat').textContent,/Choose models in Settings/);
 t.run("modelUI.sync({model:'one',visible_models:['one','another']})");t.nodes.get('model-close-chat').click();t.nodes.get('chat-model-trigger').click();
 editSetting(t,'model-search-chat','another');assert.equal(t.nodes.get('model-results-chat').children.length,1);
 assert.match(t.nodes.get('model-results-chat').textContent,/another/);
 t.run('setBusy(true)');assert.equal(t.nodes.get('chat-model-trigger').disabled,true);assert.equal(t.nodes.get('model-menu-chat').hidden,true);
});

test('an outdated status refresh cannot undo a newer chat model selection',async()=>{
 const t=setup({selectModel:async()=>({ok:true,model:'two'})});
 await t.run('refreshStatus()');t.run("modelUI.sync({model:'one',visible_models:['one','two']})");
 let release;t.muse.getConfig=()=>new Promise(resolve=>release=resolve);const stale=t.run('refreshStatus()');
 t.nodes.get('chat-model-trigger').click();await t.nodes.get('model-results-chat').children[1].children[0].listeners.click[0]();
 release({llm:{model:'one',visible_models:['one','two']},sentinel:{mode:'ask'}});await stale;
 assert.equal(t.nodes.get('chat-model-label').textContent,'two');assert.equal(t.nodes.get('tag-model').textContent,'two');
});

test('changing the endpoint clears the draft shortlist without changing saved chat choices',async()=>{
 const t=setup({getSettings:async()=>({...connectionSettings,visible_models:['one','two']})});
 await t.run('openSettings()');editSetting(t,'f-base','https://new-provider.example/v1');
 assert.equal(t.nodes.get('chat-models-summary').textContent,'No models selected for chat');
 assert.equal(t.run('modelUI.draftModels().length'),0);assert.equal(t.nodes.get('btn-save').disabled,false);
});

test('subagents have separate cards and child completion never finishes the parent',()=>{
 const t=setup();t.run('setBusy(true)');
 for(const id of ['one','two'])t.event({type:'subagent_start',subagent:true,subagentId:id,task:'Review '+id});
 t.event({type:'message',subagent:true,subagentId:'one',text:'Child reply'});
 t.event({type:'done',subagent:true,subagentId:'one'});
 assert.equal(t.run('busy'),true);assert.equal(t.run('transcriptMessages.length'),0);
 const cards=t.nodes.get('transcript').children.filter(n=>n.className==='subagent-card');
 assert.equal(cards.length,2);assert.match(cards[0].textContent,/Subagent 1.*Review one.*Child reply/);
 assert.doesNotMatch(cards[1].textContent,/Child reply/);assert.equal(t.nodes.get('subagent-count').textContent,'2 running');
 for(let i=0;i<45;i++)t.event({type:'info',subagent:true,subagentId:'one',text:'progress '+i});
 assert.equal(cards[0].descendants().find(n=>n.className==='subagent-log').children.length,40);
 t.event({type:'subagent_done',subagent:true,subagentId:'one',result:'Review complete',turns:2});
 t.event({type:'subagent_done',subagent:true,subagentId:'two',cancelled:true});
 assert.equal(cards[0]['data-state'],'completed');assert.equal(cards[1]['data-state'],'cancelled');
 assert.match(cards[0].textContent,/Review complete/);assert.equal(t.nodes.get('subagent-count').textContent,'Ready');
 assert.equal(t.run('busy'),true);t.event({type:'done'});assert.equal(t.run('busy'),false);
});

test('subagent errors and approvals identify the child without clearing parent activity',()=>{
 const t=setup();t.run('setBusy(true)');t.event({type:'subagent_start',subagentId:'x',task:'Inspect files'});
 t.approval({id:'a',tool:'shell',args:{},subagent:true,subagentId:'x'});
 assert.equal(t.nodes.get('approval-title').textContent,'Subagent 1 needs approval');
 t.event({type:'subagent_done',subagentId:'x',error:'Provider unavailable'});
 const card=t.nodes.get('transcript').children.find(n=>n.className==='subagent-card');
 assert.equal(card['data-state'],'failed');assert.match(card.textContent,/Provider unavailable/);assert.equal(t.run('busy'),true);
});

test('project form validates names, keeps failures visible, and supports cancel',async()=>{
 let calls=0;const t=setup({createProject:async()=>{calls++;return {ok:false,error:'Please retry'};}});
 t.nodes.get('btn-create-project').click();assert.equal(t.nodes.get('project-create').hidden,false);
 const submit=()=>t.nodes.get('project-create').listeners.submit[0]({preventDefault(){}});
 await submit();assert.equal(calls,0);assert.match(t.nodes.get('project-create-error').textContent,/Enter a project name/);
 t.nodes.get('project-name').value='Design';await submit();assert.equal(calls,1);
 assert.equal(t.nodes.get('project-create').hidden,false);assert.equal(t.nodes.get('project-name').value,'Design');
 assert.equal(t.nodes.get('project-create-error').textContent,'Please retry');assert.equal(t.nodes.get('btn-project-create-save').disabled,false);
 t.nodes.get('btn-project-create-cancel').click();assert.equal(t.nodes.get('project-create').hidden,true);
 assert.equal(t.nodes.get('btn-create-project')['aria-expanded'],'false');
});

test('project form creates once while pending and opens the resulting project',async()=>{
 let release,calls=0,selected;const t=setup({createProject:name=>{calls++;assert.equal(name,'Design');return new Promise(resolve=>release=resolve);},
 selectProject:async id=>{selected=id;return {ok:true,name:'Design'};},getProjectScope:async()=>({ok:true,project:null,projectId:selected}),
 listProjects:async()=>[{id:'new',name:'Design'}]});
 t.nodes.get('btn-create-project').click();t.nodes.get('project-name').value=' Design ';
 const submit=()=>t.nodes.get('project-create').listeners.submit[0]({preventDefault(){}});
 const pending=submit();await submit();assert.equal(calls,1);assert.equal(t.nodes.get('btn-project-create-save').disabled,true);
 release({ok:true,record:{id:'new'}});await pending;
 assert.equal(selected,'new');assert.equal(t.nodes.get('project-create').hidden,true);assert.equal(t.nodes.get('project-name').value,'');
 assert.equal(t.nodes.get('btn-project-create-save').disabled,false);
});
test('failed load retains transcript; busy load never invokes backend',async()=>{let calls=0;const t=setup({loadSession:async()=>{calls++;return {ok:false,error:'missing'};}});t.run("addMsg('user','keep')");await t.run("loadSession({id:'x'})");assert.equal(t.run('transcriptMessages[0].text'),'keep');t.run('busy=true');await t.run("loadSession({id:'x'})");assert.equal(calls,1);});
test('load buffers synchronous replay and swaps transcript only on success',async()=>{let t;t=setup({loadSession:async()=>{t.event({type:'restored_user',text:'restored'});assert.equal(t.run('transcriptMessages[0].text'),'old');return {ok:true,title:'Saved'};}});t.run("addMsg('user','old')");await t.run("loadSession({id:'saved'})");assert.equal(t.run('transcriptMessages.length'),1);assert.equal(t.run('transcriptMessages[0].text'),'restored');assert.equal(t.run('activeSessionId'),'saved');});
test('failed approval response retains request and visible approval',async()=>{const t=setup({respondApproval:async()=>({ok:false,error:'retry'})});t.approval({id:'a',tool:'shell',args:{}});await t.run('answerApproval(true)');assert.equal(t.run('currentApproval.id'),'a');assert.equal(t.nodes.get('approval').classList.contains('active'),true);assert.equal(t.nodes.get('btn-deny').disabled,false);});

test('mode-change approval resolution clears matching card without finishing the turn',()=>{
 const t=setup();t.run('setBusy(true)');t.approval({id:'a',tool:'shell',args:{}});
 t.resolved({id:'a',decision:'allow',reason:'mode_changed'});
 assert.equal(t.run('currentApproval'),null);assert.equal(t.nodes.get('approval').classList.contains('active'),false);
 assert.equal(t.nodes.get('composer').style.display,'flex');assert.equal(t.run('busy'),true);
 assert.equal(t.nodes.get('send').disabled,true);assert.match(t.nodes.get('transcript').textContent,/approved by the current policy/);
 assert.doesNotMatch(t.nodes.get('transcript').textContent,/timed out|denied automatically/);
});

test('resolution for another approval leaves the visible request untouched',()=>{
 const t=setup();t.run('setBusy(true)');t.approval({id:'current',tool:'shell',args:{}});
 t.resolved({id:'older',decision:'deny',reason:'mode_changed'});
 assert.equal(t.run('currentApproval.id'),'current');assert.equal(t.nodes.get('approval').classList.contains('active'),true);assert.equal(t.run('busy'),true);
 t.resolved({id:'current',decision:'deny',reason:'mode_changed'});
 assert.equal(t.run('currentApproval'),null);assert.equal(t.run('busy'),true);
 assert.match(t.nodes.get('transcript').textContent,/blocked by the current policy/);
});

test('concurrent mode resolution suppresses stale approval-response errors',async()=>{
 let release;const t=setup({respondApproval:()=>new Promise(resolve=>{release=resolve;})});
 t.approval({id:'a',tool:'shell',args:{}});const response=t.run('answerApproval(true)');
 t.resolved({id:'a',decision:'allow',reason:'mode_changed'});release({ok:false,error:'stale approval'});await response;
 assert.equal(t.run('currentApproval'),null);assert.doesNotMatch(t.nodes.get('transcript').textContent,/stale approval/);
});

const signedRequest={id:'a',tool:'shell',args:{command:'npm test'},
 scope:{kind:'device',label:'This device',detail:'runs in .'},
 exit:[{when:'allow',then:'Runs once with exactly these arguments; the output returns to the agent.'},
       {when:'deny',then:'Nothing runs and the agent is told the request was denied.'},
       {when:'timeout',then:'No answer for 1 hour → denied automatically.'},
       {when:'drift',then:'Target or permission mode changes before it starts → refused, no run.'}],
 digest:'abc123def456'+'0'.repeat(52),short:'abc123def456',keyFingerprint:'9f2c1a7b'};

test('approval card states scope, exit conditions and the signed record before the decision',()=>{
 const t=setup();t.approval({id:'a',tool:'shell',args:{command:'npm test'},record:{...signedRequest}});
 assert.equal(t.nodes.get('approval-facts').hidden,false);
 assert.equal(t.nodes.get('approval-scope').textContent,'This device — runs in .');
 assert.match(t.nodes.get('approval-exit-allow').textContent,/Runs once with exactly these arguments/);
 assert.match(t.nodes.get('approval-exit-deny').textContent,/Nothing runs/);
 assert.match(t.nodes.get('approval-exit-timeout').textContent,/1 hour/);
 assert.equal(t.nodes.get('approval-record').hidden,false);
 assert.equal(t.nodes.get('approval-record-id').textContent,'abc123def456');
 assert.match(t.nodes.get('approval-record-note').textContent,/signed by this install · key 9f2c1a7b/);
});

test('approval without a record hides the facts instead of showing placeholders',()=>{
 const t=setup();t.approval({id:'b',tool:'shell',args:{}});
 assert.equal(t.nodes.get('approval-facts').hidden,true);
 assert.equal(t.nodes.get('approval-record').hidden,true);
});

test('answered approval leaves an inspectable signed record in the transcript',async()=>{
 const digest='a'.repeat(64);
 const receipt={type:'approval',id:'a',decision:'allow',decidedBy:'user',decidedAt:'2026-11-27T10:00:00.000Z',
   tool:'shell',action:'npm test',scope:{label:'This device',detail:'runs in .'},requestDigest:digest,sig:'f'.repeat(64),keyFingerprint:'9f2c1a7b'};
 let asked=null;
 const t=setup({respondApproval:async()=>({ok:true,receipt}),
   inspectApproval:async d=>{asked=d;return {ok:true,receipt,valid:true};}});
 t.approval({id:'a',tool:'shell',args:{}});
 await t.run('answerApproval(true)');
 const note=t.nodes.get('transcript').children.find(n=>String(n.className||'').startsWith('record-note'));
 assert.ok(note);assert.match(note.textContent,/approved by you · record aaaaaaaaaaaa/);
 const inspect=note.children.find(n=>n.className==='record-inspect');await inspect.listeners.click[0]();
 assert.equal(asked,digest);assert.equal(inspect['aria-expanded'],'true');
 assert.match(note.textContent,/Decided byyou/);assert.match(note.textContent,/Signaturevalid · key 9f2c1a7b/);
});

test('tampered approval record is reported as not valid',async()=>{
 const receipt={type:'approval',id:'a',decision:'deny',decidedBy:'timeout',decidedAt:'2026-11-27T10:00:00.000Z',
   tool:'shell',scope:{label:'This device',detail:'runs in .'},requestDigest:'b'.repeat(64),sig:'f'.repeat(64),keyFingerprint:'9f2c1a7b'};
 const t=setup({inspectApproval:async()=>({ok:true,receipt,valid:false})});
 t.approval({id:'a',tool:'shell',args:{}});t.resolved({id:'a',decision:'deny',reason:'mode_changed',receipt});
 const note=t.nodes.get('transcript').children.find(n=>String(n.className||'').startsWith('record-note'));
 const inspect=note.children.find(n=>n.className==='record-inspect');await inspect.listeners.click[0]();
 assert.match(note.textContent,/NOT valid/);
 const bad=note.children.find(n=>n.className==='record-detail').children.find(r=>String(r.className||'').includes('bad'));
 assert.ok(bad);
});

function modeHandler({failWrite=false,configFile}={}) {
 const main=fs.readFileSync(path.join(__dirname,'../../main/index.js'),'utf8');
 const match=main.match(/ipcMain\.handle\('sentinel:setMode', async \(e, mode\) => \{([\s\S]*?)\n\}\);/);
 assert.ok(match);const steps=[],messages=[],writes=[],pendingApprovals=new Map();
 const sentinel={setMode:mode=>{steps.push('mode:'+mode);return true;},decide:request=>({decision:request.decision})};
 const context={requireTrusted:()=>{},loadConfig:()=>({sentinel:{mode:'ask'},_configFile:configFile}),agent:{sentinel},pendingApprovals,
  require:()=>({writeSections:(_cfg,file)=>{steps.push('persist');writes.push(file);if(failWrite)throw Error('write failed');}}),ensureConfigFile:()=>'',send:(channel,payload)=>messages.push({channel,payload})};
 const handle=vm.runInNewContext(`(async(e,mode)=>{${match[1]}})`,context);
 return {handle,pendingApprovals,steps,messages,writes};
}

test('persisted mode changes release allowed and denied approvals while retaining asks',async()=>{
 const t=modeHandler();const answers=[];
 for(const decision of ['allow','deny','ask'])t.pendingApprovals.set(decision,{request:{decision},resolve:answer=>answers.push([decision,answer])});
 assert.equal((await t.handle({},'auto')).ok,true);
 assert.deepEqual(t.steps,['persist','mode:auto']);assert.deepEqual(answers,[['allow',true],['deny',false]]);
 assert.deepEqual([...t.pendingApprovals.keys()],['ask']);
 const resolved=t.messages.filter(message=>message.channel==='approval-resolved');
 assert.equal(resolved.length,2);assert.equal(resolved[0].payload.reason,'mode_changed');
});

test('failed mode persistence and invalid mode leave live permissions and approvals unchanged',async()=>{
 const t=modeHandler({failWrite:true});let settled=false;t.pendingApprovals.set('a',{request:{decision:'allow'},resolve:()=>{settled=true;}});
 await assert.rejects(()=>t.handle({},'auto'),/write failed/);assert.equal(settled,false);assert.deepEqual(t.steps,['persist']);assert.equal(t.pendingApprovals.size,1);
 const invalid=modeHandler();assert.equal((await invalid.handle({},'unknown')).ok,false);assert.deepEqual(invalid.steps,[]);
});

test('mode updates persist to the config actually loaded by this app',async()=>{
 const t=modeHandler({configFile:'fixture/selected-config.toml'});
 await t.handle({},'auto');assert.deepEqual(t.writes,['fixture/selected-config.toml']);
});

test('Auto status shows approval-free commands instead of the static Ask label',async()=>{
 const t=setup({getConfig:async()=>({llm:{model:'test'},sentinel:{mode:'auto'}})});
 await t.run('refreshStatus()');
 assert.equal(t.nodes.get('stat-permissions').textContent,'Auto');
 assert.match(t.nodes.get('mode-safety-note').textContent,/works without asking/);
 assert.doesNotMatch(t.nodes.get('mode-toggle').title,/shell still asks/);
});
test('memory health export reports errors; adaptive flags are status, not switches',async()=>{const t=setup({memoryExport:async()=>({ok:false,error:'export fail'})});t.run("renderHealth({}); renderFlagToggles({flags:{adaptive_ranking:true,adaptive_budget:true,query_clustering:true}})");const rows=t.nodes.get('mem-rows');assert.equal(rows.children.length,1,'health and switches share one Health and tools section');const adv=rows.children[0];assert.equal(adv.children[0].textContent,'Health and tools');const health=adv.children[1].children[0];const flags=adv.children[2].children[0];assert.deepEqual(flags.children.slice(1).map(c=>c.textContent),['Adaptive ranking: on','Adaptive budget: on','Query clustering: on']);assert.ok(flags.children.every(c=>!(c.listeners&&c.listeners.click)),'always-on flags offer nothing to click');const actions=health.children.at(-1);await actions.children[0].listeners.click[0]();assert.equal(t.nodes.get('mem-status').textContent,'export fail');});
test('command search and session-only preferences remain local',()=>{const t=setup();

t.nodes.get('palette-query').value='export';t.run('renderCommands()');assert.equal(t.nodes.get('palette-results').children.length,1);assert.match(t.nodes.get('palette-results').children[0].textContent,/Export/);assert.doesNotMatch(source,/localStorage|sessionStorage|indexedDB/);});
test('new session clears transcript and resets session state',async()=>{let resetCalls=0;const t=setup({send:async()=>{t.event({type:'message',text:'reply'});return {ok:true,text:'reply',turns:1};},reset:async()=>{resetCalls++;return {ok:true};},listSessions:async()=>[{id:'a',title:'old',turns:2}]});t.run("input.value='hi'; submit()");await new Promise(r=>setImmediate(r));assert.equal(t.run('transcriptMessages.length'),2);t.nodes.get('btn-new').click();await new Promise(r=>setImmediate(r));assert.equal(resetCalls,1);assert.equal(t.run('transcriptMessages.length'),0);assert.equal(t.run('activeSessionId'),null);});

test('new project session keeps root; leaving clears root and conversation',async()=>{
 let root='D:\\ChosenProject',resets=0;
 const t=setup({getProjectScope:async()=>({ok:true,project:root}),setProjectScope:async p=>{root=p;return {ok:true,project:p};},reset:async()=>{resets++;return {ok:true};}});
 await t.run('refreshProject()');assert.equal(t.nodes.get('btn-leave-project').hidden,false);
 t.run("addMsg('user','project message')");await t.run('newSession()');
 assert.equal(root,'D:\\ChosenProject');assert.equal(t.run('transcriptMessages.length'),0);
 t.run("addMsg('user','another project message')");await t.run('leaveProject()');
 assert.equal(root,null);assert.equal(resets,2);assert.equal(t.run('transcriptMessages.length'),0);assert.equal(t.nodes.get('btn-leave-project').hidden,true);
});
test('right panel can reopen from header after collapse',()=>{const t=setup();t.nodes.get('wb-close').click();assert.equal(t.nodes.get('workbench').classList.contains('collapsed'),true);assert.equal(t.nodes.get('btn-workbench-toggle')['aria-expanded'],'false');t.nodes.get('btn-workbench-toggle').click();assert.equal(t.nodes.get('workbench').classList.contains('collapsed'),false);assert.equal(t.nodes.get('btn-workbench-toggle')['aria-expanded'],'true');});

test('execution card pairs call and result into one row with status and duration',async()=>{
 const t=setup();
 t.event({type:'tool_call',id:'c1',name:'shell',args:{cmd:'ls'}});
 t.event({type:'tool_result',id:'c1',name:'shell',result:{ok:true,stdout:'x'}});
 const transcript=t.nodes.get('transcript');
 const cards=transcript.children.filter(n=>String(n.className||'').includes('tool-row'));
 assert.equal(cards.length,1,'call and result must merge into one card');
 const dot=cards[0].descendants().find(n=>String(n.className||'').includes('tr-dot'));
 assert.ok(dot,'card has a status dot');
 assert.ok([...dot.classes].includes('ok'),'dot shows ok');
 const dur=cards[0].descendants().find(n=>String(n.className||'').includes('tr-dur'));
 assert.match(dur.textContent,/s$/,'duration text present');
 assert.equal(t.run('openCards.size'),0,'pairing map drained');
});

test('command cards unwrap output, preserve literal text, and keep user expansion on completion',()=>{
 const t=setup();const command='powershell.exe -Command "Write-Output fixture"';
 t.event({type:'tool_call',id:'literal',name:'shell',args:{command,timeout_s:60}});
 const card=t.nodes.get('transcript').children.find(n=>String(n.className).includes('activity-card'));
 assert.match(card.textContent,/Run command/);assert.match(card.textContent,/PowerShell/);
 const details=card.children[0];details.open=false;
 t.event({type:'tool_result',id:'literal',name:'shell',result:{ok:true,output:'<script>fixture</script>\nactual output'}});
 assert.equal(details.open,false,'Result respects the user collapsing the card');
 const output=card.descendants().find(n=>n.className==='activity-output');
 assert.match(output.textContent,/<script>fixture<\/script>\nactual output/);
 assert.doesNotMatch(output.textContent,/"ok"|"output"/);assert.equal(card['data-state'],'completed');
 assert.equal(output.descendants().filter(n=>n.tagName==='script').length,0);
});

test('failed tool cards retain a visible failure label and never call it a permission denial',()=>{
 const t=setup();t.event({type:'tool_call',id:'failed',name:'shell',args:{command:'test'}});
 t.event({type:'tool_result',id:'failed',name:'shell',result:{ok:false,output:'Process exited with error'}});
 const card=t.nodes.get('transcript').children.find(n=>String(n.className).includes('activity-card'));
 assert.equal(card['data-state'],'failed');assert.match(card.textContent,/Failed/);assert.match(card.textContent,/Process exited with error/);
 assert.equal(card.classList.contains('denied'),false);
});

test('large command output expands fully and copy retains the complete output',async()=>{
 let copied;const t=setup();t.c.navigator.clipboard.writeText=async text=>{copied=text;};const output='x'.repeat(15000)+' tail';
 t.event({type:'tool_result',name:'shell',result:{ok:true,output}});
 const card=t.nodes.get('transcript').children.find(n=>String(n.className).includes('activity-card'));
 const pre=card.descendants().find(n=>n.className==='activity-code');assert.equal(pre.textContent.length,12000);
 const copy=card.descendants().find(n=>n.className==='activity-copy');await copy.listeners.click[0]();assert.equal(copied,output);
 card.descendants().find(n=>n.className==='activity-expand').click();assert.equal(pre.textContent,output);
});

test('permission panel separates exact command from raw request and retains one-time decisions',async()=>{
 let decision;const t=setup({respondApproval:async(id,allow)=>{decision={id,allow};return {ok:true};}});
 const command='powershell.exe -Command "Write-Output fixture"';t.approval({id:'once',tool:'shell',args:{command,timeout_s:60}});
 assert.equal(t.nodes.get('approval-action').textContent,'Run command');assert.equal(t.nodes.get('approval-args').textContent,command);
 assert.equal(JSON.parse(t.nodes.get('approval-raw').textContent).timeout_s,60);
 assert.equal(t.run('document.activeElement.id'),'btn-deny');await t.run('answerApproval(true)');
 assert.deepEqual(decision,{id:'once',allow:true});assert.equal(t.run('currentApproval'),null);
});
test('denied result renders denied card with reason',()=>{
 const t=setup();
 t.event({type:'tool_result',id:'c9',name:'shell',denied:true,reason:'policy'});
 const transcript=t.nodes.get('transcript');
 const card=transcript.children.find(n=>String(n.className||'').includes('tool-row'));
 assert.ok(card,'denied card rendered');
 assert.ok(String(card.className).includes('denied')||[...card.classes].includes('denied'),'card flagged denied');
 assert.match(card.textContent,/denied/,'reason text present');
});

/* Phase 3: run ledger */
const storedRun={runId:'run-42',request:'fix the login form',startedAt:'2026-11-27T10:00:00.000Z',endedAt:'2026-11-27T10:01:05.000Z',durationMs:65000,outcome:'complete',turns:3,usage:{prompt_tokens:1200,completion_tokens:300,total_tokens:1500},tokensMissing:false,toolErrors:0,files:{read:['app/main/index.js'],written:[{path:'app/renderer/renderer.js',hash:'h1',existed:true}],truncated:false}};
function openFirstRun(t){const list=t.nodes.get('wb-runs');const row=list.children[0];const head=row.children[0];head.click();return{row,head,body:row.children[1]};}

test('run ledger rows come from stored receipts and open to files, tokens and status',async()=>{
 const t=setup({listRuns:async()=>({ok:true,runs:[storedRun]})});
 await t.run('loadRunLedger()');
 const list=t.nodes.get('wb-runs');
 assert.equal(list.children.length,1,'one stored run is one row');
 const row=list.children[0];const head=row.children[0];const body=row.children[1];
 assert.equal(head['aria-expanded'],'false');assert.equal(body.hidden,true);
 assert.match(row.textContent,/fix the login form/);
 assert.match(row.textContent,/1\.5k|1500|done/);
 head.click();
 assert.equal(head['aria-expanded'],'true');assert.equal(body.hidden,false);
 const text=body.textContent;
 assert.match(text,/app\/main\/index\.js/,'the file it read is listed');
 assert.match(text,/app\/renderer\/renderer\.js/,'the file it wrote is listed');
 assert.match(text,/1\.2k in · 300 out/);
 assert.match(text,/done/);
 head.listeners.keydown[0]({key:'Escape'});
 assert.equal(body.hidden,true);assert.equal(head['aria-expanded'],'false');
});

test('opening a run asks main for the written file state and shows changed and gone files',async()=>{
 const t=setup({listRuns:async()=>({ok:true,runs:[storedRun]}),inspectRun:async(id)=>({ok:true,run:{...storedRun,runId:id,files:{...storedRun.files,written:[{path:'app/renderer/renderer.js',hash:'h1',state:'changed'}]}}})});
 await t.run('loadRunLedger()');const {body}=openFirstRun(t);
 await new Promise(resolve=>setImmediate(resolve));
 assert.match(body.textContent,/changed since this run/);
});

test('a finished run adds its own ledger row without waiting for a reload',async()=>{
 const t=setup();
 t.event({type:'done',reason:'complete',outcome:'complete',runId:'run-9',request:'add a retry button',durationMs:5000,usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15},toolErrors:0,files:{read:['a.js'],written:[],truncated:false}});
 const list=t.nodes.get('wb-runs');
 assert.equal(list.children.length,1);
 assert.match(list.children[0].textContent,/add a retry button/);
 openFirstRun(t);
 assert.match(list.children[0].children[0].textContent,/1 file/);
 assert.match(list.children[0].children[1].textContent,/No files written\./);
});

test('an interrupted run says so instead of pretending it finished',async()=>{
 const t=setup({listRuns:async()=>({ok:true,runs:[{runId:'run-x',request:'half done',startedAt:'2026-11-27T10:00:00.000Z',outcome:'interrupted',interrupted:true,files:{read:[],written:[],truncated:false}}]})});
 await t.run('loadRunLedger()');const {body}=openFirstRun(t);
 assert.match(body.textContent,/interrupted/i);
 assert.match(body.textContent,/closed before this run finished/);
 assert.match(body.textContent,/No files read\./);
});

test('toggling appearance and density leaves the chat space unmarked',()=>{
 const t=setup({setAppearance:async()=>({ok:true})});
 const log=t.nodes.get('transcript');const before=log.children.length;
 t.run("setTheme('instrument-night');setDensity('dense');setDensity('comfortable');setTheme('light')");
 assert.equal(log.children.length,before,'no chat row for an appearance or density change');
 assert.equal(log.children.some(n=>n.classList&&n.classList.contains('sysnote')),false);
 assert.equal(t.c.document.body['data-density'],'comfortable');
});

test('changing the permission mode updates the label without a chat row',async()=>{
 const t=setup({getConfig:async()=>({llm:{model:'test'},sentinel:{mode:'ask'}}),setMode:async()=>({ok:true})});
 const log=t.nodes.get('transcript');const before=log.children.length;
 t.nodes.get('mode-toggle').click();
 await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
 assert.equal(log.children.length,before,'no chat row for a permission mode change');
 assert.match(t.nodes.get('mode-label').textContent,/^(Asks before acting|Edits files on its own|Plans only, changes nothing|Runs on its own)$/);
});

test('every element the settings panel touches exists in the real markup',()=>{
 // The fake DOM above creates a node for any id on demand, so a renamed id in
 // index.html stays invisible here and throws "Cannot set properties of null"
 // in the browser instead. Pin the panel's ids against the shipped HTML.
 const panel=fs.readFileSync(path.join(__dirname,'../../../scripts/renderer/settings-panel.ts'),'utf8');
 const ids=new Set();
 for(const m of panel.matchAll(/\b(?:el|input)\(['"]([^'"]+)['"]\)/g)) ids.add(m[1]);
 const fieldList=panel.match(/const fieldIds = \[([^\]]+)\]/);
 if(fieldList) for(const m of fieldList[1].matchAll(/['"]([^'"]+)['"]/g)) ids.add(m[1]);
 const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
 assert.ok(ids.size>10,'settings panel id scan found the markup ids');
 const missing=[...ids].filter(id=>!html.includes(`id="${id}"`));
 assert.deepEqual(missing,[],'settings panel ids missing from index.html');
});

test('a working turn reads in order: message, its steps as one-line cards naming their file, then Thinking last',()=>{
 const t=setup();t.run('showThinking(true)');
 t.event({type:'message',text:'I will read the two files.'});
 t.event({type:'tool_call',id:'r1',name:'read_file',args:{path:'app/main/index.js'}});
 t.event({type:'tool_call',id:'r2',name:'read_file',args:{path:'app/renderer/renderer.js'}});
 t.event({type:'tool_result',id:'r2',name:'read_file',result:{ok:true,output:'b'}});
 t.event({type:'delta',text:'Both files are read.'});
 const kids=t.nodes.get('transcript').children;
 const kinds=kids.map(n=>String(n.className||''));
 assert.equal(kids.at(-1),t.run('thinkingEl'),'Thinking stays under the newest item');
 // the real page gathers the cards into one "Worked for" block; this fake page keeps them flat
 const msg=kinds.findIndex(c=>c.includes('msg assistant')&&!c.includes('streaming')),draft=kinds.findIndex(c=>c.includes('streaming-draft'));
 const at=kids.map((n,i)=>String(n.className).includes('turn-steps')||String(n.className).includes('activity-card')?i:-1).filter(i=>i>=0);
 assert.ok(msg>=0&&at.length&&at[0]>msg&&draft>at.at(-1),`order was ${kinds.join(' | ')}`);
 const cards=at.flatMap(i=>String(kids[i].className).includes('activity-card')?[kids[i]]:kids[i].descendants().filter(n=>String(n.className).includes('activity-card')));
 assert.equal(cards.length,2);
 assert.match(cards[0].textContent,/Files · app\/main\/index\.js/);assert.match(cards[1].textContent,/Files · app\/renderer\/renderer\.js/);
 assert.equal(cards[0].children[0].open,false,'a running step is one line');assert.equal(cards[1].children[0].open,false);
});

test('on a wide window the ☰ button hides and shows the left panel and remembers it',()=>{const saved=[];const t=setup({setLayout:async p=>{saved.push(p);return{ok:true};}});const body=t.c.document.body;
 t.nodes.get('btn-history').click();assert.equal(body.classList.contains('history-hidden'),true);assert.equal(body.classList.contains('mobile-history-open'),false);assert.equal(t.nodes.get('btn-history')['aria-expanded'],'false');
 t.nodes.get('btn-history').click();assert.equal(body.classList.contains('history-hidden'),false);assert.equal(t.nodes.get('btn-history')['aria-expanded'],'true');
 assert.equal(JSON.stringify(saved),JSON.stringify([{leftHidden:true},{leftHidden:false}]));
});

test('"remember that …" saves to personal memory and still reaches Muse; /remember only saves',async()=>{
 const added=[],sent=[];
 const t=setup({personalAdd:async text=>{added.push(text);return{ok:true,fact:{id:'f1',text},duplicate:false,personal:{facts:[]}};},send:async text=>{sent.push(text);return{ok:true};}});
 await t.run("input.value='remember that I prefer TypeScript.'; submit()");
 assert.equal(JSON.stringify(added),JSON.stringify(['I prefer TypeScript']));
 assert.equal(sent.length,1,'the natural form is still sent');
 assert.match(t.nodes.get('transcript').textContent,/saved to your personal memory: “I prefer TypeScript”/);
 await t.run("input.value='/remember I use Windows'; submit()");
 assert.equal(added.at(-1),'I use Windows');
 assert.equal(sent.length,1,'the command form is not sent');
 await t.run("input.value='remember when we fixed the build?'; submit()");
 assert.equal(added.length,2,'a question about the past is not a memory');
});

test('Use Claude fills the connection, shows the Claude card and saves its options',async()=>{
 let saved=null;const t=setup({getSettings:async()=>connectionSettings,saveSettings:async p=>{saved=p;return {ok:true,model:p.model};}});
 await t.run('openSettings()');
 assert.equal(t.nodes.get('claude-options').hidden,true);
 // The fake page has no Event or dispatchEvent; give the two fields the browser's behaviour.
 t.c.Event=class{constructor(type){this.type=type;}};
 for(const id of ['f-base','model-list'])t.nodes.get(id).dispatchEvent=function(e){for(const fn of this.listeners[e.type]||[])fn(e);};
 t.nodes.get('btn-use-claude').click();
 assert.equal(t.nodes.get('f-base').value,'https://api.anthropic.com/v1');
 assert.equal(t.nodes.get('model-list').value,'claude-opus-5-5');
 assert.equal(t.nodes.get('f-key').value,'');
 assert.match(t.nodes.get('chat-key-hint').textContent,/ant auth login/);
 assert.equal(t.nodes.get('claude-options').hidden,false);
 t.nodes.get('f-claude-effort').value='max';t.nodes.get('f-claude-web').checked=false;t.nodes.get('f-claude-budget').value='120000';
 for(const fn of t.nodes.get('f-claude-effort').listeners.change||[])fn();
 await saveConnection(t);
 assert.equal(saved.effort,'max');assert.equal(saved.claude_web,false);assert.equal(saved.goal_task_budget,120000);
 editSetting(t,'f-base','https://models.example/v1');
 assert.equal(t.nodes.get('claude-options').hidden,true);
});

test('a missing Claude sign-in error points to ant auth login',async()=>{
 const t=setup();
 const help=await t.run('errorHelp("No API key. Sign in with \\"ant auth login\\" in a terminal, or add a Claude API key in Settings.")');
 assert.match(help.message,/ant auth login/);assert.equal(help.actions[0],'settings');
});

test('wallpaper panels are only as see-through as the text allows',async()=>{
 const t=setup();
 const r=await t.run('(()=>{const ink=[20,20,20],pane=[250,248,244];return {plain:readableOpacity([[250,248,244]],pane,[ink]),black:readableOpacity([[0,0,0]],pane,[ink]),mixed:readableOpacity([[0,0,0],[255,255,255],[255,122,0]],pane,[ink,[110,105,98]]),none:readableOpacity(null,pane,[ink]),weak:readableOpacity([[0,0,0]],pane,[[200,200,200]])}})()');
 assert.equal(r.plain,0,'a picture the colour of the pane needs no cover');
 assert.ok(r.black>0.5&&r.black<1,'black needs most of the pane, got '+r.black);
 const blend=(a,p,pane)=>[0,1,2].map(i=>a*pane[i]+(1-a)*p[i]);
 const ratio=await t.run('contrastRatio([110,105,98],'+JSON.stringify(blend(r.mixed,[0,0,0],[250,248,244]))+')');
 assert.ok(ratio>=4.5,'muted text keeps 4.5:1 over the darkest patch, got '+ratio);
 assert.equal(r.none,1,'an unread picture gets a solid pane');
 assert.equal(r.weak,1,'a colour that already fails on the theme is not judged by the wallpaper');
});

test('wallpaper buttons choose, report and remove the picture',async()=>{
 let chosen=0,cleared=0;
 const t=setup({chooseWallpaper:async()=>{chosen++;return chosen===1?{ok:false,error:'That file is not a PNG, JPG or WebP picture.'}:{ok:true,wallpaper:{dataUrl:'data:image/png;base64,AAAA',strength:40}};},clearWallpaper:async()=>{cleared++;return {ok:true};},getWallpaper:async()=>({ok:true,wallpaper:null})});
 t.nodes.get('btn-wallpaper-choose').click();await new Promise(r=>setTimeout(r,20));
 assert.match(t.nodes.get('wallpaper-status').textContent,/Could not use that picture: That file is not/);
 assert.equal(t.nodes.get('btn-wallpaper-clear').disabled,true);
 t.nodes.get('btn-wallpaper-choose').click();await new Promise(r=>setTimeout(r,20));
 assert.equal(t.nodes.get('btn-wallpaper-clear').disabled,false);
 assert.equal(t.nodes.get('wallpaper-strength').disabled,false);
 assert.equal(t.nodes.get('wallpaper-strength').value,'40');
 assert.equal(t.nodes.get('btn-wallpaper-choose').disabled,false,'the button comes back after the dialog');
 t.nodes.get('btn-wallpaper-clear').click();await new Promise(r=>setTimeout(r,20));
 assert.equal(cleared,1);
 assert.equal(t.nodes.get('btn-wallpaper-clear').disabled,true);
 assert.match(t.nodes.get('wallpaper-status').textContent,/Picture removed/);
});

test('the Projects tab opens a projects page instead of scrolling the sidebar',async()=>{
 let selected=null;
 const t=setup({listProjects:async()=>[{id:'p1',name:'Website',description:'Landing page',folder:'D:\\work\\site'},{id:'p2',name:'Old idea',archived:true}],
  selectProject:async id=>{selected=id;return {ok:true,name:'Website'};},getProjectScope:async()=>({ok:true,project:null,projectId:selected})});
 const find=(n,cls,out=[])=>{if(String(n.className||'').split(' ').includes(cls))out.push(n);for(const c of n.children||[])find(c,cls,out);return out;};
 const text=n=>(n.textContent||'')+(n.children||[]).map(text).join('');
 let scrolled=0;t.nodes.get('project-search').scrollIntoView=()=>{scrolled++;};
 t.nodes.get('transcript').children=[];// start from an empty chat: the fake page cannot move nodes into a fragment
 t.nodes.get('nav-projects').click();await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
 assert.equal(scrolled,0,'the sidebar is left where it was');
 const page=t.nodes.get('transcript').children[0];
 assert.equal(page.id,'projects-home');
 let rows=find(page,'projects-row');
 assert.equal(rows.length,1,'archived projects are hidden at first');
 assert.match(text(rows[0]),/Website.*Landing page.*0 conversations · site/);
 const toggle=find(page,'projects-archived-toggle')[0];
 assert.equal(toggle.hidden,false);assert.match(toggle.textContent,/Show archived \(1\)/);
 toggle.click();rows=find(page,'projects-row');
 assert.match(text(rows[0]),/Old idea/);
 toggle.click();
 find(page,'projects-row')[0].click();await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
 assert.equal(selected,'p1','a row opens its project');
});
