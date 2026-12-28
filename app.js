'use strict';
/* Slate — a private, Obsidian-style notes app backed by your own GitHub repo.
   The app carries no data: notes live in the private repo and are read/written
   with a personal access token the browser keeps on this device only. */
(function(){
const API='https://api.github.com';
const CFG_KEY='slate.cfg.v1';
const CACHE_KEY='slate.cache.v1';

const S={
  cfg:null, user:null, notes:new Map(),
  index:{links:new Map(),backlinks:new Map(),tags:new Map()},
  current:null, view:'read', pane:'note', query:'', tagFilter:null,
  dirty:new Set(), saveTimer:null, canvas:null, graph:null
};

/* ---------------- helpers ---------------- */
const $=(s,r=document)=>r.querySelector(s);
const $$=(s,r=document)=>Array.from(r.querySelectorAll(s));
function h(tag,attrs,...kids){
  const n=document.createElement(tag);
  if(attrs) for(const k in attrs){
    const v=attrs[k];
    if(v===null||v===undefined||v===false) continue;
    if(k==='class') n.className=v;
    else if(k==='text') n.textContent=v;
    else if(k==='html') n.innerHTML=v;
    else if(k==='value') n.value=v;
    else if(k.slice(0,2)==='on') n.addEventListener(k.slice(2).toLowerCase(),v);
    else n.setAttribute(k,v);
  }
  for(const kid of kids){
    if(kid===null||kid===undefined||kid===false) continue;
    if(Array.isArray(kid)){ for(const x of kid){ if(x!=null) n.append(x.nodeType?x:document.createTextNode(String(x))); } }
    else n.append(kid.nodeType?kid:document.createTextNode(String(kid)));
  }
  return n;
}
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isMobile=()=>window.matchMedia('(max-width:820px)').matches;
const titleOf=p=>String(p||'').split('/').pop().replace(/\.(md|markdown|canvas)$/i,'');
const encPath=p=>String(p).split('/').map(encodeURIComponent).join('/');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

let toastTimer=null;
function toast(msg,ms){
  const t=$('#toast'); t.textContent=msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer=setTimeout(()=>t.classList.add('hidden'), ms||2200);
}
function setSaveState(txt){ const e=$('#saveState'); if(e) e.textContent=txt||''; }

function modal(node){
  const root=$('#modalRoot'); root.innerHTML=''; root.append(node); root.classList.remove('hidden');
}
function closeModal(){ const root=$('#modalRoot'); root.classList.add('hidden'); root.innerHTML=''; }

function confirmDialog(title,msg,okLabel,danger){
  return new Promise(resolve=>{
    const done=v=>{closeModal();resolve(v);};
    modal(h('div',{class:'modal'},
      h('h2',{text:title}),
      h('p',{class:'empty',text:msg}),
      h('div',{class:'row'},
        h('button',{class:'btn ghost',onclick:()=>done(false),text:'Cancel'}),
        h('button',{class:'btn'+(danger?' danger':' primary'),onclick:()=>done(true),text:okLabel||'OK'}))));
  });
}

/* ---------------- github api ---------------- */
async function gh(path,opts){
  opts=opts||{};
  const url=path.startsWith('http')?path:API+path;
  const headers={'Accept':'application/vnd.github+json'};
  if(S.cfg&&S.cfg.token) headers['Authorization']='Bearer '+S.cfg.token;
  if(opts.raw) headers['Accept']='application/vnd.github.raw';
  if(opts.body) headers['Content-Type']='application/json';
  let res;
  try{
    res=await fetch(url,{method:opts.method||'GET',headers,body:opts.body?JSON.stringify(opts.body):undefined,cache:'no-store'});
  }catch(e){
    const err=new Error('Network error. Check your connection.'); err.offline=true; throw err;
  }
  if(!res.ok){
    let msg=res.statusText;
    try{ const j=await res.json(); if(j&&j.message) msg=j.message; }catch(e){}
    const err=new Error(msg||('HTTP '+res.status)); err.status=res.status; throw err;
  }
  if(opts.raw) return await res.text();
  if(res.status===204) return null;
  return await res.json();
}
function repoPath(){ return '/repos/'+S.cfg.owner+'/'+S.cfg.repo; }
function b64enc(str){
  const bytes=new TextEncoder().encode(str);
  let bin=''; const chunk=0x8000;
  for(let i=0;i<bytes.length;i+=chunk) bin+=String.fromCharCode.apply(null,bytes.subarray(i,i+chunk));
  return btoa(bin);
}
async function mapLimit(items,limit,fn){
  const out=new Array(items.length); let i=0;
  const workers=Array.from({length:Math.min(limit,items.length||1)},async()=>{
    while(i<items.length){ const idx=i++; try{ out[idx]=await fn(items[idx],idx); }catch(e){ out[idx]=null; } }
  });
  await Promise.all(workers); return out;
}

/* ---------------- config / cache ---------------- */
function readCfg(){ try{ return JSON.parse(localStorage.getItem(CFG_KEY)||'null'); }catch(e){ return null; } }
function writeCfg(c){ try{ localStorage.setItem(CFG_KEY,JSON.stringify(c)); }catch(e){} }
function readCache(){
  try{ const c=JSON.parse(localStorage.getItem(CACHE_KEY)||'{}'); if(c&&c.files) return c; }catch(e){}
  return {files:{}};
}
function writeCache(blobs){
  try{
    const files={};
    for(const b of blobs){ const n=S.notes.get(b.path); if(n) files[b.path]={sha:b.sha,text:n.text}; }
    const payload=JSON.stringify({files});
    if(payload.length<4200000) localStorage.setItem(CACHE_KEY,payload);
  }catch(e){ try{ localStorage.removeItem(CACHE_KEY); }catch(e2){} }
}

/* ---------------- markdown ---------------- */
function resolveLink(name){
  if(!name) return null;
  const n=String(name).replace(/\\/g,'/').replace(/^\/+/,'').trim();
  if(S.notes.has(n)) return n;
  if(S.notes.has(n+'.md')) return n+'.md';
  const lower=n.toLowerCase();
  for(const p of S.notes.keys()){
    const base=p.split('/').pop().replace(/\.(md|markdown|canvas)$/i,'');
    if(base.toLowerCase()===lower) return p;
  }
  for(const p of S.notes.keys()) if(p.toLowerCase()===lower+'.md') return p;
  return null;
}

function renderMarkdown(text,depth){
  depth=depth||0;
  if(!window.marked) return '<pre>'+esc(text||'')+'</pre>';
  const codes=[],embeds=[];
  let src=String(text||'');
  src=src.replace(/```[\s\S]*?```/g,m=>{codes.push(m);return '\u0000C'+(codes.length-1)+'\u0000';});
  src=src.replace(/`([^`\n]+)`/g,(m,inner)=>'`'+inner.replace(/\[\[/g,'[\u200b[').replace(/#(?=[A-Za-z])/g,'#\u200b')+'`');
  src=src.replace(/!\[\[([^\]]+)\]\]/g,(m,inner)=>{
    const parts=inner.split('|');
    const tgt=parts[0].split('#')[0].trim();
    const alias=parts[1];
    const p=resolveLink(tgt);
    let html;
    if(p&&/\.md$/i.test(p)&&depth<2&&S.notes.get(p)){
      html='<span class="embed"><span class="embed-head">'+esc(alias||titleOf(p))+'</span><span class="embed-body">'+
        renderMarkdown(S.notes.get(p).text,depth+1)+'</span></span>';
    }else{
      html='<a class="wikilink'+(p?'':' missing')+'" href="'+(p?'#/'+encodeURIComponent(p):'#')+'" data-link="'+esc(p||tgt)+'">'+esc(alias||tgt)+'</a>';
    }
    embeds.push(html); return '\u0000E'+(embeds.length-1)+'\u0000';
  });
  src=src.replace(/\[\[([^\]]+)\]\]/g,(m,inner)=>{
    const parts=inner.split('|');
    const tgt=parts[0].split('#')[0].trim();
    const alias=parts[1];
    const p=resolveLink(tgt);
    const label=(alias||parts[0]).trim();
    return '<a class="wikilink'+(p?'':' missing')+'" href="'+(p?'#/'+encodeURIComponent(p):'#')+'" data-link="'+esc(p||tgt)+'">'+esc(label)+'</a>';
  });
  src=src.replace(/(^|[\s(])#([A-Za-z][\w\/-]*)/gm,(m,pre,tag)=>
    pre+'<a class="tag" href="#/tag/'+encodeURIComponent(tag)+'" data-tag="'+esc(tag)+'">#'+esc(tag)+'</a>');
  let html;
  try{ html=marked.parse(src,{gfm:true,breaks:true}); }catch(e){ html='<pre>'+esc(src)+'</pre>'; }
  html=html.replace(/\u0000E(\d+)\u0000/g,(m,i)=>embeds[+i]);
  html=html.replace(/\u0000C(\d+)\u0000/g,(m,i)=>esc(codes[+i]));
  html=html.replace(/<a href="(https?:\/\/[^"]+)"/g,'<a target="_blank" rel="noopener" href="$1"');
  return html;
}

/* ---------------- index ---------------- */
function buildIndex(){
  const links=new Map(),backlinks=new Map(),tags=new Map();
  for(const [path,n] of S.notes){
    const out=new Set();
    const re=/\[\[([^\]]+)\]\]/g; let m;
    const txt=n.text||'';
    while((m=re.exec(txt))){
      const tgt=m[1].split('|')[0].split('#')[0].trim();
      const p=resolveLink(tgt);
      if(p&&p!==path) out.add(p);
    }
    links.set(path,Array.from(out));
    const ts=new Set();
    const tre=/(^|[\s(])#([A-Za-z][\w\/-]*)/gm;
    while((m=tre.exec(txt))) ts.add(m[2]);
    const fm=txt.match(/^---\n([\s\S]*?)\n---/);
    if(fm){
      const line=fm[1].match(/^\s*tags:\s*(.+)$/m);
      if(line){
        line[1].replace(/^\[|\]$/g,'').split(',').forEach(t=>{
          t=t.trim().replace(/^["']|["']$/g,'').replace(/^#/,'');
          if(t) ts.add(t);
        });
      }
    }
    for(const t of ts){ if(!tags.has(t)) tags.set(t,new Set()); tags.get(t).add(path); }
  }
  for(const [p,outs] of links){
    for(const q of outs){ if(!backlinks.has(q)) backlinks.set(q,new Set()); backlinks.get(q).add(p); }
  }
  S.index={links,backlinks,tags};
}

/* ---------------- connect ---------------- */
function connectErrorText(e){
  if(e.offline) return 'No network connection.';
  if(e.status===401) return 'GitHub rejected the token. Check that you copied the whole token and that it has not expired.';
  if(e.status===403) return 'GitHub refused the request (403). The token may be missing the "repo" scope, or you are rate limited.';
  if(e.status===404) return 'Repo not found. Check the owner and repo name, and that the token can see that private repo.';
  return e.message||'Something went wrong.';
}

function showConnect(err){
  $('#boot').classList.add('hidden');
  $('#app').classList.add('hidden');
  const prev=readCfg()||{};
  const cs=$('#connectScreen'); cs.classList.remove('hidden'); cs.innerHTML='';
  const token=h('input',{type:'password',id:'cToken',placeholder:'ghp_… paste the token',autocomplete:'off',autocapitalize:'off',spellcheck:'false'});
  const owner=h('input',{type:'text',id:'cOwner',value:prev.owner||'mayurmarketing',autocapitalize:'off',spellcheck:'false'});
  const repo=h('input',{type:'text',id:'cRepo',value:prev.repo||'notes-vault',autocapitalize:'off',spellcheck:'false'});
  const branch=h('input',{type:'text',id:'cBranch',value:prev.branch||'main',autocapitalize:'off',spellcheck:'false'});
  const errBox=h('div',{class:'connect-err',text:err||''});
  const btn=h('button',{class:'btn primary',text:'Connect',onclick:async()=>{
    const cfg={token:token.value.trim(),owner:owner.value.trim()||'mayurmarketing',repo:repo.value.trim()||'notes-vault',branch:branch.value.trim()||'main'};
    if(!cfg.token){ errBox.textContent='Paste a token first.'; return; }
    btn.disabled=true; btn.textContent='Connecting…'; errBox.textContent='';
    try{ await connect(cfg); }
    catch(e){ errBox.textContent=connectErrorText(e); btn.disabled=false; btn.textContent='Connect'; }
  }});
  const tokenUrl='https://github.com/settings/tokens/new?scopes=repo&description=Slate%20notes';
  cs.append(h('div',{class:'connect-card'},
    h('h1',{text:'Slate'}),
    h('p',{class:'sub',text:'Your notes live in your own private GitHub repo. This site stores nothing.'}),
    h('a',{class:'connect-primary',href:tokenUrl,target:'_blank',rel:'noopener',text:'1 · Create a token on GitHub'}),
    h('div',{class:'connect-step',text:'2 · Paste it here, once per device'}),
    h('div',{class:'field'},h('label',{text:'Personal access token'}),token),
    h('div',{class:'connect-actions'},btn),
    errBox,
    h('details',{class:'connect-help'},
      h('summary',{text:'Vault settings (owner, repo, branch)'}),
      h('div',{class:'field'},h('label',{text:'Owner'}),owner),
      h('div',{class:'field'},h('label',{text:'Private repo'}),repo),
      h('div',{class:'field'},h('label',{text:'Branch'}),branch)),
    h('details',{class:'connect-help'},
      h('summary',{text:'Where does the token come from?'}),
      h('ol',{},
        h('li',{text:'Tap the button above. GitHub opens with the token already named Slate.'}),
        h('li',{text:'Keep the "repo" scope ticked, pick an expiry, press Generate token.'}),
        h('li',{text:'Copy the token it shows once, paste it above, press Connect.'}),
        h('li',{text:'It stays in this browser only. Repeat on your other devices.'})))));
  setTimeout(()=>{ if(!prev.token) token.focus(); },50);
}

async function connect(cfg){
  S.cfg=cfg;
  const user=await gh('/user');
  S.user=user.login;
  const info=await gh(repoPath());
  if(info.permissions&&info.permissions.push===false) throw new Error('That token can read this repo but not write to it. It needs Contents: read and write.');
  cfg.branch=cfg.branch||info.default_branch||'main';
  writeCfg(cfg);
  showApp();
  await syncAll();
}

/* ---------------- sync ---------------- */
function hashTarget(){
  const h=decodeURIComponent(location.hash.replace(/^#\/?/,''));
  if(!h||h==='graph'||h.indexOf('tag/')===0) return null;
  return h;
}

async function syncAll(){
  if(!S.cfg) return;
  setSaveState('Loading…');
  if(!S.notes.size) renderSkeleton();
  let painted=false;
  try{
    let tree;
    try{ tree=await gh(repoPath()+'/git/trees/'+encodeURIComponent(S.cfg.branch)+'?recursive=1'); }
    catch(e){ if(e.status===404) tree={tree:[]}; else throw e; }
    const blobs=(tree.tree||[]).filter(e=>e.type==='blob'&&/\.(md|markdown|canvas)$/i.test(e.path));
    const cache=readCache();
    const need=blobs.filter(b=>!(cache.files[b.path]&&cache.files[b.path].sha===b.sha&&!S.dirty.has(b.path)));

    /* paint the note the URL points at before anything else */
    const target=hashTarget();
    const first=target?need.find(b=>b.path===target):null;
    if(first){
      try{
        const text=await gh(repoPath()+'/contents/'+encPath(first.path)+'?ref='+encodeURIComponent(S.cfg.branch),{raw:true});
        S.notes.set(first.path,{path:first.path,sha:first.sha,text:text});
        buildIndex(); renderTopbar(); renderSidebar();
        S.current=first.path; openNote(first.path);
        painted=true;
      }catch(e){}
    }

    const rest=need.filter(b=>!first||b.path!==first.path);
    const fetched=await mapLimit(rest,8,async b=>{
      const text=await gh(repoPath()+'/contents/'+encPath(b.path)+'?ref='+encodeURIComponent(S.cfg.branch),{raw:true});
      return {path:b.path,sha:b.sha,text:text};
    });
    const next=new Map();
    for(const b of blobs){
      const c=cache.files[b.path];
      if(c&&c.sha===b.sha&&!S.dirty.has(b.path)) next.set(b.path,{path:b.path,sha:b.sha,text:c.text});
    }
    for(const f of fetched) if(f) next.set(f.path,f);
    for(const p of S.dirty){ const old=S.notes.get(p); if(old) next.set(p,old); }
    if(painted&&S.notes.has(first.path)&&!next.has(first.path)) next.set(first.path,S.notes.get(first.path));
    S.notes=next;
    buildIndex(); writeCache(blobs);
    renderTopbar(); renderSidebar();
    const cur=(S.current&&S.notes.has(S.current))?S.current:defaultNote();
    if(cur&&!painted){ S.current=cur; route(true); }
    else if(cur){ S.current=cur; markActive(); }
    setSaveState(S.dirty.size?'Unsaved':'Synced');
  }catch(e){
    setSaveState('Offline');
    toast('Sync failed: '+connectErrorText(e),4500);
    if(e.status===401) showConnect(connectErrorText(e));
  }
}

function defaultNote(){
  const keys=Array.from(S.notes.keys());
  const prefer=['Home.md','Welcome.md','Inbox/Quick capture.md'];
  for(const p of prefer) if(S.notes.has(p)) return p;
  const md=keys.filter(k=>/\.md$/i.test(k)).sort();
  return md[0]||keys[0]||null;
}

/* ---------------- writes ---------------- */
async function putFile(path,text,sha){
  const body={message:(sha?'Update ':'Add ')+path,content:b64enc(text||''),branch:S.cfg.branch};
  if(sha) body.sha=sha;
  const res=await gh(repoPath()+'/contents/'+encPath(path),{method:'PUT',body});
  return res.content.sha;
}
function queueSave(path){
  S.dirty.add(path); setSaveState('Saving…');
  clearTimeout(S.saveTimer);
  S.saveTimer=setTimeout(flushSaves,900);
}
async function flushSaves(){
  clearTimeout(S.saveTimer);
  const paths=Array.from(S.dirty);
  if(!paths.length){ setSaveState('Synced'); return; }
  for(const p of paths){
    const n=S.notes.get(p); if(!n) { S.dirty.delete(p); continue; }
    try{
      n.sha=await putFile(p,n.text,n.sha);
      S.dirty.delete(p);
    }catch(e){
      if(e.status===409){
        try{
          const cur=await gh(repoPath()+'/contents/'+encPath(p)+'?ref='+encodeURIComponent(S.cfg.branch));
          n.sha=cur.sha; n.sha=await putFile(p,n.text,n.sha); S.dirty.delete(p);
        }catch(e2){ toast('Save failed: '+connectErrorText(e2),4500); }
      }else{
        toast('Save failed: '+connectErrorText(e),4500);
      }
    }
  }
  setSaveState(S.dirty.size?'Unsaved':'Saved ✓');
}

async function createNote(path,initial){
  path=path.trim().replace(/^\/+/,'');
  if(!path) return;
  if(!/\.(md|markdown|canvas)$/i.test(path)) path+='.md';
  if(S.notes.has(path)){ toast('Already exists'); go(path); return; }
  const text=initial!==undefined?initial:(/\.canvas$/i.test(path)?'{\n  "nodes": [],\n  "edges": []\n}\n':'');
  try{
    const sha=await putFile(path,text,null);
    S.notes.set(path,{path,text,sha});
    buildIndex(); renderSidebar();
    if(/\.md$/i.test(path)) S.view='edit';
    go(path);
    toast('Created '+titleOf(path));
  }catch(e){ toast('Could not create: '+connectErrorText(e),4500); }
}

async function deleteNote(path){
  const n=S.notes.get(path); if(!n) return;
  const ok=await confirmDialog('Delete note','"'+titleOf(path)+'" will be deleted from your repo. This cannot be undone here.','Delete',true);
  if(!ok) return;
  try{
    await gh(repoPath()+'/contents/'+encPath(path),{method:'DELETE',body:{message:'Delete '+path,sha:n.sha,branch:S.cfg.branch}});
    S.notes.delete(path); S.dirty.delete(path); buildIndex(); renderSidebar();
    S.view='read'; S.current=defaultNote(); route(true); toast('Deleted');
  }catch(e){ toast('Delete failed: '+connectErrorText(e),4500); }
}

async function renameNote(path){
  const n=S.notes.get(path); if(!n) return;
  const input=h('input',{class:'qs-input',value:path});
  modal(h('div',{class:'modal'},
    h('h2',{text:'Rename or move'}),
    h('p',{class:'empty',text:'Use folders in the name, e.g. Projects/Ideas.md'}),
    input,
    h('div',{class:'row'},
      h('button',{class:'btn ghost',text:'Cancel',onclick:closeModal}),
      h('button',{class:'btn primary',text:'Save',onclick:async()=>{
        let np=input.value.trim().replace(/^\/+/,'');
        if(!np||np===path){ closeModal(); return; }
        if(!/\.(md|markdown|canvas)$/i.test(np)) np+='.md';
        if(S.notes.has(np)){ toast('That name is taken'); return; }
        closeModal();
        try{
          const sha=await putFile(np,n.text,null);
          await gh(repoPath()+'/contents/'+encPath(path),{method:'DELETE',body:{message:'Rename '+path+' -> '+np,sha:n.sha,branch:S.cfg.branch}});
          S.notes.delete(path); S.notes.set(np,{path:np,text:n.text,sha});
          buildIndex(); renderSidebar(); S.current=np; go(np); toast('Moved');
        }catch(e){ toast('Move failed: '+connectErrorText(e),4500); }
      }}))));
  setTimeout(()=>input.focus(),30);
}

/* ---------------- navigation ---------------- */
function go(path){
  const target='#/'+encodeURIComponent(path);
  if(location.hash===target) openNote(path);
  else location.hash=target;
}
function route(fromSync){
  const raw=location.hash.replace(/^#\/?/,'');
  const hash=decodeURIComponent(raw);
  if(hash==='graph'){ renderGraph(); return; }
  if(hash.indexOf('tag/')===0){ renderTagView(hash.slice(4)); return; }
  if(hash&&S.notes.has(hash)){ openNote(hash); return; }
  const first=defaultNote();
  if(first){
    openNote(first);
    /* keep the URL naming the open note, so the browser back gesture has an entry to return to */
    if(!hash){ try{ history.replaceState(null,'','#/'+encodeURIComponent(first)); }catch(e){} }
  } else renderEmpty();
}

function renderTagView(tag){
  S.pane='tag'; S.tagFilter=tag; S.canvas=null;
  const paths=Array.from(S.index.tags.get(tag)||[]).sort();
  const main=$('#main'); main.innerHTML='';
  const head=h('div',{class:'note-head'},
    h('div',{class:'note-titles'},
      h('h1',{class:'note-title',text:'#'+tag}),
      h('div',{class:'note-path',text:paths.length+(paths.length===1?' note':' notes')})),
    h('div',{class:'note-actions'},
      h('button',{class:'btn small ghost',text:'Back',onclick:()=>{ if(S.current&&S.notes.has(S.current)) go(S.current); else location.hash=''; }})));
  const body=h('div',{class:'note-body'});
  const art=h('div',{class:'md'});
  if(!paths.length) art.append(h('div',{class:'empty',text:'No notes carry this tag yet.'}));
  for(const p of paths){
    const t=(S.notes.get(p)||{}).text||'';
    art.append(h('a',{class:'bl-item',href:'#/'+encodeURIComponent(p)},
      h('span',{text:titleOf(p)}), h('span',{class:'bl-ctx',text:firstLine(t)})));
  }
  body.append(art); main.append(head,body); markActive();
}

function openNote(path){
  if(!S.notes.has(path)) return;
  flushSaves();
  S.current=path; S.pane='note'; S.graph=null; S.canvas=null;
  if(/\.canvas$/i.test(path)){ S.view='canvas'; renderCanvas(); }
  else renderNote();
  markActive();
  if(isMobile()) toggleSidebar(false);
}

function markActive(){
  $$('#sidebar .tree-file').forEach(a=>{
    const href=decodeURIComponent((a.getAttribute('href')||'').replace(/^#\//,''));
    a.classList.toggle('active',href===S.current);
  });
}

/* ---------------- topbar ---------------- */
function renderTopbar(){
  const t=$('#topbar'); t.innerHTML='';
  t.append(
    h('button',{class:'icon-btn only-mobile',title:'Menu',text:'☰',onclick:()=>toggleSidebar()}),
    h('div',{class:'brand',text:'Slate'}),
    h('div',{class:'vault-name',text:S.cfg?S.cfg.owner+'/'+S.cfg.repo:''}),
    h('div',{class:'spacer'}),
    h('span',{class:'save-state',id:'saveState'}),
    h('button',{class:'icon-btn',title:'Search',text:'⌕',onclick:openSearch}),
    h('button',{class:'icon-btn',title:'Graph view',text:'◍',onclick:()=>{location.hash='#/graph';}}),
    h('button',{class:'icon-btn',title:'New note',text:'＋',onclick:()=>newNoteDialog()}),
    h('button',{class:'icon-btn',title:'More',text:'⋯',onclick:openMenu})
  );
}

function openMenu(){
  const item=(label,fn)=>h('button',{class:'btn ghost',style:'width:100%;text-align:left;margin-bottom:6px',text:label,onclick:()=>{closeModal();fn();}});
  const dark=document.documentElement.getAttribute('data-theme')!=='light';
  modal(h('div',{class:'modal'},
    h('h2',{text:'Vault'}),
    h('p',{class:'empty',text:(S.cfg?S.cfg.owner+'/'+S.cfg.repo:'')+' · '+S.notes.size+' notes'}),
    item('New note',()=>newNoteDialog('md')),
    item('New canvas (map or tree)',()=>newNoteDialog('canvas')),
    item(dark?'Switch to light theme':'Switch to dark theme',()=>{ setTheme(dark?'light':'dark'); openMenu(); }),
    item('Sync now',()=>syncAll()),
    item('Sign out of this device',async()=>{
      const ok=await confirmDialog('Sign out','The token is removed from this browser. Your notes stay in your GitHub repo.','Sign out',true);
      if(!ok) return;
      try{ localStorage.removeItem(CFG_KEY); localStorage.removeItem(CACHE_KEY); }catch(e){}
      S.cfg=null; S.notes=new Map(); S.current=null; showConnect();
    }),
    h('p',{class:'empty',style:'margin:10px 0 0;font-size:12px',text:'Shortcuts: ⌘K search · ⌘E read/edit · ⌘S save'}),
    h('div',{class:'row'},h('button',{class:'btn ghost',text:'Close',onclick:closeModal}))));
}

function toggleSidebar(force){
  const sb=$('#sidebar'), sc=$('#scrim');
  const open=force===undefined?!sb.classList.contains('open'):force;
  sb.classList.toggle('open',open); sc.classList.toggle('show',open);
}

/* ---------------- sidebar ---------------- */
function renderSidebar(){
  const sb=$('#sidebar'); sb.innerHTML='';
  const search=h('input',{class:'sb-search',placeholder:'Filter notes…',value:S.query,oninput:e=>{S.query=e.target.value;renderSbList();}});
  sb.append(
    h('div',{class:'sb-head'},search),
    h('div',{class:'sb-actions'},
      h('button',{class:'btn small',text:'+ Note',onclick:()=>newNoteDialog('md')}),
      h('button',{class:'btn small',text:'+ Canvas',onclick:()=>newNoteDialog('canvas')})),
    h('div',{class:'sb-list',id:'sbList'}),
    h('div',{class:'sb-foot'},
      h('span',{id:'sbCount',text:S.notes.size+' notes'}),
      h('button',{class:'btn small ghost',text:'Sync',onclick:()=>syncAll()}))
  );
  renderSbList();
}

function renderSbList(){
  const list=$('#sbList'); if(!list) return;
  list.innerHTML='';
  const cnt=$('#sbCount'); if(cnt) cnt.textContent=S.notes.size+' notes';
  if(S.query){
    const q=S.query.toLowerCase();
    const hits=Array.from(S.notes.keys()).filter(p=>{
      const n=S.notes.get(p);
      return p.toLowerCase().includes(q)||(n.text||'').toLowerCase().includes(q);
    }).slice(0,60);
    list.append(h('div',{class:'sb-sect',text:hits.length+' results'}));
    for(const p of hits) list.append(h('a',{class:'tree-file'+(p===S.current?' active':''),href:'#/'+encodeURIComponent(p)},
      h('span',{class:'ico',text:/\.canvas$/i.test(p)?'◫':'▤'}),
      h('span',{class:'tree-label',text:titleOf(p)})));
    return;
  }
  const root=buildTree(Array.from(S.notes.keys()).sort());
  renderTreeNodes(root,0,list);
  const tags=Array.from(S.index.tags.entries()).sort((a,b)=>b[1].size-a[1].size).slice(0,24);
  if(tags.length){
    list.append(h('div',{class:'sb-sect',text:'Tags'}));
    const row=h('div',{class:'tag-row'});
    for(const [t,set] of tags){
      row.append(h('button',{class:'tag-pill'+(S.tagFilter===t?' active':''),text:'#'+t+' ('+set.size+')',onclick:()=>{
        S.tagFilter=S.tagFilter===t?null:t; renderSidebar(); if(S.tagFilter) showTagList(S.tagFilter);
      }}));
    }
    list.append(row);
  }
}

function showTagList(tag){
  const list=$('#sbList'); if(!list) return;
  const paths=Array.from(S.index.tags.get(tag)||[]);
  const box=h('div',{class:'sb-sect',text:'#'+tag+' · '+paths.length+' notes'});
  list.append(box);
  for(const p of paths) list.append(h('a',{class:'tree-file',href:'#/'+encodeURIComponent(p)},
    h('span',{class:'ico',text:'#'}),h('span',{class:'tree-label',text:titleOf(p)})));
}

function buildTree(paths){
  const root={name:'',dirs:new Map(),files:[]};
  for(const p of paths){
    const parts=p.split('/');
    let node=root;
    for(let i=0;i<parts.length-1;i++){
      const d=parts[i];
      if(!node.dirs.has(d)) node.dirs.set(d,{name:d,dirs:new Map(),files:[]});
      node=node.dirs.get(d);
    }
    node.files.push({name:parts[parts.length-1],path:p});
  }
  return root;
}
function renderTreeNodes(node,depth,out){
  const dirs=Array.from(node.dirs.values()).sort((a,b)=>a.name.localeCompare(b.name));
  const files=node.files.slice().sort((a,b)=>a.name.localeCompare(b.name));
  for(const d of dirs){
    const det=document.createElement('details');
    det.className='tree-folder'; if(depth===0) det.open=true;
    const sum=document.createElement('summary');
    sum.append(h('span',{class:'ico',text:'▸'}),h('span',{text:d.name}));
    det.append(sum);
    const inner=h('div',{class:'tree-inner'});
    renderTreeNodes(d,depth+1,inner);
    det.append(inner);
    out.append(det);
  }
  for(const f of files){
    out.append(h('a',{class:'tree-file'+(f.path===S.current?' active':''),href:'#/'+encodeURIComponent(f.path),title:f.path,onclick:()=>{ if(isMobile()) toggleSidebar(false); }},
      h('span',{class:'ico',text:/\.canvas$/i.test(f.name)?'◫':'▤'}),
      h('span',{class:'tree-label',text:f.name.replace(/\.(md|markdown|canvas)$/i,'')})));
  }
}

/* ---------------- note view ---------------- */
function renderNote(){
  const path=S.current, n=S.notes.get(path); if(!n) return;
  const main=$('#main'); main.innerHTML='';
  const head=h('div',{class:'note-head'},
    h('div',{class:'note-titles'},
      h('h1',{class:'note-title',text:titleOf(path)}),
      h('div',{class:'note-path',text:path+' · '+wordCount(n.text)+' words'})),
    h('div',{class:'note-actions'},
      h('button',{class:'btn small'+(S.view==='edit'?' primary':''),text:S.view==='edit'?'Done':'Edit',onclick:toggleEdit}),
      h('button',{class:'btn small ghost',text:'⋯',onclick:noteMenu})));
  const body=h('div',{class:'note-body'});
  if(S.view==='edit'){
    body.classList.add('editing');
    const ta=h('textarea',{class:'editor',spellcheck:'false',autocorrect:'off',autocapitalize:'off'});
    ta.value=n.text||'';
    const bar=h('div',{class:'suggest hidden'});
    const wide=window.innerWidth>980;
    let pv=null, pvTimer=null;
    const paintPreview=()=>{ if(pv) pv.innerHTML=renderMarkdown(n.text); };
    ta.addEventListener('input',()=>{
      n.text=ta.value; queueSave(path);
      const pc=document.querySelector('#main .note-path');
      if(pc) pc.textContent=path+' · '+wordCount(ta.value)+' words';
      updateSuggest(ta,bar);
      if(pv){ clearTimeout(pvTimer); pvTimer=setTimeout(paintPreview,220); }
    });
    ta.addEventListener('keydown',e=>{
      if(handleSuggestKey(e,ta,bar)) return;
      if(e.key==='Tab'){
        e.preventDefault(); const st=ta.selectionStart;
        ta.setRangeText('  ',st,ta.selectionEnd,'end'); ta.dispatchEvent(new Event('input')); return;
      }
      if(e.key==='Enter'&&!e.shiftKey){ maybeContinueList(e,ta); }
    });
    ta.addEventListener('blur',()=>flushSaves());
    ta.addEventListener('click',()=>updateSuggest(ta,bar));
    const tb=editorToolbar(ta);
    if(wide){
      pv=h('div',{class:'split-preview md'});
      body.append(h('div',{class:'split'},h('div',{class:'split-edit'},tb,bar,ta),pv));
      paintPreview();
    }else{
      body.append(tb,bar,ta);
    }
    main.append(head,body);
    setTimeout(()=>ta.focus(),10);
  }else{
    const art=h('article',{class:'md'});
    art.innerHTML=renderMarkdown(n.text);
    Array.from(art.querySelectorAll('input[type=checkbox]')).forEach(c=>{ c.disabled=false; });
    art.append(backlinksPanel(path));
    art.addEventListener('change',e=>{
      if(e.target&&e.target.matches&&e.target.matches('input[type=checkbox]')) toggleTask(path,e.target);
    });
    body.append(art);
    main.append(head,body);
  }
  markActive();
}

function toggleEdit(){
  if(S.pane!=='note'||/\.canvas$/i.test(S.current||'')) return;
  if(S.view==='edit'){ flushSaves(); buildIndex(); renderSidebar(); S.view='read'; }
  else S.view='edit';
  renderNote();
}


function wordCount(t){ const m=String(t||'').trim().match(/\S+/g); return m?m.length:0; }
function firstLine(t){ const l=String(t||'').split('\n').find(x=>x.trim()&&!x.trim().startsWith('#')); return (l||'').trim().slice(0,120); }

let suggestState={items:[],sel:0,start:0};
function updateSuggest(ta,bar){
  const before=ta.value.slice(0,ta.selectionStart);
  const m=before.match(/\[\[([^\[\]\n]*)$/);
  if(!m){ bar.classList.add('hidden'); bar.innerHTML=''; suggestState.items=[]; return; }
  const q=m[1].toLowerCase();
  const items=[];
  for(const p of S.notes.keys()){
    if(!/\.md$/i.test(p)) continue;
    const t=titleOf(p);
    if(!q||t.toLowerCase().includes(q)) items.push({title:t,path:p});
    if(items.length>=8) break;
  }
  suggestState={items:items,sel:0,start:ta.selectionStart-m[0].length};
  bar.innerHTML='';
  if(!items.length){ bar.classList.add('hidden'); return; }
  items.forEach((it,i)=>{
    bar.append(h('button',{class:i===0?'sel':'',text:it.title,
      onmousedown:e=>{ e.preventDefault(); insertSuggest(ta,bar,i); }}));
  });
  bar.classList.remove('hidden');
}
function insertSuggest(ta,bar,idx){
  const it=suggestState.items[idx]; if(!it) return;
  const caret=ta.selectionStart, text=ta.value, start=suggestState.start;
  const insert='[['+it.title+']]';
  ta.value=text.slice(0,start)+insert+text.slice(caret);
  const pos=start+insert.length;
  ta.setSelectionRange(pos,pos);
  bar.classList.add('hidden'); suggestState.items=[];
  ta.dispatchEvent(new Event('input')); ta.focus();
}
function handleSuggestKey(e,ta,bar){
  if(bar.classList.contains('hidden')||!suggestState.items.length) return false;
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
    e.preventDefault();
    const n=suggestState.items.length;
    suggestState.sel=(suggestState.sel+(e.key==='ArrowDown'?1:-1)+n)%n;
    Array.from(bar.children).forEach((b,i)=>b.classList.toggle('sel',i===suggestState.sel));
    return true;
  }
  if(e.key==='Enter'||e.key==='Tab'){ e.preventDefault(); insertSuggest(ta,bar,suggestState.sel); return true; }
  if(e.key==='Escape'){ bar.classList.add('hidden'); return true; }
  return false;
}
function maybeContinueList(e,ta){
  const v=ta.value, st=ta.selectionStart;
  const lineStart=v.lastIndexOf('\n',st-1)+1;
  const line=v.slice(lineStart,st);
  const m=line.match(/^(\s*)(- \[[ xX]\] |[-*+] |\d+\. )(.*)$/);
  if(!m) return;
  if(!m[3].trim()){
    e.preventDefault();
    ta.value=v.slice(0,lineStart)+v.slice(st);
    ta.setSelectionRange(lineStart,lineStart);
    ta.dispatchEvent(new Event('input'));
    return;
  }
  e.preventDefault();
  let next=m[1]+m[2];
  if(/^\d+\. $/.test(m[2])) next=m[1]+(parseInt(m[2],10)+1)+'. ';
  if(/^- \[[ xX]\] $/.test(m[2])) next=m[1]+'- [ ] ';
  const ins='\n'+next;
  ta.value=v.slice(0,st)+ins+v.slice(st);
  ta.setSelectionRange(st+ins.length,st+ins.length);
  ta.dispatchEvent(new Event('input'));
}
function toggleTask(path,box){
  const n=S.notes.get(path); if(!n) return;
  const all=Array.from(document.querySelectorAll('#main .md input[type=checkbox]'));
  const idx=all.indexOf(box); if(idx<0) return;
  let i=0;
  n.text=String(n.text||'').replace(/^(\s*[-*+] )\[([ xX])\]/gm,(m,pre)=>{
    if(i++===idx) return pre+(box.checked?'[x]':'[ ]');
    return m;
  });
  queueSave(path);
  setSaveState('Saving…');
}
function setTheme(t){
  try{
    if(t==='light') document.documentElement.setAttribute('data-theme','light');
    else document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('slate.theme',t);
  }catch(e){}
}

function editorToolbar(ta){
  const fire=()=>ta.dispatchEvent(new Event('input'));
  const wrapSel=(pre,post,ph)=>{
    const s=ta.selectionStart,e=ta.selectionEnd,v=ta.value;
    const sel=v.slice(s,e)||ph||'';
    ta.value=v.slice(0,s)+pre+sel+post+v.slice(e);
    ta.selectionStart=s+pre.length; ta.selectionEnd=s+pre.length+sel.length;
    ta.focus(); fire();
  };
  const prefix=(pre)=>{
    const s=ta.selectionStart,e=ta.selectionEnd,v=ta.value;
    const ls=v.lastIndexOf('\n',s-1)+1;
    const le=v.indexOf('\n',e); const end=le===-1?v.length:le;
    const block=v.slice(ls,end).split('\n').map(l=>pre+l).join('\n');
    ta.value=v.slice(0,ls)+block+v.slice(end);
    ta.selectionStart=ls; ta.selectionEnd=ls+block.length;
    ta.focus(); fire();
  };
  const B=(label,title,fn)=>h('button',{title:title,text:label,onclick:e=>{e.preventDefault();fn();}});
  return h('div',{class:'toolbar'},
    B('H1','Heading 1',()=>prefix('# ')),
    B('H2','Heading 2',()=>prefix('## ')),
    B('B','Bold',()=>wrapSel('**','**','bold')),
    B('I','Italic',()=>wrapSel('*','*','italic')),
    B('•','Bullet list',()=>prefix('- ')),
    B('☑','Task',()=>prefix('- [ ] ')),
    B('1.','Numbered list',()=>prefix('1. ')),
    B('❝','Quote',()=>prefix('> ')),
    B('<>','Code',()=>wrapSel('`','`','code')),
    B('[[ ]]','Link to note',()=>wrapSel('[[',']]','Note name')),
    B('🔗','Link',()=>wrapSel('[','](https://)','text')),
    B('#','Tag',()=>wrapSel(' #','','tag')),
    B('—','Divider',()=>wrapSel('\n---\n','','')));
}

function contextFor(text,path){
  const base=titleOf(path);
  const lines=String(text||'').split('\n');
  for(const line of lines){
    if(line.indexOf('[[')>=0&&line.toLowerCase().indexOf(base.toLowerCase())>=0){
      return line.trim()
        .replace(/^(?:[-*+]\s+|\d+\.\s+|>\s*|#+\s*)+/,'')
        .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g,'$2')
        .replace(/\[\[([^\]]+)\]\]/g,'$1')
        .replace(/[*_`]/g,'')
        .trim().slice(0,110);
    }
  }
  return '';
}

function backlinksPanel(path){
  const wrap=h('div',{class:'backlinks'});
  const bl=Array.from(S.index.backlinks.get(path)||[]).sort();
  wrap.append(h('h3',{text:'Linked mentions ('+bl.length+')'}));
  if(!bl.length) wrap.append(h('div',{class:'empty',text:'No other note links here yet.'}));
  for(const p of bl){
    const n=S.notes.get(p);
    wrap.append(h('a',{class:'bl-item',href:'#/'+encodeURIComponent(p)},
      h('span',{text:titleOf(p)}),
      h('span',{class:'bl-ctx',text:contextFor(n?n.text:'',path)})));
  }
  return wrap;
}

function renderSkeleton(){
  const main=$('#main'); if(!main) return;
  main.innerHTML='';
  const box=h('div',{class:'skeleton'});
  for(const w of [55,92,84,88,60,90,72,40]) box.append(h('div',{class:'sk-line',style:'width:'+w+'%'}));
  main.append(box);
}

function renderEmpty(){
  const main=$('#main'); main.innerHTML='';
  main.append(h('div',{class:'md'},
    h('h1',{text:'Empty vault'}),
    h('p',{text:'This repo has no notes yet.'}),
    h('button',{class:'btn primary',text:'Create your first note',onclick:()=>newNoteDialog()})));
}

function noteMenu(){
  const path=S.current; if(!path) return;
  const item=(label,fn)=>h('button',{class:'btn ghost',style:'width:100%;text-align:left;margin-bottom:6px',text:label,onclick:()=>{closeModal();fn();}});
  modal(h('div',{class:'modal'},
    h('h2',{text:titleOf(path)}),
    h('p',{class:'empty',text:path}),
    /(\.canvas)$/i.test(path)?null:item(S.view==='edit'?'Read mode':'Edit mode',toggleEdit),
    item('Rename or move',()=>renameNote(path)),
    item('Delete',()=>deleteNote(path)),
    h('div',{class:'row'},h('button',{class:'btn ghost',text:'Close',onclick:closeModal}))));
}

/* ---------------- new note / search ---------------- */
function newNoteDialog(kind){
  kind=kind||'md';
  const input=h('input',{class:'qs-input',placeholder:kind==='canvas'?'Maps/Year map':'Projects/new idea',autocapitalize:'off',spellcheck:'false'});
  const submit=()=>{
    let v=input.value.trim();
    if(!v){ toast('Give it a name'); return; }
    if(!/\.(md|markdown|canvas)$/i.test(v)) v+=(kind==='canvas'?'.canvas':'.md');
    closeModal(); createNote(v);
  };
  input.addEventListener('keydown',e=>{ if(e.key==='Enter') submit(); });
  modal(h('div',{class:'modal'},
    h('h2',{text:kind==='canvas'?'New canvas':'New note'}),
    h('p',{class:'empty',text:kind==='canvas'?'A free canvas for maps, trees and flowcharts.':'Folders are allowed: Projects/Ideas.md'}),
    input,
    h('div',{class:'row'},
      h('button',{class:'btn ghost',text:'Cancel',onclick:closeModal}),
      h('button',{class:'btn primary',text:'Create',onclick:submit}))));
  setTimeout(()=>input.focus(),40);
}

function openSearch(){
  const input=h('input',{class:'qs-input',placeholder:'Search notes and text…',autocapitalize:'off',spellcheck:'false'});
  const list=h('div',{class:'qs-list'});
  modal(h('div',{class:'modal'},input,list));
  let items=[],sel=0;
  function renderList(){
    const q=input.value.trim().toLowerCase();
    items=[];
    for(const [p,n] of S.notes){
      const t=n.text||'';
      const inTitle=p.toLowerCase().includes(q);
      const idx=q?t.toLowerCase().indexOf(q):-1;
      if(!q||inTitle||idx>=0){
        let snip='';
        if(idx>=0){ const a=Math.max(0,idx-30),b=Math.min(t.length,idx+q.length+60); snip=(a>0?'…':'')+t.slice(a,b).replace(/\n/g,' ')+'…'; }
        items.push({path:p,snip});
      }
      if(items.length>60) break;
    }
    if(!q) items=items.slice(0,40);
    sel=0; paint();
  }
  function paint(){
    list.innerHTML='';
    if(!items.length){ list.append(h('div',{class:'empty',text:'Nothing matches.'})); return; }
    items.forEach((it,i)=>{
      const row=h('div',{class:'qs-item'+(i===sel?' sel':''),onclick:()=>{ closeModal(); go(it.path); }},
        h('div',{},h('div',{text:titleOf(it.path)}),h('div',{class:'p',text:it.path})),
        h('div',{class:'p',text:it.snip||''}));
      list.append(row);
    });
  }
  input.addEventListener('input',renderList);
  input.addEventListener('keydown',e=>{
    if(e.key==='ArrowDown'){ e.preventDefault(); sel=Math.min(sel+1,items.length-1); paint(); }
    else if(e.key==='ArrowUp'){ e.preventDefault(); sel=Math.max(sel-1,0); paint(); }
    else if(e.key==='Enter'){ const it=items[sel]; if(it){ closeModal(); go(it.path); } }
  });
  renderList();
  setTimeout(()=>input.focus(),40);
}

/* ---------------- canvas ---------------- */
const uid=()=>Math.random().toString(36).slice(2,10);

function saveCanvas(){
  const c=S.canvas; if(!c) return;
  const n=S.notes.get(c.path); if(!n) return;
  n.text=JSON.stringify(c.data,null,2);
  queueSave(c.path);
}
function applyCanvasTransform(){
  const c=S.canvas; const w=$('#cworld'); if(!c||!w) return;
  w.style.transform='translate('+c.tx+'px,'+c.ty+'px) scale('+c.scale+')';
}
function zoomCanvasAt(mx,my,f){
  const c=S.canvas; const ns=Math.min(2.5,Math.max(.25,c.scale*f)); const k=ns/c.scale;
  c.tx=mx-(mx-c.tx)*k; c.ty=my-(my-c.ty)*k; c.scale=ns; applyCanvasTransform();
}
function zoomCenter(f){
  const vp=$('#cvp'); if(!vp) return; const r=vp.getBoundingClientRect();
  zoomCanvasAt(r.width/2,r.height/2,f);
}
function fitCanvas(){
  const c=S.canvas; if(!c||!c.data.nodes.length){ if(c){c.scale=1;c.tx=60;c.ty=60;applyCanvasTransform();} return; }
  let minX=1e9,minY=1e9,maxX=-1e9,maxY=-1e9;
  for(const n of c.data.nodes){
    minX=Math.min(minX,n.x); minY=Math.min(minY,n.y);
    maxX=Math.max(maxX,n.x+(n.width||260)); maxY=Math.max(maxY,n.y+(n.height||140));
  }
  const vp=$('#cvp'); const r=vp.getBoundingClientRect();
  const pad=40;
  const s=Math.min((r.width-pad*2)/(maxX-minX||1),(r.height-pad*2)/(maxY-minY||1),1.2);
  c.scale=Math.max(.25,s);
  c.tx=pad-minX*c.scale; c.ty=pad-minY*c.scale;
  applyCanvasTransform();
}
function sidePoint(n,side){
  const cx=n.x+(n.width||260)/2, cy=n.y+(n.height||140)/2;
  if(side==='right') return {x:n.x+(n.width||260),y:cy};
  if(side==='top') return {x:cx,y:n.y};
  if(side==='bottom') return {x:cx,y:n.y+(n.height||140)};
  return {x:n.x,y:cy};
}
function drawEdges(){
  const c=S.canvas; if(!c) return;
  const svg=$('.canvas-edges'); if(!svg) return;
  svg.innerHTML='';
  const OFF=5000;
  for(const e of c.data.edges){
    const a=c.data.nodes.find(n=>n.id===e.fromNode), b=c.data.nodes.find(n=>n.id===e.toNode);
    if(!a||!b) continue;
    const p1=sidePoint(a,e.fromSide||'right'), p2=sidePoint(b,e.toSide||'left');
    const dx=Math.max(40,Math.abs(p2.x-p1.x)/2);
    const d='M '+(p1.x+OFF)+' '+(p1.y+OFF)+' C '+(p1.x+OFF+dx)+' '+(p1.y+OFF)+', '+(p2.x+OFF-dx)+' '+(p2.y+OFF)+', '+(p2.x+OFF)+' '+(p2.y+OFF);
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d',d);
    svg.append(path);
  }
}
function markCanvasSel(){
  const c=S.canvas; if(!c) return;
  $$('#cnodes .cnode').forEach(el=>el.classList.toggle('sel',el.dataset.id===c.sel));
}
function editCanvasText(nd,body){
  const ta=document.createElement('textarea');
  ta.value=nd.text||'';
  body.innerHTML=''; body.append(ta); ta.focus();
  ta.setSelectionRange(ta.value.length,ta.value.length);
  const done=()=>{ nd.text=ta.value; saveCanvas(); renderCanvasNodes(); };
  ta.addEventListener('blur',done);
  ta.addEventListener('keydown',e=>{ if(e.key==='Escape'){ ta.blur(); } });
}
function addCanvasNode(kind,extra){
  const c=S.canvas; if(!c) return null;
  const vp=$('#cvp'); const r=vp?vp.getBoundingClientRect():{width:360,height:600};
  const x=Math.round(((r.width/2)-c.tx)/c.scale-130+Math.random()*40);
  const y=Math.round(((r.height/2)-c.ty)/c.scale-70+Math.random()*40);
  const nd=Object.assign({id:uid(),type:kind,x:x,y:y,width:260,height:140},extra||{});
  if(kind==='text'&&nd.text===undefined) nd.text='';
  c.data.nodes.push(nd); c.sel=nd.id;
  saveCanvas(); renderCanvasNodes();
  return nd;
}
function pickNoteForCanvas(){
  const input=h('input',{class:'qs-input',placeholder:'Find a note…',autocapitalize:'off'});
  const list=h('div',{class:'qs-list'});
  const paint=()=>{
    const q=input.value.trim().toLowerCase();
    list.innerHTML='';
    const paths=Array.from(S.notes.keys()).filter(p=>/\.md$/i.test(p)&&(!q||p.toLowerCase().includes(q))).slice(0,40);
    if(!paths.length) list.append(h('div',{class:'empty',text:'No notes match.'}));
    for(const p of paths){
      list.append(h('div',{class:'qs-item',onclick:()=>{
        closeModal(); addCanvasNode('file',{file:p,width:280,height:200});
      }},h('div',{text:titleOf(p)}),h('div',{class:'p',text:p})));
    }
  };
  input.addEventListener('input',paint);
  modal(h('div',{class:'modal'},h('h2',{text:'Add a note card'}),input,list));
  paint(); setTimeout(()=>input.focus(),40);
}
function toggleConnect(){
  const c=S.canvas; if(!c) return;
  c.connect=!c.connect; c.connectFrom=null;
  const btn=$('#cConnect');
  if(btn) btn.classList.toggle('primary',!!c.connect);
  toast(c.connect?'Tap the first card, then the second':'Connect mode off');
}
function handleConnectClick(id){
  const c=S.canvas;
  if(!c.connectFrom){ c.connectFrom=id; toast('Now tap the card it should point to'); return; }
  if(c.connectFrom===id){ c.connectFrom=null; toast('Pick a different card'); return; }
  if(!c.data.edges.some(e=>e.fromNode===c.connectFrom&&e.toNode===id)){
    c.data.edges.push({id:uid(),fromNode:c.connectFrom,fromSide:'right',toNode:id,toSide:'left'});
  }
  c.connectFrom=null; c.connect=false;
  const btn=$('#cConnect'); if(btn) btn.classList.remove('primary');
  saveCanvas(); drawEdges(); toast('Connected');
}
function deleteCanvasSel(){
  const c=S.canvas; if(!c||!c.sel){ toast('Select a card first'); return; }
  c.data.nodes=c.data.nodes.filter(n=>n.id!==c.sel);
  c.data.edges=c.data.edges.filter(e=>e.fromNode!==c.sel&&e.toNode!==c.sel);
  c.sel=null; saveCanvas(); renderCanvasNodes();
}

function renderCanvasNodes(){
  const c=S.canvas; if(!c) return;
  const layer=$('#cnodes'); if(!layer) return;
  layer.innerHTML='';
  for(const nd of c.data.nodes){
    const isFile=nd.type==='file';
    const node=h('div',{class:'cnode'+(c.sel===nd.id?' sel':'')});
    node.dataset.id=nd.id;
    node.style.left=nd.x+'px'; node.style.top=nd.y+'px';
    node.style.width=(nd.width||260)+'px'; node.style.height=(nd.height||140)+'px';
    const head=h('div',{class:'cnode-head'},
      h('span',{class:'ct',text:isFile?titleOf(nd.file||''):'Text'}),
      h('span',{class:'cnode-tag',text:isFile?'note':'text'}));
    const body=h('div',{class:'cnode-body md-mini'});
    if(isFile){
      const p=resolveLink(nd.file)||nd.file;
      const t=(S.notes.get(p)||{}).text||'';
      body.innerHTML=renderMarkdown(t.slice(0,900));
    }else{
      body.innerHTML=nd.text?renderMarkdown(nd.text):'<span class="empty">Tap twice to type</span>';
    }
    node.append(head,body,h('div',{class:'cnode-resize'}));
    head.addEventListener('pointerdown',e=>{
      if(e.button&&e.button!==0) return;
      e.preventDefault(); e.stopPropagation();
      c.sel=nd.id; markCanvasSel();
      const start={x:e.clientX,y:e.clientY,nx:nd.x,ny:nd.y};
      let moved=false;
      const move=ev=>{
        const dx=(ev.clientX-start.x)/c.scale, dy=(ev.clientY-start.y)/c.scale;
        if(Math.abs(dx)>1||Math.abs(dy)>1) moved=true;
        nd.x=Math.round(start.nx+dx); nd.y=Math.round(start.ny+dy);
        node.style.left=nd.x+'px'; node.style.top=nd.y+'px'; drawEdges();
      };
      const up=()=>{
        window.removeEventListener('pointermove',move); window.removeEventListener('pointerup',up);
        if(moved) saveCanvas();
        else if(c.connect) handleConnectClick(nd.id);
      };
      window.addEventListener('pointermove',move); window.addEventListener('pointerup',up);
    });
    node.querySelector('.cnode-resize').addEventListener('pointerdown',e=>{
      e.stopPropagation(); e.preventDefault();
      const start={x:e.clientX,y:e.clientY,w:nd.width||260,h:nd.height||140};
      const move=ev=>{
        nd.width=Math.max(150,Math.round(start.w+(ev.clientX-start.x)/c.scale));
        nd.height=Math.max(80,Math.round(start.h+(ev.clientY-start.y)/c.scale));
        node.style.width=nd.width+'px'; node.style.height=nd.height+'px'; drawEdges();
      };
      const up=()=>{ window.removeEventListener('pointermove',move); window.removeEventListener('pointerup',up); saveCanvas(); };
      window.addEventListener('pointermove',move); window.addEventListener('pointerup',up);
    });
    node.addEventListener('click',e=>{
      if(e.target.closest('.cnode-resize')) return;
      if(c.connect){ handleConnectClick(nd.id); return; }
      const wasSel=c.sel===nd.id;
      c.sel=nd.id; markCanvasSel();
      if(wasSel&&!isFile){ editCanvasText(nd,body); }
      if(wasSel&&isFile){ const p=resolveLink(nd.file); if(p) go(p); }
    });
    node.addEventListener('dblclick',e=>{
      if(isFile){ const p=resolveLink(nd.file); if(p) go(p); }
      else editCanvasText(nd,body);
    });
    layer.append(node);
  }
  drawEdges();
}

function bindCanvasEvents(vp){
  const c=S.canvas;
  const pts=new Map();
  let pinch=null;
  function dist(){ const a=Array.from(pts.values()); return Math.hypot(a[0].x-a[1].x,a[0].y-a[1].y); }
  function mid(){ const a=Array.from(pts.values()); const r=vp.getBoundingClientRect(); return {x:(a[0].x+a[1].x)/2-r.left,y:(a[0].y+a[1].y)/2-r.top}; }
  vp.addEventListener('pointerdown',e=>{
    pts.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if(pts.size===2){ pinch={d:dist(),scale:c.scale,m:mid()}; return; }
    if(pts.size>2) return;
    if(e.target.closest('.cnode')) return;
    if(e.button&&e.button!==0) return;
    const start={x:e.clientX,y:e.clientY,tx:c.tx,ty:c.ty};
    vp.style.cursor='grabbing';
    const move=ev=>{
      if(pinch) return;
      c.tx=start.tx+(ev.clientX-start.x); c.ty=start.ty+(ev.clientY-start.y); applyCanvasTransform();
    };
    const up=()=>{ vp.style.cursor=''; window.removeEventListener('pointermove',move); window.removeEventListener('pointerup',up); };
    window.addEventListener('pointermove',move); window.addEventListener('pointerup',up);
  });
  vp.addEventListener('pointermove',e=>{
    if(!pts.has(e.pointerId)) return;
    pts.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if(pinch&&pts.size>=2){
      const d=dist(); if(!pinch.d) return;
      const f=d/pinch.d; const ns=Math.min(2.5,Math.max(.25,pinch.scale*f)); const k=ns/c.scale;
      c.tx=pinch.m.x-(pinch.m.x-c.tx)*k; c.ty=pinch.m.y-(pinch.m.y-c.ty)*k; c.scale=ns;
      applyCanvasTransform();
    }
  });
  const drop=e=>{ pts.delete(e.pointerId); if(pts.size<2) pinch=null; };
  vp.addEventListener('pointerup',drop);
  vp.addEventListener('pointercancel',drop);
  vp.addEventListener('wheel',e=>{
    e.preventDefault();
    const r=vp.getBoundingClientRect();
    zoomCanvasAt(e.clientX-r.left,e.clientY-r.top,e.deltaY<0?1.12:1/1.12);
  },{passive:false});
}

function renderCanvas(){
  const path=S.current; const n=S.notes.get(path); if(!n) return;
  let data=null;
  try{ data=JSON.parse(n.text||'{}'); }catch(e){ data=null; }
  if(!data||!Array.isArray(data.nodes)) data={nodes:[],edges:[]};
  if(!Array.isArray(data.edges)) data.edges=[];
  S.canvas={path,data,scale:1,tx:60,ty:60,sel:null,connect:false,connectFrom:null};
  const main=$('#main'); main.innerHTML='';
  const head=h('div',{class:'note-head'},
    h('div',{class:'note-titles'},
      h('h1',{class:'note-title',text:titleOf(path)}),
      h('div',{class:'note-path',text:'Canvas · '+data.nodes.length+' cards'})),
    h('div',{class:'note-actions'},
      h('button',{class:'btn small',text:'Fit',onclick:fitCanvas}),
      h('button',{class:'btn small ghost',text:'⋯',onclick:noteMenu})));
  const vp=h('div',{class:'canvas-viewport',id:'cvp'});
  const world=h('div',{class:'canvas-world',id:'cworld'});
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','canvas-edges');
  svg.style.cssText='position:absolute;left:-5000px;top:-5000px;width:10000px;height:10000px;overflow:visible;pointer-events:none';
  const layer=h('div',{class:'canvas-nodes',id:'cnodes'});
  world.append(svg,layer); vp.append(world);
  const tools=h('div',{class:'canvas-tools'},
    h('button',{class:'btn small',text:'+ Text',onclick:()=>{ const nd=addCanvasNode('text'); const el=$('#cnodes .cnode[data-id="'+nd.id+'"]'); if(el) editCanvasText(nd,el.querySelector('.cnode-body')); }}),
    h('button',{class:'btn small',text:'+ Note',onclick:pickNoteForCanvas}),
    h('button',{class:'btn small',id:'cConnect',text:'Connect',onclick:toggleConnect}),
    h('button',{class:'btn small',text:'Delete',onclick:deleteCanvasSel}),
    h('button',{class:'btn small',text:'−',onclick:()=>zoomCenter(1/1.2)}),
    h('button',{class:'btn small',text:'+',onclick:()=>zoomCenter(1.2)}));
  const hint=h('div',{class:'canvas-hint',text:'Drag cards · tap a card twice to edit text · drag background to pan · pinch/scroll to zoom'});
  main.append(head,h('div',{class:'canvas-wrap'},vp,tools,hint));
  applyCanvasTransform(); renderCanvasNodes(); bindCanvasEvents(vp); fitCanvas();
  markActive();
}

/* ---------------- graph ---------------- */
function renderGraph(){
  S.pane='graph'; S.canvas=null;
  const main=$('#main'); main.innerHTML='';
  const wrap=h('div',{class:'graph-wrap'});
  const cv=h('canvas',{class:'graph-canvas'});
  const g=makeGraph(cv);
  const bar=h('div',{class:'graph-bar'},
    h('span',{class:'graph-title',text:S.notes.size+' notes'}),
    h('button',{class:'btn small',text:'Re-layout',onclick:()=>{ g.reset(); }}),
    h('button',{class:'btn small ghost',text:'Back',onclick:()=>{ if(S.current) openNote(S.current); else go(defaultNote()||''); }}));
  wrap.append(cv,bar); main.append(wrap);
  S.graph=g; g.init();
}

function makeGraph(cv){
  const nodes=Array.from(S.notes.keys()).map(p=>({id:p,label:titleOf(p),x:0,y:0,vx:0,vy:0,deg:0}));
  const idx=new Map(nodes.map((n,i)=>[n.id,i]));
  const links=[];
  for(const [p,outs] of S.index.links){
    if(!idx.has(p)) continue;
    for(const q of outs){ if(idx.has(q)) links.push({a:idx.get(p),b:idx.get(q)}); }
  }
  for(const l of links){ nodes[l.a].deg++; nodes[l.b].deg++; }
  let W=600,H=600,dpr=Math.min(2,window.devicePixelRatio||1);
  const st={scale:1,tx:0,ty:0,drag:null,raf:0};

  function layout(){
    const n=nodes.length; const R=Math.min(320,60+n*12);
    nodes.forEach((nd,i)=>{ const a=i/n*Math.PI*2; nd.x=Math.cos(a)*R+(Math.random()-.5)*20; nd.y=Math.sin(a)*R+(Math.random()-.5)*20; });
    for(let it=0;it<320;it++){
      for(let i=0;i<n;i++){
        for(let j=i+1;j<n;j++){
          const a=nodes[i],b=nodes[j];
          let dx=b.x-a.x,dy=b.y-a.y; let d2=dx*dx+dy*dy||.01;
          if(d2>90000) continue;
          const d=Math.sqrt(d2); const f=1800/d2;
          const fx=dx/d*f, fy=dy/d*f;
          a.x-=fx; a.y-=fy; b.x+=fx; b.y+=fy;
        }
      }
      for(const l of links){
        const a=nodes[l.a],b=nodes[l.b];
        const dx=b.x-a.x,dy=b.y-a.y; const d=Math.hypot(dx,dy)||.01;
        const k=(d-130)*0.03;
        const fx=dx/d*k, fy=dy/d*k;
        a.x+=fx; a.y+=fy; b.x-=fx; b.y-=fy;
      }
      for(const nd of nodes){ nd.x*=0.995; nd.y*=0.995; }
    }
  }
  function size(){
    const r=cv.getBoundingClientRect();
    W=r.width||600; H=r.height||600;
    cv.width=Math.round(W*dpr); cv.height=Math.round(H*dpr);
    cv.style.width=W+'px'; cv.style.height=H+'px';
  }
  function toScreen(x,y){ return [W/2+x*st.scale+st.tx, H/2+y*st.scale+st.ty]; }
  function toWorld(sx,sy){ return [(sx-W/2-st.tx)/st.scale, (sy-H/2-st.ty)/st.scale]; }

  function draw(){
    const ctx=cv.getContext('2d');
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,W,H);
    ctx.lineWidth=1;
    ctx.strokeStyle='rgba(139,124,246,.35)';
    for(const l of links){
      const a=nodes[l.a],b=nodes[l.b];
      const p1=toScreen(a.x,a.y), p2=toScreen(b.x,b.y);
      ctx.beginPath(); ctx.moveTo(p1[0],p1[1]); ctx.lineTo(p2[0],p2[1]); ctx.stroke();
    }
    for(const nd of nodes){
      const p=toScreen(nd.x,nd.y);
      const r=Math.min(16,5+nd.deg*1.6);
      const active=nd.id===S.current;
      ctx.beginPath(); ctx.arc(p[0],p[1],r,0,Math.PI*2);
      ctx.fillStyle=active?'#c4b5fd':'#8b7cf6'; ctx.fill();
      if(active){ ctx.strokeStyle='#fff'; ctx.lineWidth=2; ctx.stroke(); ctx.lineWidth=1; }
      if(st.scale>0.55||active){
        ctx.fillStyle=active?'#fff':'#b9bdc7';
        ctx.font='12px -apple-system,system-ui,sans-serif';
        ctx.fillText(nd.label,p[0]+r+4,p[1]+4);
      }
    }
  }
  function hit(sx,sy){
    let best=null,bd=1e9;
    for(const nd of nodes){
      const p=toScreen(nd.x,nd.y);
      const d=Math.hypot(p[0]-sx,p[1]-sy);
      if(d<bd){ bd=d; best=nd; }
    }
    return bd<26?best:null;
  }
  function init(){
    size(); layout(); st.tx=0; st.ty=0; st.scale=Math.min(1.2,Math.max(.4,Math.min(W,H)/(600))); draw();
    const ro=new ResizeObserver(()=>{ size(); draw(); });
    ro.observe(cv.parentElement);
    cv.addEventListener('pointerdown',e=>{
      const r=cv.getBoundingClientRect();
      const sx=e.clientX-r.left, sy=e.clientY-r.top;
      const nd=hit(sx,sy);
      st.drag={sx,sy,tx:st.tx,ty:st.ty,node:nd,moved:false,ox:sx,oy:sy};
      if(nd){ const w=toWorld(sx,sy); nd.dx=nd.x-w[0]; nd.dy=nd.y-w[1]; }
      cv.setPointerCapture&&cv.setPointerCapture(e.pointerId);
    });
    cv.addEventListener('pointermove',e=>{
      if(!st.drag) return;
      const r=cv.getBoundingClientRect();
      const sx=e.clientX-r.left, sy=e.clientY-r.top;
      if(Math.abs(sx-st.drag.sx)>3||Math.abs(sy-st.drag.sy)>3) st.drag.moved=true;
      if(st.drag.node){
        const w=toWorld(sx,sy);
        st.drag.node.x=w[0]+st.drag.node.dx; st.drag.node.y=w[1]+st.drag.node.dy;
      }else{
        st.tx=st.drag.tx+(sx-st.drag.sx); st.ty=st.drag.ty+(sy-st.drag.sy);
      }
      draw();
    });
    const end=e=>{
      if(!st.drag) return;
      const d=st.drag; st.drag=null;
      if(!d.moved&&d.node) go(d.node.id);
    };
    cv.addEventListener('pointerup',end);
    cv.addEventListener('pointercancel',end);
    cv.addEventListener('wheel',e=>{
      e.preventDefault();
      const r=cv.getBoundingClientRect();
      const mx=e.clientX-r.left-W/2-st.tx, my=e.clientY-r.top-H/2-st.ty;
      const f=e.deltaY<0?1.12:1/1.12;
      const ns=Math.min(2.5,Math.max(.2,st.scale*f)); const k=ns/st.scale;
      st.tx-=mx*(k-1); st.ty-=my*(k-1); st.scale=ns; draw();
    },{passive:false});
  }
  return {init,draw,reset(){ layout(); st.scale=1; st.tx=0; st.ty=0; draw(); }};
}

/* ---------------- boot ---------------- */
function showApp(){
  $('#boot').classList.add('hidden');
  $('#connectScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderTopbar(); renderSidebar();
}

function onKey(e){
  const meta=e.metaKey||e.ctrlKey;
  if(meta&&(e.key==='k'||e.key==='K')){ e.preventDefault(); openSearch(); }
  else if(meta&&(e.key==='s'||e.key==='S')){ e.preventDefault(); flushSaves(); toast('Saved'); }
  else if(meta&&(e.key==='e'||e.key==='E')){ e.preventDefault(); toggleEdit(); }
  else if(e.key==='Escape'){
    if(!$('#modalRoot').classList.contains('hidden')) closeModal();
    else if(isMobile()) toggleSidebar(false);
  }
}

function boot(){
  if(!window.marked){ $('#boot').textContent='Markdown engine failed to load. Reload the page.'; return; }
  try{ marked.setOptions({gfm:true,breaks:true}); }catch(e){}
  window.addEventListener('hashchange',()=>route());
  window.addEventListener('beforeunload',()=>{ if(S.dirty.size) flushSaves(); });
  document.addEventListener('visibilitychange',()=>{ if(document.hidden&&S.dirty.size) flushSaves(); });
  document.addEventListener('keydown',onKey);
  const scrim=$('#scrim'); if(scrim) scrim.addEventListener('click',()=>toggleSidebar(false));
  document.addEventListener('click',e=>{
    const a=e.target.closest?e.target.closest('a.wikilink.missing'):null;
    if(!a) return;
    e.preventDefault();
    const name=a.dataset.link;
    confirmDialog('Note not found','"'+name+'" does not exist yet. Create it?','Create').then(ok=>{
      if(ok) createNote(name.indexOf('/')>=0?name:(name+'.md'));
    });
  });
  try{ if(!localStorage.getItem('slate.theme')) setTheme('dark'); }catch(e){}
  window.__slate=S;
  const cfg=readCfg();
  if(cfg&&cfg.token){ S.cfg=cfg; showApp(); syncAll(); }
  else showConnect();
}

if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',boot);
else boot();

})();
