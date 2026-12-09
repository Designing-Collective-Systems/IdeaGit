window.EXPORT_MODE='trees';
// ============================================================
//  IdeaForest — Condition C: team ideation (several people, one idea tree)
//  A copy of Condition A that lets a team work on the same tree at the same time.
//  Loads the unmodified shared.js / prompts.js and overrides what it needs here,
//  so Conditions A and B are not touched. Data is stored in the ideagit_c_* tables
//  (see /teams.js); the page polls the server every ~1.5 s for the teammates' changes.
// ============================================================
S.condition = "AI-Assisted Structured Ideation";
S.studyCondition = "IdeaForest_Team";

window.TREE_EMPTY_TEXT = 'Click “+ New Idea” to create your first idea. The idea tree is shared with your team and fills up as you all work.';
window.TREE_HINT_TEXT = 'Click on a node to see the detail on the right panel (Current Idea panel). You can edit the idea yourself or using AI.\nWhen you are satisfied, you can finalize the idea. Everything your team does shows up on everyone’s screen.';
window.SR_TREE_ONLY = true;
window.TREE_NO_SKELETON = true;
window.SHOW_IDEA_SUMMARY = true;
window.WORKING_BADGE = true; window.TREE_STACK = true;
document.body.classList.add('app5');

window.CONDITION_INSTRUCTIONS_TITLE = 'IdeaForest has two panels';
window.CONDITION_INSTRUCTIONS = `
  <div class="instructions-grid instructions-grid-2">
    <div class="instructions-col"><div class="instr-text">The left panel where you and your team can create ideas and see how they evolve</div><div class="instr-arrow instr-arrow-left">&#8592;</div></div>
    <div class="instructions-col"><div class="instr-text">The right panel that shows the selected idea and the design challenge</div><div class="instr-arrow instr-arrow-right">&#8594;</div></div>
  </div>`;

const $ = id => document.getElementById(id);
const POLL_MS = 1500;
const PALETTE = ['#2563eb','#db2777','#059669','#d97706','#7c3aed','#0891b2','#dc2626','#65a30d'];

// ── Team state ────────────────────────────────────────────────
const T = { code:null, phase:'lobby', createdBy:null, members:[], done:{active:false}, infl:[], inflSig:'[]', msig:'',
            since:0, inIdeation:false, sr:{stage:'r1',step:0,chg_count:0,turn:0}, answers:[], introState:'', reminded:false, busy:false, timer:null, firstPoll:true, declineSeen:0, doneSig:'' };
const _gone = new Set();   // ids this page discarded (a late poll must not bring them back)

function canon(v){
  if(Array.isArray(v)) return '['+v.map(canon).join(',')+']';
  if(v&&typeof v==='object') return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';
  return JSON.stringify(v===undefined?null:v);
}
async function api(path,body){
  try{
    const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});
    let data=null; try{ data=await r.json(); }catch(e){}
    return {ok:r.ok,status:r.status,data:data||{}};
  }catch(e){ return {ok:false,status:0,data:{error:'Network error. Please check your connection.'}}; }
}
// Participant ids (T<team>.1 / T<team>.2) are only kept in the data. On screen everyone sees "you" and "partner".
const me = () => S.participantId;
const cap1 = s => s.charAt(0).toUpperCase()+s.slice(1);
const nm = (p,cap) => { const s=p===me()?'you':'partner'; return cap?cap1(s):s; };
const nms = (list,cap) => { const s=[...new Set(list)].sort((a,b)=>((b===me())-(a===me()))||String(a).localeCompare(String(b))).map(p=>nm(p)).join(' and '); return cap?cap1(s):s; };
const bare = p => nm(p,true);
const pidLabel = p => nm(p,true);
const pidsLabel = list => nms(list);
function memberColor(pid){ const i=T.members.findIndex(m=>m.pid===pid); return PALETTE[(i<0?0:i)%PALETTE.length]; }

// ============================================================
//  1. Landing: type the Team ID. The server puts you in the team of two and gives you your participant ID (T1.1 / T1.2).
// ============================================================
document.addEventListener('DOMContentLoaded', initLanding);
const normTeam = id => String(id).trim().toUpperCase().replace(/\s+/g,'');
function savedPid(code){ try{ return sessionStorage.getItem('ideaforestC_pid_'+code)||''; }catch(e){ return ''; } }
function savePid(code,pid){ try{ sessionStorage.setItem('ideaforestC_pid_'+code,pid); }catch(e){} }
function landingErr(msg){ const e=$('c-landing-err'); if(e){ e.textContent=msg; e.style.display=msg?'block':'none'; } }
window.beginStudy = async function(){
  const input=$('participant-id-input'); const id=(input&&input.value||'').trim(); if(!id) return;
  landingErr('');
  const btn=$('btn-begin'); btn.disabled=true;
  await joinTeam(id,savedPid(normTeam(id)));
  btn.disabled=!input.value.trim();
};
async function joinTeam(teamId,pid){
  const r=await api('/api/c/team/join',{team_id:teamId,pid:pid||''});
  if(r.ok){ startAs(r.data.code,r.data.pid); return; }
  if(r.data.full){ showFull(teamId,r.data.members||[]); return; }
  landingErr(r.data.error||'Could not join the team.');
  if($('page-landing').style.display==='none'){ $('page-team').style.display='none'; $('page-landing').style.display=''; }
}
function startAs(code,pid){
  T.code=code; S.participantId=pid; savePid(code,pid);
  $('page-landing').style.display='none'; $('page-team').style.display='none';
  startPolling(); pollOnce();
}
// A third person (or a member who lost the page) lands on a full team: they can come back as one of the two members
function showFull(teamId,members){
  $('page-landing').style.display='none'; $('page-team').style.display='flex';
  $('c-team-card').innerHTML='<h1 class="landing-title">IdeaForest<img class="brand-icon brand-icon-lg" src="icon.svg" alt=""></h1>'+
    `<p class="c-lead">Team ${esc(normTeam(teamId))} already has two members.</p>
     <p class="c-small">If you were working in this team and your page was closed or refreshed, choose who you are to continue. Otherwise, please check your Team ID.</p>
     <div class="c-choice">${members.map((m,i)=>`<button class="btn btn-primary c-rejoin" data-pid="${esc(m)}">I joined ${i?'second':'first'}</button>`).join('')}<button class="btn btn-outline" id="c-full-back">Back</button></div>`;
  document.querySelectorAll('.c-rejoin').forEach(b=>b.onclick=()=>joinTeam(teamId,b.dataset.pid));
  $('c-full-back').onclick=()=>{ $('page-team').style.display='none'; $('page-landing').style.display=''; };
}

// ============================================================
//  2. Polling: changes from the teammates
// ============================================================
function startPolling(){ if(!T.timer) T.timer=setInterval(pollOnce,POLL_MS); }
const myCur = () => (CSR.on?CSR.hl:S.currentNodeId)||null;
async function pollOnce(){
  if(!T.code||T.busy) return; T.busy=true;
  try{
    const r=await api('/api/c/team/poll',{code:T.code,pid:me(),since_ms:T.since,cur:T.inIdeation?myCur():null});
    if(!r.ok){ if(r.status===404) toast(r.data.error||'Team not found.','var(--red)'); return; }
    handlePoll(r.data);
  }finally{ T.busy=false; }
}
function mineM(){ return T.members.find(m=>m.pid===me())||{}; }
function otherM(){ return T.members.find(m=>m.pid!==me()); }
function handlePoll(d){
  T.members=d.members; T.createdBy=d.created_by; T.phase=d.phase; T.done=d.done||{active:false}; T.sr=d.sr||T.sr;
  const msig=canon(d.members.map(m=>[m.pid,m.cur,m.online,m.ready,m.done_ok,m.infl_done,m.r1_done,m.r2_done,m.ack_stage,m.ack_step]));
  const msigChanged=msig!==T.msig; T.msig=msig;
  if(!T.inIdeation){
    // Both partners must have joined and pressed Done on the "introduce yourself" page before the tool opens
    const both=T.members.length>=2&&T.members.every(m=>m.intro_done);
    if(d.phase==='instructions'&&!both){ renderIntroGate(); return; }
    enterIdeation(); setTimeout(pollOnce,0); return;   // load every node first (since = 0)
  }
  let render=ingestNodes(d.nodes); T.since=d.now_ms;
  const isig=canon(d.infl||[]); if(d.infl&&isig!==T.inflSig){ T.infl=d.infl; T.inflSig=isig; render=true; }
  if(d.answers) T.answers=d.answers;
  if(T.firstPoll){ T.firstPoll=false; T.declineSeen=(d.done.decline&&d.done.decline.ms)||0; }
  if(render) softRefresh(); else if(msigChanged) decorateNodes();
  if(msigChanged) renderTeamBar();
  if(d.phase==='instructions'){ renderGate(); return; }
  hideGate();
  if(d.phase==='working'){ renderDone(); showDeclineToast(); checkReminder(d); checkViewReminder(); }
  else{
    hideDone();
    if(d.phase==='finished'&&!CSR.on){ if(!CSR.over) renderFinal(); return; }   // done: back to the normal, interactive tree
    if(!CSR.on) startSelfReport(); else renderSR(false);
  }
}
// The page before the tool: wait for the partner, introduce yourselves, press Done
function renderIntroGate(){
  const n=T.members.length, m=mineM(), state=n<2?'wait':(m.intro_done?'done':'intro');
  if(T.introState===state) return; T.introState=state;
  $('page-landing').style.display='none'; $('page-team').style.display='flex';
  const head='<h1 class="landing-title">IdeaForest<img class="brand-icon brand-icon-lg" src="icon.svg" alt=""></h1>';
  $('c-team-card').innerHTML=head+(state==='wait'?'<p class="c-lead">Waiting for your partner to enter the Team ID…</p>'
    :state==='intro'?'<p class="c-lead">Introduce yourself to your partner! Take a minute to get to know each other.</p><button class="btn btn-primary c-start" id="c-intro-done">Done</button>'
    :'<p class="c-lead">Waiting for your partner to press Done…</p>');
  const b=$('c-intro-done'); if(b) b.onclick=async()=>{ b.disabled=true; await api('/api/c/team/intro-done',{code:T.code,pid:me()}); pollOnce(); };
}
// Three minutes after both partners started ideating: a reminder (the timer itself is never shown). Once per team and browser.
function checkReminder(d){
  if(T.reminded||!d.started_ms||d.now_ms-d.started_ms<180000) return;
  T.reminded=true; let seen=false;
  try{ seen=sessionStorage.getItem('ideaforestC_rem_'+T.code)==='1'; sessionStorage.setItem('ideaforestC_rem_'+T.code,'1'); }catch(e){}
  if(!seen) showBanner('Reminder: You can talk to each other when generating and editing ideas!','info');
}
// A minute after both partners have started at least one idea of their own: how to see and edit the partner's ideas (once per team and browser)
function checkViewReminder(){
  if(T.viewReminded||!T.members||T.members.length<2) return;
  const firsts=T.members.map(m=>Math.min(...S.nodes.filter(n=>!n.parentId&&n.createdBy===m.pid).map(n=>n.ts||Infinity)));
  if(firsts.some(t=>!isFinite(t))) return;
  if(Date.now()-Math.max(...firsts)<60000) return;
  T.viewReminded=true; let seen=false;
  try{ seen=sessionStorage.getItem('ideaforestC_rem2_'+T.code)==='1'; sessionStorage.setItem('ideaforestC_rem2_'+T.code,'1'); }catch(e){}
  if(!seen) showBanner('Reminder: You can view and edit the ideas created by your partner by clicking on the node they created!','info');
}
// Banners stay until they are clicked once. They appear over the idea tree: green = finalized, red = discarded, blue = reminder
function showBanner(text,kind){
  const id=kind==='info'?'c-banners-mid':'c-banners';   // reminders in the middle of the tree area, the others at the bottom; each group stacks
  let box=$(id);
  if(!box){ box=document.createElement('div'); box.id=id; (document.querySelector('.a5-tree')||document.body).appendChild(box); }
  const b=document.createElement('div'); b.className='c-banner c-banner-'+(kind||'info'); b.innerHTML=`<span>${esc(text)}</span><span class="c-banner-x" aria-hidden="true">×</span>`;
  b.onclick=()=>b.remove(); box.appendChild(b);
}
function enterIdeation(){
  T.inIdeation=true; T.since=0; T.firstPoll=true;
  $('page-team').style.display='none'; $('page-ideation').style.display='flex';
  startIdeation(); S.participantId=me(); renderTeamBar();
  if(!mineM().ready){ _instrAfterDetails=true; openDetailsModal(); }   // the Design challenge, then the IdeaForest instructions
  else renderGate();
}
// Nobody starts: the team begins when both members have read the instructions. Until then this popup stays.
function renderGate(){
  const m=mineM(), o=otherM(), box=$('c-wait-modal'); if(!box) return;
  if(!m.ready){ box.style.display='none'; return; }
  $('c-wait-sub').textContent='';
  box.style.display='flex';
}
function hideGate(){ const b=$('c-wait-modal'); if(b) b.style.display='none'; }
(function(){
  const base=window.closeInstructions;
  window.closeInstructions=function(){
    base();
    if(!T.inIdeation) return;
    const m=mineM();
    if(m&&!m.ready){ m.ready=true; renderGate(); api('/api/c/team/ready',{code:T.code,pid:me()}).then(pollOnce); }
  };
})();

// Merge the nodes the server sent into S.nodes. Returns true when something changed on screen.
function dirtyKey(r){ const c=Object.assign({},r); delete c.contributors; delete c.created_by; return canon(c); }
function nodeFromRow(r){
  const n={id:r.node_id,parentId:r.parent_id||null,groupId:r.group_id,type:r.type,tag:r.tag,title:r.title||'',body:r.body||'',
    userPrompt:r.user_prompt||'',aiResponse:r.ai_response||'',extras:r.extras||[],isFinalized:!!r.is_finalized,
    ts:Number(r.created_at_ms)||Date.now(),meta:{},createdBy:r.created_by||'',contributors:r.contributors||[]};
  const cs=(n.extras||[]).filter(x=>x&&x.type==='change_summary').pop();
  if(cs) n.meta={changeSummary:cs.summary||'',promptSummary:cs.prompt_summary||'',ideaSummary:cs.idea_summary||''};
  return n;
}
function ingestNodes(rows){
  let changed=false, pFin=false, pDis=false;
  (rows||[]).forEach(r=>{
    const idx=S.nodes.findIndex(n=>n.id===r.node_id);
    if(r.deleted){ if(idx>=0){ S.nodes.splice(idx,1); changed=true; if(r.deleted_by&&r.deleted_by!==me()) pDis=true; if(S.currentNodeId===r.node_id) reselectAfterRemoval(r); } return; }
    if(_gone.has(r.node_id)) return;
    const inc=nodeFromRow(r);
    if(idx<0){ S.nodes.push(inc); _synced[inc.id]=dirtyKey(nodeToRow(inc)); changed=true; return; }
    const ex=S.nodes[idx], exRow=nodeToRow(ex);
    if(_synced[ex.id]!==dirtyKey(exRow)) return;                 // this page has changes not saved yet: they win
    if(canon(exRow)===canon(nodeToRow(inc))) return;
    if(!ex.isFinalized&&inc.isFinalized){   // finalized by the partner?
      const ev=(inc.extras||[]).filter(x=>x&&(x.type==='finalized'||x.type==='unfinalized')).sort((a,b)=>(a.ts||0)-(b.ts||0)).pop();
      if(ev&&ev.type==='finalized'&&ev.by&&ev.by!==me()) pFin=true;
    }
    Object.assign(ex,inc); _synced[ex.id]=dirtyKey(nodeToRow(ex)); changed=true;   // same object: open popups keep pointing at it
  });
  if(changed&&S.currentNodeId&&!S.nodes.find(n=>n.id===S.currentNodeId)){ S.currentNodeId=null; S.currentGroupId=null; }
  if(pFin) showBanner('Your partner finalized an idea','fin');
  if(pDis) showBanner('Your partner discarded an idea','dis');
  return changed;
}
function reselectAfterRemoval(row){
  const par=row.parent_id&&S.nodes.find(n=>n.id===row.parent_id);
  if(par){ S.currentNodeId=par.id; S.currentGroupId=par.groupId; } else { S.currentNodeId=null; S.currentGroupId=null; }
}
// Re-draw the tree without jumping: keep the scroll position and don't re-centre on the current idea
function softRefresh(){
  const sc=$('tree-scroll'), st=sc?sc.scrollTop:0, sl=sc?sc.scrollLeft:0;
  const gids=new Set(S.nodes.map(n=>n.groupId)), cur=curNode();
  _pan._focusKey=(cur?cur.groupId:'')+'|'+(gids.size||1);
  refreshUI();
  if(sc){ sc.scrollTop=st; sc.scrollLeft=sl; }
}

// ============================================================
//  3. Saving nodes to the team tables
// ============================================================
window.nodeToRow = function(n){
  return { node_id:n.id, group_id:n.groupId, parent_id:n.parentId||null, type:n.type, tag:n.tag, title:n.title||'', body:n.body||'',
    is_finalized:!!n.isFinalized, user_prompt:n.userPrompt||'', ai_response:n.aiResponse||'', extras:n.extras||[],
    created_by:n.createdBy||'', contributors:n.contributors||[], created_at_ms:n.ts };
};
window._doSync = async function(){
  if(!S.participantId||!T.code) return true;
  const changed=S.nodes.map(n=>nodeToRow(n)).filter(r=>_synced[r.node_id]!==dirtyKey(r));
  if(!changed.length) return true;
  const r=await api('/api/c/nodes/save',{code:T.code,pid:me(),nodes:changed});
  if(!r.ok){ console.error('Save failed:',r.data.error); return false; }
  changed.forEach(x=>{ _synced[x.node_id]=dirtyKey(x); });
  return true;
};
window.queueSync = function(){ if(!S.participantId) return; clearTimeout(_syncTimer); _syncTimer=setTimeout(retrySync,150); };

// ============================================================
//  4. Labels: who created / edited a node
// ============================================================
window.nodeTagParts = function(node){
  const t=node.tag, ai=(t==='ai-generated'||t==='ai-modification'), who=(node.contributors||[]);
  if(ai){
    const custom=isCustomPrompt(node);
    return {main:t==='ai-generated'?'Created with AI':'Edited with AI',
            note:custom?'(custom prompt'+(who.length?' · '+pidsLabel(who):'')+')':'(default prompt)',
            cls:custom?'pc-custom':'pc-default'};
  }
  const verb=t==='user-created'?'Created':'Edited';
  return {main:verb+(who.length?' by '+pidsLabel(who):' manually'),note:'',cls:''};
};

// ── "Who contributed to this idea / edit / prompt?" ───────────
// Nothing is selected to begin with; an optional text box lets the participant add details.
const CONTRIB_TITLE={idea:'Who contributed to this idea?',edit:'Who contributed to this edit?',prompt:'Who contributed to this prompt?',tag:'Who contributed to this idea version?'};
function askContributors(kind,pre,preDetails){
  return new Promise(resolve=>{
    const list=(T.members.length?T.members.map(m=>m.pid):[me()]).sort((a,b)=>(b===me())-(a===me()));
    $('c-contrib-title').textContent=CONTRIB_TITLE[kind]||CONTRIB_TITLE.idea;
    $('c-contrib-list').innerHTML=list.map(p=>`<label class="c-contrib-opt"><input type="checkbox" value="${esc(p)}"${(pre||[]).includes(p)?' checked':''}><span class="c-dot" style="background:${memberColor(p)}"></span>${esc(nm(p,true))}</label>`).join('');
    $('c-contrib-details').value=preDetails||'';
    $('c-contrib-err').style.display='none';
    const done=v=>{ $('c-contrib-modal').style.display='none'; resolve(v); };
    $('c-contrib-ok').onclick=()=>{
      const v=[...$('c-contrib-list').querySelectorAll('input:checked')].map(x=>x.value);
      if(!v.length){ $('c-contrib-err').style.display='block'; return; }
      done({who:v,details:$('c-contrib-details').value.trim(),kind});
    };
    $('c-contrib-cancel').onclick=()=>done(null);
    $('c-contrib-modal').style.display='flex';
  });
}
// c = the answer of the popup ({who,details,kind}) or nothing (default prompt: not linked to a person)
function stamp(node,c){
  node.createdBy=me(); node.contributors=(c&&c.who)||[];
  if(c&&c.details) node.extras.push({type:'contributor_details',kind:c.kind,by:me(),text:c.details,ts:Date.now()});
  return node;
}

// ============================================================
//  5. The single-user plumbing of Condition A (no chat panel), with team additions
// ============================================================
window.showChatInitial = function(){ _chatMode=null; showStart(); };
window.showChatActive = function(){};
window.setNewIdeaButtonsVisible = function(){};
window.updateChatHeader = function(){};
window.rebuildChat = function(){};
window.renderChatActions = function(){};
window.setChatThinking = function(){};
window.appendToChat = function(el){ const t=(el.textContent||'').trim(); if(/^Error/.test(t)) toast(t,'var(--red)'); };
window.selectIdea = function(nodeId){
  const node=S.nodes.find(n=>n.id===nodeId); if(!node) return;
  S.currentNodeId=nodeId; S.currentGroupId=node.groupId; refreshUI();
};

function openNewIdea(){ placeCreate('modal'); $('newidea-modal').style.display='flex'; chooseCreate(null); }
function closeNewIdea(){ $('newidea-modal').style.display='none'; }
window.startNewIdea = function(){ if(!S.nodes.length) return; offerFinalizeThen(openNewIdea); };

window.submitManualCreate = async function(){
  const ta=$('create-body'); const body=ta?ta.value.trim():'';
  if(!body){ toast('Please describe your idea.'); return; }
  const who=await askContributors('idea'); if(!who) return;
  addNode(stamp(mkNode({type:'creation',tag:'user-created',title:'',body}),who));
  ta.value=''; chooseCreate(null); closeNewIdea(); refreshUI();
};
window.confirmGenerateConfirm = async function(){
  const edited=$('generate-prompt-text').value.trim();
  if(!edited){ setGeneratePromptError('Please enter a prompt.'); return; }
  const {system,hiddenSuffix}=_pendingGenerate||{};
  const custom=edited!==((_pendingGenerate||{}).editable||'');
  const btn=$('btn-generate-confirm');
  setGeneratePromptError('');
  btn.disabled=true; btn.textContent='Checking prompt…';
  const reset=()=>{ btn.disabled=false; btn.textContent=GENERATE_LABEL; };
  try{
    const {system:vSys,user:vUser}=PROMPTS.validateIdeaPrompt(S.challenge,edited);
    const verdict=(await callClaude([{role:'user',content:vUser}],vSys)).trim();
    if(!/^VALID/i.test(verdict)){
      const reason=verdict.replace(/^INVALID:?\s*/i,'').trim();
      setGeneratePromptError(reason?`Please enter a valid prompt: ${reason}`:'Please enter a valid prompt for this design challenge.');
      reset(); return;
    }
    let who=null;
    if(custom){ who=await askContributors('prompt'); if(!who){ reset(); return; } }   // only an edited prompt is linked to people
    btn.textContent='Generating…';
    const text=await callClaude([{role:'user',content:edited+hiddenSuffix}],system);
    const json=parseAIJSON(text);
    const gen=stamp(mkNode({type:'creation',tag:'ai-generated',body:await enforceWords(json.body,edited),userPrompt:edited}),who);
    if(custom) gen.extras.push({type:'custom_prompt',ts:Date.now()});
    addNode(gen);
    _pendingGenerate=null; $('generate-prompt-text').value=''; chooseCreate(null); closeNewIdea(); refreshUI();
  }catch(e){ setGeneratePromptError('Could not generate an idea: '+e.message); }
  finally{ reset(); }
};

// Edit yourself / edit with AI (popups with the composer)
function openNodeModal(mode){
  const node=curNode(); if(!node) return;
  const body=$('node-modal-body'); body.innerHTML='';
  const comp=buildChatComposer(mode,node); body.appendChild(comp);
  comp.querySelector('.chat-composer-row .btn-outline').onclick=closeNodeModal;
  $('node-modal').style.display='flex';
  fitPromptLabels(); const ta=$('chat-composer-text'); if(ta) ta.focus();
}
function closeNodeModal(){ $('node-modal').style.display='none'; }
window.submitSelfEdit = async function(){
  const body=$('chat-composer-text').value.trim(); const parent=curNode(); if(!parent) return;
  if(!body){ setComposerError('Please describe your idea.'); return; }
  if(body===parent.body){ setComposerError('No changes detected. Please edit the idea before saving.'); return; }
  const who=await askContributors('edit'); if(!who) return;
  closeNodeModal();
  addNode(stamp(mkNode({type:'modification',tag:'manual-modification',title:'',body,parentId:parent.id,userPrompt:'[Manual modification]'}),who));
  refreshUI(); toast('Idea updated');
};
window.submitAIEdit = async function(){
  const msg=$('chat-composer-text').value.trim(); const parent=curNode(); if(!parent) return;
  if(!msg){ setComposerError('Please enter a prompt.'); return; }
  let who=null;
  if(msg!==DEFAULT_EDIT_PROMPT){ who=await askContributors('prompt'); if(!who) return; }   // default prompt: not linked to a person
  closeNodeModal(); toast('Editing with AI…');
  try{
    const {system,user}=PROMPTS.modifyIdeaChat(parent.body,S.challenge,msg,buildRecentContext(parent));
    const json=parseAIJSON(await callClaude([{role:'user',content:user}],system));
    json.body=await enforceWords(json.body,msg);
    addNode(stamp(mkNode({parentId:parent.id,type:'modification',tag:'ai-modification',body:json.body,userPrompt:msg,aiResponse:JSON.stringify(json)}),who));
    refreshUI();
  }catch(e){ toast('Could not edit the idea: '+e.message,'var(--red)'); }
};

// A copy icon next to the prompt summary of a node made with a custom prompt
const _sideBase=window.addSideNote;
window.addSideNote=function(parentEl,node,left,top,w){
  _sideBase(parentEl,node,left,top,w);
  if(CSR.on||!isCustomPrompt(node)||!node.userPrompt||!(node.meta&&node.meta.promptSummary)) return;
  const note=parentEl.lastElementChild; if(!note||!note.classList.contains('node-note')) return;
  const line=[...note.children].find(d=>d.firstElementChild&&/^Prompt:/.test(d.firstElementChild.textContent)); if(!line) return;
  const b=document.createElement('button'); b.type='button'; b.className='c-copy'; b.title='Copy the prompt'; b.setAttribute('aria-label','Copy the prompt');
  b.innerHTML='<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
  b.onclick=e=>{ e.stopPropagation(); copyText(node.userPrompt); };
  line.appendChild(b);
};
function copyText(t){
  const ok=()=>toast('Prompt copied to clipboard');
  const fb=()=>{ const ta=document.createElement('textarea'); ta.value=t; ta.style.cssText='position:fixed;opacity:0'; document.body.appendChild(ta); ta.select(); try{ document.execCommand('copy'); ok(); }catch(e){} ta.remove(); };
  if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(ok,fb); else fb();
}

// Finalize / unfinalize: shared by the team; who did it is logged on the node
(function(){
  const base=window.doFinalizeIdea;
  window.doFinalizeIdea=function(node){
    base(node);
    node.extras.push({type:node.isFinalized?'finalized':'unfinalized',by:me(),ts:Date.now()}); queueSync();
  };
})();

// Finalizing asks first whether the idea was discussed with the partner; only "Yes" finalizes
function askDiscussed(node,next){
  askConfirm({title:'Finalize this idea?',message:'Have you discussed the idea with your partner?',
    buttons:[{label:'No',cls:'btn-outline',onClick:()=>{}},
             {label:'Yes',cls:'btn-finalize',onClick:()=>{ window.doFinalizeIdea(node); if(next) next(); }}]});
}
const _finBase=window.finalizeCurrentIdea;
window.finalizeCurrentIdea=function(n){
  const node=(n&&n.id&&n.body!==undefined)?n:curNode(); if(!node) return;
  if(node.isFinalized) return _finBase(n);   // unfinalizing keeps the shared confirmation
  askDiscussed(node);
};
window.offerFinalizeThen=function(next){
  const node=curNode();
  if(!node||node.isFinalized){ next(); return; }
  askConfirm({title:'Finalize this idea?',message:'Do you want to finalize the current idea before you continue?',
    buttons:[{label:'No, continue',cls:'btn-outline',onClick:next},
             {label:'Yes, finalize it',cls:'btn-finalize',onClick:()=>askDiscussed(node,next)}]});
};

// Discard: removed for everybody (the database keeps the row, marked as discarded)
window.doDiscard = async function(ids){
  const set=new Set(ids), removed=S.nodes.filter(n=>set.has(n.id));
  removed.forEach(n=>n.extras.push({type:'discarded',by:me(),ts:Date.now()}));
  if(!(await syncNow())){ toast('Could not save. Check your connection and try again.','var(--red)'); return; }
  const r=await api('/api/c/nodes/discard',{code:T.code,pid:me(),node_ids:ids});
  if(!r.ok){ toast(r.data.error||'Could not discard.','var(--red)'); return; }
  ids.forEach(id=>_gone.add(id));
  S.nodes=S.nodes.filter(n=>!set.has(n.id));
  if(set.has(S.currentNodeId)){
    const first=removed[0], parent=first&&first.parentId?S.nodes.find(n=>n.id===first.parentId):null;
    if(parent){ S.currentNodeId=parent.id; S.currentGroupId=parent.groupId; } else { S.currentNodeId=null; S.currentGroupId=null; }
  }
  refreshUI(); toast('Idea discarded');
};

// Toolbar above the tree
window.onTreeNodeClick = function(nodeId){ if(CSR.on) return; selectIdea(nodeId); refocusTree(); };
function renderActions(){
  const box=$('a5-actions'); if(!box) return;
  const node=curNode();
  if(CSR.on||!node||!S.nodes.length){ box.style.display='none'; return; }
  box.innerHTML='';
  const mk=(label,cls,fn)=>{ const b=document.createElement('button'); b.className='btn a5-tb-btn '+cls; b.textContent=label; b.onclick=fn; box.appendChild(b); };
  mk('Edit the idea yourself','btn-edit-self',()=>openNodeModal('edit-self'));
  mk('Edit the idea using AI','btn-edit-ai',()=>openNodeModal('edit-ai'));
  mk(node.isFinalized?'Unfinalize the idea':'Finalize the idea',node.isFinalized?'btn-outline':'btn-finalize',()=>finalizeCurrentIdea(node));
  mk('Discard the current idea','btn-discard',()=>discardNode(node.id));
  if(canEditTag(node)) mk('Edit who contributed','btn-outline c-edit-who',()=>editTag(node));
  box.style.display='flex';
  const st=$('a5-start'); if(st&&st.style.display!=='none') box.style.display='none';
  fitToolbar();
}
function fitToolbar(){
  const box=$('a5-actions'); if(!box||box.style.display==='none') return;
  const bs=[...box.querySelectorAll('.a5-tb-btn')]; let fs=15;
  bs.forEach(b=>{ b.style.fontSize=fs+'px'; });
  while(fs>7 && box.scrollWidth>box.clientWidth+1){ fs-=0.5; bs.forEach(b=>{ b.style.fontSize=fs+'px'; }); }
}
window.addEventListener('resize',fitToolbar);

const _refreshUIBase=window.refreshUI;
window.refreshUI=function(){
  _refreshUIBase(); renderCurrentIdea();
  if(!S.nodes.length){ if(!CSR.on) showStart(); }
  else if(draftOpen()){ showStartNote(true); }          // someone is typing an idea: a teammate's new node must not take it away
  else{ showStartNote(false); hideStart(); }
  renderActions(); updateFinalizedCounter();
  const nb=$('a5-newbtn'); if(nb) nb.style.display=(S.nodes.length&&!CSR.on&&!draftOpen())?'':'none';
};
// The create-an-idea box sits on the start screen until the first node exists. If a teammate's node arrives while this
// member has already chosen "by yourself" / "with AI", the box stays (with a note) until they save or press "View the idea tree".
function draftOpen(){
  const st=$('a5-start'); if(!st||st.style.display==='none') return false;
  const a=$('create-ai-box'), b=$('create-self-box');
  return !!((a&&a.style.display!=='none')||(b&&b.style.display!=='none'));
}
function showStartNote(on){
  const st=$('a5-start'); if(!st) return; let n=$('c-start-note');
  if(!on){ if(n) n.remove(); return; }
  if(n) return;
  n=document.createElement('div'); n.id='c-start-note'; n.className='c-start-note';
  n.innerHTML='Your partner has created an idea. <a href="#" id="c-start-view">Click here</a> to view the idea they created. You can access your current draft by clicking on the “+ New Idea” button.';
  st.insertBefore(n,st.firstChild);
  $('c-start-view').onclick=e=>{ e.preventDefault(); n.remove(); hideStart(); refreshUI(); };
}
// Choosing a creation mode again keeps what was already typed
(function(){
  const base=window.chooseCreate;
  window.chooseCreate=function(mode){
    const ta=$('create-body'), keep=ta?ta.value:'', pt=$('generate-prompt-text'), keepP=pt?pt.value:'', def=(_pendingGenerate||{}).editable;
    base(mode);
    if(mode==='self'&&ta&&keep) ta.value=keep;
    if(mode==='ai'&&pt&&keepP&&keepP!==def){ pt.value=keepP; pt.classList.remove('is-default'); }
  };
})();
let _createBox=null;
function placeCreate(where){
  if(!_createBox) _createBox=document.querySelector('#newidea-modal .generate-inline');
  const host=where==='start'?$('a5-start'):document.querySelector('#newidea-modal .modal-body');
  if(host&&_createBox.parentNode!==host) host.appendChild(_createBox);
}
function showStart(){
  const st=$('a5-start'); if(!st) return;
  const hdr=st.parentNode.querySelector('.panel-header'); st.style.top=(hdr?hdr.offsetHeight:56)+'px';
  placeCreate('start'); st.style.display='flex';
  if(!st.dataset.init){ st.dataset.init='1'; chooseCreate(null); }
}
function hideStart(){
  const st=$('a5-start'); if(!st||st.style.display==='none') return;
  st.style.display='none'; st.dataset.init=''; placeCreate('modal');
}
function renderCurrentIdea(){
  const box=$('a5-current'); if(!box) return;
  const n=curNode();
  if(!n){ box.innerHTML='<p class="a5-empty">No idea selected yet. Create a new idea, or click a node in the idea tree.</p>'; return; }
  box.innerHTML=`<div class="a5-cur-tag">${esc(nodeTagLabel(n))}${n.isFinalized?' · Finalized':''}</div><div class="a5-cur-body">${esc(n.body)}</div>`;
}

// ============================================================
//  6. Team bar, presence circles, tag editing (drawn after every tree render)
// ============================================================
function renderTeamBar(){
  const bar=$('c-team-bar'); if(!bar) return;
  bar.innerHTML=`<span class="c-team-code" title="Share this number so others can join">Team ${esc(T.code||'')}</span>`+
    T.members.map(m=>`<span class="c-chip${m.online?'':' c-off'}" title="${esc(pidLabel(m.pid))}${m.online?'':' (offline)'}"><span class="c-dot" style="background:${memberColor(m.pid)}"></span>${esc(bare(m.pid))}</span>`).join('');
}
function canEditTag(n){ return !CSR.on&&(T.phase==='working'||T.phase==='finished')&&(n.tag==='user-created'||n.tag==='manual-modification'||isCustomPrompt(n)); }
function decorateNodes(){
  const nodesEl=$('tree-nodes'); if(!nodesEl) return;
  nodesEl.querySelectorAll('.c-pres-row').forEach(e=>e.remove());
  if(!CSR.on){   // "Idea tree N" in the top right corner of each dotted frame (numbered in the order the trees were started)
    const gids=[]; S.nodes.forEach(n=>{ if(!gids.includes(n.groupId)) gids.push(n.groupId); });
    (_pan.frames||[]).forEach(f=>{ if(!f.el||!f.gid||f.el.querySelector('.c-tree-label')) return;
      const l=document.createElement('div'); l.className='c-tree-label'; l.textContent='Idea tree '+(gids.indexOf(f.gid)+1); f.el.appendChild(l); });
  }
  nodesEl.querySelectorAll('.c-hl').forEach(e=>e.classList.remove('c-hl'));
  const where={};   // node id -> [pid]
  T.members.forEach(m=>{ const cur=m.pid===me()?myCur():m.cur; if(cur) (where[cur]=where[cur]||[]).push(m); });
  nodesEl.querySelectorAll('.tree-node[data-node-id]').forEach(el=>{
    const id=el.dataset.nodeId, node=S.nodes.find(n=>n.id===id); if(!node) return;
    const inner=el.querySelector('.tree-node-inner');
    if(CSR.on&&CSR.hl===id) el.classList.add('c-hl');
    const here=where[id];
    if(here&&here.length){
      const row=document.createElement('div'); row.className='c-pres-row';
      row.innerHTML=here.map(m=>`<span class="c-pres${m.online||m.pid===me()?'':' c-off'}" style="background:${memberColor(m.pid)}" title="${m.pid===me()?'You are':'Your partner is'} here">${esc(bare(m.pid))}</span>`).join('');
      el.appendChild(row);
    }
  });
}
async function editTag(node){
  const lastD=(node.extras||[]).filter(x=>x&&x.type==='contributor_details').sort((a,b)=>(a.ts||0)-(b.ts||0)).pop();
  const c=await askContributors('tag',node.contributors||[],lastD?lastD.text:''); if(!c) return;
  const r=await api('/api/c/nodes/tags',{code:T.code,pid:me(),node_id:node.id,contributors:c.who,details:c.details});
  if(!r.ok){ toast(r.data.error||'Could not save the tag.','var(--red)'); return; }
  node.contributors=r.data.contributors||c.who;
  if(c.details){ node.extras.push({type:'contributor_details',kind:'tag',by:me(),text:c.details,ts:Date.now()}); queueSync(); }
  refreshUI(); renderCurrentIdea();
}

// Dotted "influenced by" lines, one per link; every member who picked it is listed next to it
function drawTeamInfluence(svg){
  const nodesEl=$('tree-nodes'); if(!nodesEl||!T.infl||!T.infl.length) return;
  const by={};
  T.infl.forEach(r=>{ const k=r.node_id+'|'+r.from_node_id; (by[k]=by[k]||{to:r.node_id,from:r.from_node_id,pids:[]}).pids.push(r.participant_id); });
  const has=id=>nodesEl.querySelector(`[data-node-id="${id}"]`);
  const groups=Object.values(by).filter(g=>has(g.to)&&has(g.from));
  if(!groups.length) return;
  const before=svg.querySelectorAll('path.edge-infl').length;
  drawInfluenceLines(svg,nodesEl,groups.map(g=>({from:g.to,to:g.from,arrow:true})),_pan.k||1);   // arrow points into the influenced idea
  const paths=[...svg.querySelectorAll('path.edge-infl')].slice(before);
  groups.forEach((g,i)=>{
    const p=paths[i]; if(!p) return;
    const pt=p.getPointAtLength(p.getTotalLength()*0.5);
    const tag=document.createElement('div'); tag.className='c-infl-tag';
    tag.style.left=pt.x+'px'; tag.style.top=pt.y+'px';
    tag.textContent=pidsLabel(g.pids.sort());
    tag.title=pidsLabel(g.pids)+' selected this influence';
    nodesEl.appendChild(tag);
  });
}
window.drawExtraEdges = function(svg){
  decorateNodes();
  if(T.phase==='self_report'||T.phase==='finished') drawTeamInfluence(svg);
};
function scrollToNode(id){
  const sc=$('tree-scroll'), cv=$('tree-canvas'), p=_pan.pos&&_pan.pos[id]; if(!sc||!cv||!p) return;
  const k=_pan.k||1;
  sc.scrollTop=Math.max(0,p.y*k+cv.offsetTop-sc.clientHeight/3);
  sc.scrollLeft=Math.max(0,p.x*k-sc.clientWidth/2);
}

// ============================================================
//  7. "Done with Task": one member asks, everyone has to approve
// ============================================================
window.handleDone = function(){
  if(T.phase!=='working') return;
  offerFinalizeThen(async()=>{
    if(!finalizedCount()){ toast('Please finalize at least one idea before finishing.','var(--amber)'); return; }
    await syncNow();
    const r=await api('/api/c/done/request',{code:T.code,pid:me()});
    if(!r.ok) toast(r.data.error||'Could not send the request.','var(--red)'); else pollOnce();
  });
};
function hideDone(){ $('c-done-modal').style.display='none'; T.doneSig=''; }
function renderDone(){
  const d=T.done||{};
  if(!d.active){ hideDone(); return; }
  const mine=T.members.find(m=>m.pid===me())||{};
  const sig=canon([d.round,d.by,T.members.map(m=>[m.pid,m.done_ok]),mine.done_ok]);
  if(sig===T.doneSig) return; T.doneSig=sig;
  const waiting=T.members.filter(m=>!m.done_ok).map(m=>m.pid===me()?'you':'your partner');
  const status=`<ul class="c-done-list">${T.members.map(m=>`<li>${m.done_ok?'✓':'•'} ${esc(pidLabel(m.pid))}<span class="c-tagline"> ${m.done_ok?'agrees':'has not answered yet'}</span></li>`).join('')}</ul>`;
  const title=$('c-done-title'), body=$('c-done-body'), foot=$('c-done-foot');
  const keep={cls:'btn-outline',label:'No, keep working',fn:async()=>{ await api('/api/c/done/respond',{code:T.code,pid:me(),approve:false}); pollOnce(); }};
  let btns=[];
  if(d.by===me()){
    title.textContent='Waiting for your team';
    body.innerHTML=`<p>You said the team is done. Everyone has to agree before the team moves on.</p>${status}`;
    btns=[{cls:'btn-outline',label:'Cancel the request',fn:async()=>{ await api('/api/c/done/cancel',{code:T.code,pid:me()}); pollOnce(); }}];
  }else if(!mine.done_ok){
    title.textContent='Is your team done with the task?';
    body.innerHTML=`<p>Your team has finalized ${finalizedCount()} idea${finalizedCount()===1?'':'s'}. Have you completed the task?</p>${status}`;
    btns=[keep,{cls:'btn-green',label:'Yes, we are done',fn:async()=>{ await api('/api/c/done/respond',{code:T.code,pid:me(),approve:true}); pollOnce(); }}];
  }else{
    title.textContent='Waiting for your team';
    body.innerHTML=`<p>You agreed. Waiting for ${esc(waiting.join(', '))}.</p>${status}`;
    btns=[keep];
  }
  foot.innerHTML='';
  btns.forEach(b=>{ const e=document.createElement('button'); e.className='btn '+b.cls; e.textContent=b.label; e.onclick=b.fn; foot.appendChild(e); });
  $('c-done-modal').style.display='flex';
}
function showDeclineToast(){
  const dc=T.done&&T.done.decline; if(!dc||dc.ms<=T.declineSeen) return;
  T.declineSeen=dc.ms;
  if(dc.by!==me()) toast(`${dc.by===me()?'You want':'Your partner wants'} to keep working. Your team is back to work.`,'var(--amber)');
}

// ============================================================
//  8. After the task — same sequence as Condition A, for a team of two:
//     influence (each on their own) → ratings, round 1 (each on their own) → reflection on every idea (TOGETHER)
//     → ratings, round 2 (each on their own) → reflection on every changed answer of both members (TOGETHER).
//     The server keeps the two members in step: a joint page moves on only when both have pressed Next,
//     and the reflection only starts after both have finished the questions.
// ============================================================
const CSR={on:false,ideas:[],cand:{},askIdx:[],infl:{},inflDone:false,inflSubmitted:false,a:{1:{},2:{}},seq:null,seqStage:null,p:0,busy:false,acked:null,hl:null,sig:''};
const QS=[
  {k:'own',text:'To what extent do you feel this idea belongs to you?',scale:SR_LVL},
  {k:'own_partner',text:'To what extent do you feel this idea belongs to your partner?',scale:SR_LVL},
  {k:'dep',text:'To what extent did you depend on the AI to develop this idea?',scale:SR_LVL},
  {k:'effort',text:'How much effort did you invest in developing this idea?',scale:SR_SCALES.effort}
];
const idxOf=n=>CSR.ideas.findIndex(x=>x.id===n.id)+1;
const hasInfl=()=>CSR.askIdx.length>0;
function csrHide(){ ['newidea-modal','node-modal','modal-confirm','c-done-modal','c-contrib-modal','c-wait-modal','details-modal','instructions-modal'].forEach(id=>{ const e=$(id); if(e) e.style.display='none'; }); hideTreeTooltip(); }
function startSelfReport(){
  if(CSR.on) return; CSR.on=true;
  csrHide(); window.TREE_READONLY=true;
  document.body.classList.add('c-sr-mode');
  const side=document.querySelector('.a5-side:not(.c-sr)'); if(side) side.style.display='none';
  $('c-sr').style.display='flex'; const bd=$('btn-done'); if(bd) bd.style.display='none';
  const ideas=S.nodes.filter(n=>n.isFinalized).sort((a,b)=>srRootTs(a)-srRootTs(b)||(a.ts||0)-(b.ts||0));
  CSR.ideas=ideas; SR={ideas};   // renderSrTree (shared.js) numbers the ideas from SR.ideas
  ideas.forEach(n=>{ CSR.cand[n.id]=ideas.filter(o=>srCanInfluence(n,o)).map(o=>o.id); CSR.infl[n.id]=CSR.infl[n.id]||{}; CSR.a[1][n.id]={}; CSR.a[2][n.id]={}; });
  CSR.askIdx=ideas.map((n,i)=>i).filter(i=>CSR.cand[ideas[i].id].length);
  CSR.inflDone=!!mineM().infl_done;
  if(!CSR.askIdx.length&&!CSR.inflDone){ CSR.inflDone=true; api('/api/c/sr/influence',{code:T.code,pid:me(),picks:[]}); }   // nothing to ask: counts as answered
  softRefresh(); renderSR(true);
}

// ── Landing pages: same layout as Condition A. Each one says clearly whether you work on your own or together. ──
const MODE={
  ind:()=>'<div class="c-mode c-mode-ind">Please complete this step individually. Do not discuss your answers with each other.</div>',
  tog:()=>'<div class="c-mode c-mode-tog">Please complete this step together. Both of you need to press next to proceed.</div>'
};
const Q4_LIST='<ol class="sr-intro-ol"><li>How much do you feel <strong>you own the idea</strong>?</li><li>How much do you feel <strong>your partner owns the idea</strong>?</li><li>How much does the idea <strong>rely on AI</strong>?</li><li>How much <strong>effort</strong> did you put in?</li></ol>';
const WHY_Q='We are trying to understand how you perceive your AI-assisted ideation. Things like ownership, reliance on AI and effort are difficult to understand from what you did on screen, so we ask you directly. Your answers will help us understand how people’s ideation process influences their perception.';
const CSR_INTRO={
  infl:{mode:'ind',lead:()=>THANKS+' We would like to understand how your team’s ideas may have influenced each other.',
    what:()=>'For each of the <strong>finalized ideas</strong>, we will ask you to select other finalized idea(s) that influenced it.',
    how:()=>'Click on the ideas that influenced the idea shown on the left. If none did, simply press Next.',
    why:()=>'While brainstorming, an idea can be inspired or influenced by another idea. For example, one idea may have shaped how you or your partner approached another idea, without anyone ever copying the first idea’s text. These influences are not tracked by the tool since they often occur in one’s mind. We are trying to track such influences.'},
  r1:{mode:'ind',lead:()=>hasInfl()?'Thank you for telling us how some of the ideas were influenced by other ideas! We would like to understand your perception of your ideation process.':THANKS+' We would like to understand your perception of your ideation process.',
    what:()=>'We will ask four questions about each of the finalized ideas:'+Q4_LIST,
    how:()=>'Choose the option that best describes how you feel. There are no right or wrong answers!',
    why:()=>WHY_Q},
  reflect:{mode:'tog',lead:()=>'Thank you for rating your ideas! We would like to understand how your team’s ideas developed.',
    what:()=>'For each idea, you and your partner will reflect together on how the initial idea was created and how it evolved into the final idea.',
    how:()=>'While looking at the idea tree, you will take turns describing out loud how the idea developed, from the start to the final version.',
    why:()=>'We are trying to understand how your ideas took shape. Much of how an idea develops happens in your head and can’t be seen from what you did on screen, so we ask you to walk us through it. Hearing your own account will help us understand the thought process behind people’s ideation.'},
  r2:{mode:'ind',lead:()=>'Thank you for reflecting on your ideas! We would like to understand your perception of your ideation process.',
    what:()=>'We will ask the same four questions again for each of the finalized ideas:'+Q4_LIST,
    how:()=>'Now that you have reflected upon your ideas and their evolution, could you please rate them again. There are no right or wrong answers!',
    why:()=>WHY_Q},
  chg:{mode:'tog',lead:()=>'Thank you for rating your ideas again! We would like to understand why some of the answers changed.',
    what:()=>'For each answer that differed between the first and second ratings — yours or your partner’s — you will reflect together on why the answer changed.',
    how:()=>'We will show one changed answer at a time and tell you whose answer it is. You will take turns saying out loud what led to the change.',
    why:()=>'When an answer changes, hearing your explanation helps us understand why your perception changed.'}
};
const STEP_ORDER=['infl','r1','reflect','r2','chg'];
const stepNo=k=>STEP_ORDER.filter(x=>x!=='infl'||hasInfl()).indexOf(k)+1;
const srRight=()=>document.querySelector('#self-report-modal .sr-right');
function csrHideLeft(){ $('sr-left').style.display='none'; $('sr-idea-display').innerHTML=''; hideTreeTooltip(); }
const backBtn=on=>on?'<button class="btn btn-outline" id="c-sr-back">← Back</button>':'';
const modeTag=m=>`<span class="c-mode-tag c-mode-tag-${m}">${m==='tog'?'Together':'On your own'}</span>`;

// everyone's influence picks: the server's rows, with this member's own picks shown at once
function allInflRows(){
  const rows=(T.infl||[]).slice();
  if(!CSR.inflSubmitted) return rows;
  const others=rows.filter(r=>r.participant_id!==me());
  CSR.ideas.forEach(n=>Object.keys(CSR.infl[n.id]||{}).forEach(oid=>others.push({node_id:n.id,from_node_id:oid,participant_id:me()})));
  return others;
}
function pidsFor(nid,oid){ return [...new Set(allInflRows().filter(r=>r.node_id===nid&&r.from_node_id===oid).map(r=>r.participant_id))].sort(); }

// ── which page is on screen: decided by the server's stage, so both members stay in step ──
function srSig(){
  const m=mineM(), o=otherM()||{}, st=T.sr.stage, joint=(st==='reflect'||st==='chg');
  const waiting=(st==='r1'&&m.r1_done)||(st==='r2'&&m.r2_done);
  return canon([T.phase,st,T.sr.step,T.sr.chg_count,m.r1_done,m.r2_done,joint?[m.ack_stage,m.ack_step,o.ack_stage,o.ack_step,T.sr.turn]:0,waiting?[o.r1_done,o.r2_done,o.online]:0,o.infl_done,joint?T.answers.length:0]);
}
function renderSR(force){
  const sig=srSig(); if(!force&&sig===CSR.sig) return; CSR.sig=sig;
  if(T.phase==='finished'){ renderFinal(); return; }
  const st=T.sr.stage, m=mineM();
  if(st==='r1'||st==='r2'){
    if(st==='r1'?m.r1_done:m.r2_done){ renderWaitPartner(st); return; }
    if(CSR.seqStage!==st){ CSR.seqStage=st; CSR.seq=localSeq(st); CSR.p=0; }
    renderLocal(); return;
  }
  renderJoint(st);
}
function localSeq(st){
  const s=[];
  if(st==='r1'){
    if(hasInfl()&&!CSR.inflDone){ s.push({t:'intro',k:'infl'}); CSR.askIdx.forEach(i=>s.push({t:'infl',i})); }
    if(hasInfl()) s.push({t:'waitinfl'});
    s.push({t:'intro',k:'r1'});
  }else s.push({t:'intro',k:'r2'});
  CSR.ideas.forEach((n,i)=>s.push({t:'q',i}));
  return s;
}
function showOverlay(){ $('self-report-modal').style.display='flex'; }
function renderLocal(){
  showOverlay();
  let s=CSR.seq[CSR.p];
  if(s.t==='waitinfl'){
    const o=otherM()||{};
    if(o.infl_done){ CSR.p++; renderLocal(); return; }
    renderWaitMsg(o); return;
  }
  if(s.t==='intro') renderIntro(s.k,{back:CSR.p>0,next:true});
  else if(s.t==='infl') renderInfl(s);
  else renderQ(s);
}
function renderIntro(k,opt){
  csrHideLeft(); CSR.hl=null; showOverlay();
  const I=CSR_INTRO[k], P=(l,t)=>`<div class="sr-intro-p"><strong>${l}:</strong> ${t}</div>`;
  srRight().innerHTML=`<div class="sr-intro"><div class="sr-intro-card"><div class="sr-intro-step">Step ${stepNo(k)}</div>${MODE[I.mode]()}<h2 class="sr-intro-title">${I.lead()}</h2>`
    +P('What will you do',I.what())+P('How will you do it',I.how())
    +`<details class="sr-why"><summary>How will this help our research</summary><div class="sr-intro-p">${I.why()}</div></details>`
    +`<div class="sr-foot">${backBtn(opt.back)}${opt.foot||'<button class="btn btn-primary" id="c-sr-next">Next →</button>'}</div></div></div>`;
  wireSR();
}
function renderWaitMsg(o){
  csrHideLeft(); CSR.hl=null; showOverlay();
  srRight().innerHTML=`<div class="sr-intro"><div class="sr-intro-card"><h2 class="sr-intro-title">Waiting for your partner to finish answering.</h2></div></div>`;
}
function renderInfl(s){
  csrHideLeft();
  const n=CSR.ideas[s.i], N=CSR.ideas.length; CSR.hl=n.id;
  const cards=CSR.cand[n.id].map(oid=>{ const o=CSR.ideas.find(x=>x.id===oid), on=!!CSR.infl[n.id][oid];
    return `<div class="sr-infl-card sr-selectable${on?' sr-selected':''}" data-oid="${oid}"><div class="sr-infl-num">Idea ${idxOf(o)}</div><div class="sr-infl-body">${esc(o.body||'')}</div></div>`; }).join('');
  srRight().innerHTML=`<div class="sr-right-header"><div class="sr-step-indicator">Idea ${idxOf(n)} of ${N}</div></div>
    <div class="sr-page" style="display:flex;min-height:0">
      <p class="sr-q-label">Please select the ideas on the right that influenced the origin of the idea on the left. If none, press next.</p>
      <div class="sr-infl-wrap">
        <div class="sr-infl-leftcol"><div class="sr-infl-title">Idea you are considering</div>
          <div class="sr-infl-this"><div class="sr-infl-num">Idea ${idxOf(n)}</div><div class="sr-infl-body">${esc(n.body||'')}</div></div>
          <div class="sr-infl-log" id="sr-infl-log"></div></div>
        <div class="sr-infl-rightcol"><div class="sr-infl-title">Which ideas might have influenced it</div>
          <div class="sr-infl-list">${cards}</div></div>
      </div>
      <div class="sr-foot">${backBtn(true)}<button class="btn btn-primary" id="c-sr-next">Next →</button></div>
    </div>`;
  inflLog(); wireSR();
}
function inflLog(){
  const el=$('sr-infl-log'); if(!el) return; const s=CSR.seq[CSR.p]; if(!s||s.t!=='infl') return; const n=CSR.ideas[s.i];
  el.innerHTML=CSR.ideas.map(o=>CSR.infl[n.id][o.id]?`<div class="sr-infl-log-line">Idea ${idxOf(o)} influenced Idea ${idxOf(n)}</div>`:'').join('');
}
function setTabs(n){ $('sr-idea-tabs').innerHTML=CSR.ideas.map(x=>`<div class="sr-idea-tab${x.id===n.id?' sr-idea-active':' sr-tab-off'}" style="cursor:default">Idea ${idxOf(x)}</div>`).join(''); }
function renderQ(s){
  const n=CSR.ideas[s.i], N=CSR.ideas.length, round=T.sr.stage==='r1'?1:2, a=CSR.a[round][n.id]; CSR.hl=n.id;
  const last=CSR.p===CSR.seq.length-1;
  setTabs(n);
  srRight().innerHTML=`<div class="sr-right-header"><div class="sr-step-indicator">Idea ${s.i+1} of ${N}</div></div>
    <div class="sr-page" style="display:flex">
      ${QS.map((q,x)=>`<div class="sr-q-block"><p class="sr-q-label">${x+1}. ${q.text}</p>`
        +q.scale.map((l,v)=>`<label class="sr-opt"><input type="radio" name="c-${q.k}" value="${v+1}" ${a[q.k]===v+1?'checked':''}> ${l}</label>`).join('')+'</div>').join('')}
      <div class="sr-foot">${backBtn(CSR.p>0)}<button class="btn btn-primary" id="c-sr-next" disabled>${last?'Finish':'Next →'}</button></div>
    </div>`;
  showLeftTree(n); wireSR();
}
// left side: the idea's final text and its tree; the ideas that influenced it (anyone's pick) sit beside it with dotted lines tagged by participant ID
function showLeftTree(n){
  hideTreeTooltip();
  const left=$('sr-left'); left.style.display='flex'; $('sr-sub-tabs').style.display='none'; setTabs(n);
  let fb=$('sr-final-banner');
  if(!fb){ fb=document.createElement('div'); fb.id='sr-final-banner'; fb.style.cssText='flex-shrink:0;max-height:28%;overflow:auto;padding:10px 16px;background:var(--surface);border-bottom:1px solid var(--border);font-size:0.95rem;line-height:1.5'; const d=$('sr-idea-display'); d.parentNode.insertBefore(fb,d); }
  fb.style.display=''; fb.innerHTML=`<strong>Final idea:</strong> ${esc(n.body||'')}`;
  const rows=allInflRows().filter(r=>r.node_id===n.id);
  const insp=CSR.ideas.filter(o=>rows.some(r=>r.from_node_id===o.id)).map(o=>({gid:o.groupId,ids:new Set([o.id]),label:'Idea '+idxOf(o),o}));
  srDraw($('sr-idea-display'),n,null,null,insp);
  const svg=$('sr-tree-svg'), nodesEl=$('sr-tree-nodes'); if(!svg||!nodesEl) return;
  const paths=[...svg.querySelectorAll('path.edge-infl')];
  insp.slice().sort((a,b)=>idxOf(a.o)-idxOf(b.o)).forEach((g,i)=>{   // lines are drawn in idea-number order
    const p=paths[i]; if(!p) return; const pt=p.getPointAtLength(p.getTotalLength()*0.5);
    const tag=document.createElement('div'); tag.className='c-infl-tag'; tag.style.left=pt.x+'px'; tag.style.top=pt.y+'px';
    tag.textContent=pidsLabel(pidsFor(n.id,g.o.id)); nodesEl.appendChild(tag);
  });
}

// When a tree has two or more finalized ideas, only the idea being reported on is green (the others keep their "Finalized" label)
const _srDrawBase=window.srDraw;
window.srDraw=function(){
  const r=_srDrawBase.apply(this,arguments);
  const nodesEl=$('sr-tree-nodes'); if(!nodesEl) return r;
  const defCls=n=>n.tag==='ai-generated'?'t-ai-create':n.tag==='user-created'?'t-creation':n.tag==='manual-modification'?'t-manual':'t-ai-mod';
  nodesEl.querySelectorAll('.tree-node.t-finalized:not(.sr-current)').forEach(el=>{
    const n=S.nodes.find(x=>x.id===el.dataset.nodeId); if(!n) return;
    if(S.nodes.filter(x=>x.groupId===n.groupId&&x.isFinalized).length<2) return;
    el.classList.remove('t-finalized'); el.classList.add(defCls(n));
  });
  return r;
};

// ── joint pages (reflection per idea / per changed answer) ──
const ansOf=(round,nid,pid)=>T.answers.find(r=>r.round===round&&r.node_id===nid&&r.participant_id===pid)||{};
const fmt=(q,v)=>v?q.scale[v-1]:'(no answer)';
function chgItems(){
  const out=[];
  CSR.ideas.forEach((n,i)=>QS.forEach(q=>T.members.forEach(m=>{
    const x=ansOf(1,n.id,m.pid)[q.k], y=ansOf(2,n.id,m.pid)[q.k];
    if(x!=null&&y!=null&&x!==y) out.push({i,q,pid:m.pid,old:fmt(q,x),nw:fmt(q,y)});
  })));
  return out;
}
function renderJoint(st){
  showOverlay();
  const srv=T.sr.step, m=mineM(), o=otherM()||{}, N=CSR.ideas.length;
  // Back is local: it only changes what THIS person sees. The shared step (srv) moves on only when both press Next (landing page) or both are done talking.
  if(CSR.view&&(CSR.view.stage!==st||CSR.view.step>=srv)) CSR.view=null;
  const step=CSR.view?CSR.view.step:srv, past=step<srv;
  const iAcked=!past&&((m.ack_stage===st&&m.ack_step===step)||(CSR.acked&&CSR.acked.stage===st&&CSR.acked.step===step));
  const oAcked=!past&&o.ack_stage===st&&o.ack_step===step;
  const status=iAcked?`<span class="c-wait-note">Waiting for your partner to press Next…</span>`:(oAcked?`<span class="c-wait-note">Your partner is ready. Press Next when you are.</span>`:'');
  const nextBtn=`<button class="btn btn-primary" id="c-sr-next" ${iAcked?'disabled':''}>Next →</button>`;
  if(step===0){ renderIntro(st,{back:false,foot:status+nextBtn}); wireJoint(st,step,past,srv); return; }
  let item=null, n;
  if(st==='reflect') n=CSR.ideas[step-1];
  else{ item=chgItems()[step-1]; n=item?CSR.ideas[item.i]:null; }
  if(!n){ srRight().innerHTML='<div class="sr-intro"><div class="sr-intro-card"><h2 class="sr-intro-title">Loading…</h2></div></div>'; csrHideLeft(); return; }
  CSR.hl=n.id;
  // Who talks first: alternates from idea to idea; for a changed answer the owner of that answer goes first
  const sorted=T.members.map(x=>x.pid).sort(), partner=(T.members.find(x=>x.pid!==me())||{}).pid;
  const first=st==='reflect'?sorted[(step-1)%2]:item.pid, second=sorted.find(p=>p!==first);
  const turn=T.sr.turn||0, speaker=turn===0?first:second, myTurn=!past&&speaker===me();
  const WAIT='<p class="sr-q-label">Please wait for your turn to talk out loud.</p>';
  let head,body;
  if(st==='reflect'){
    head=`Reflection · Idea ${step} of ${N}`;
    body=(myTurn||past)?`<p class="sr-q-label">While looking at the idea tree, please talk out loud about how the idea developed, from the start to the final version.</p>`:WAIT;
  }else{
    const mine=item.pid===me(), who=mine?'You':'Partner';
    head=`Idea ${item.i+1} · Reflection on changed answer ${step} of ${T.sr.chg_count}`;
    const ask=speaker===item.pid
      ?`Please talk out loud about what led ${mine?'you':'your partner'} to change ${mine?'your':'their'} answer.`
      :`Please talk out loud about what you think led ${mine?'you':'your partner'} to change ${mine?'your':'their'} answer.`;
    body=`<div class="c-who">Whose answer: <strong>${who}</strong></div>
          <p class="sr-q-label">${esc(item.q.text)}</p>
          ${item.q.k==='own_partner'?`<p class="c-small">(${mine?'You answered this question about your partner.':'Your partner answered this question about you.'})</p>`:''}
          <p style="font-size:0.95rem">${mine?'Your':'Your partner’s'} response shifted from “${esc(item.old)}” to “${esc(item.nw)}”.</p>
          ${(myTurn||past)?`<p class="sr-q-label">${ask}</p>`:WAIT}`;
  }
  const talkBtn=myTurn?`<button class="btn btn-primary" id="c-sr-talk" ${CSR.talk&&CSR.talk.stage===st&&CSR.talk.step===step&&CSR.talk.turn===turn?'disabled':''}>I am done talking</button>`:'';
  setTabs(n);
  srRight().innerHTML=`<div class="sr-right-header"><div class="sr-step-indicator">${head}</div></div><div class="sr-page" style="display:flex">${body}<div class="sr-foot">${backBtn(step>0)}${past?nextBtn:talkBtn}</div></div>`;
  showLeftTree(n); wireJoint(st,step,past,srv,turn);
}
function wireJoint(st,step,past,srv,turn){
  const bk=$('c-sr-back'); if(bk) bk.onclick=()=>{ CSR.view={stage:st,step:step-1}; renderSR(true); };
  const tk=$('c-sr-talk');
  if(tk) tk.onclick=async()=>{
    if(CSR.busy) return; CSR.busy=true; tk.disabled=true; CSR.talk={stage:st,step,turn};
    const r=await api('/api/c/sr/talk-done',{code:T.code,pid:me(),stage:st,step,turn}); CSR.busy=false;
    if(!r.ok){ CSR.talk=null; toast(r.data.error||'Could not continue. Please try again.','var(--red)'); tk.disabled=false; return; }
    pollOnce();
  };
  const nx=$('c-sr-next'); if(!nx) return;
  nx.onclick=async()=>{
    if(past){ CSR.view=step+1<srv?{stage:st,step:step+1}:null; renderSR(true); return; }   // catching up to the shared step: nothing to send
    if(CSR.busy) return; CSR.busy=true; nx.disabled=true; CSR.acked={stage:st,step};
    const r=await api('/api/c/sr/joint-next',{code:T.code,pid:me(),stage:st,step}); CSR.busy=false;
    if(!r.ok){ CSR.acked=null; toast(r.data.error||'Could not continue. Please try again.','var(--red)'); nx.disabled=false; return; }
    renderSR(true); pollOnce();
  };
}

// ── answering on your own ──
function wireSR(){
  const s=CSR.seq&&CSR.seq[CSR.p], nx=$('c-sr-next'), bk=$('c-sr-back');
  if(!s||T.sr.stage==='reflect'||T.sr.stage==='chg') return;
  if(s.t==='infl'){
    document.querySelectorAll('.sr-infl-card').forEach(el=>el.onclick=()=>{
      const n=CSR.ideas[s.i], oid=el.dataset.oid;
      if(CSR.infl[n.id][oid]) delete CSR.infl[n.id][oid]; else CSR.infl[n.id][oid]=true;
      el.classList.toggle('sr-selected',!!CSR.infl[n.id][oid]); inflLog();
    });
  }
  if(s.t==='q'){
    const round=T.sr.stage==='r1'?1:2, a=CSR.a[round][CSR.ideas[s.i].id];
    const upd=()=>{ nx.disabled=!QS.every(q=>a[q.k]); };
    QS.forEach(q=>document.querySelectorAll(`input[name="c-${q.k}"]`).forEach(r=>r.onchange=()=>{ a[q.k]=+r.value; upd(); }));
    upd();
  }
  if(bk) bk.onclick=()=>{ if(CSR.p>0){ CSR.p--; while(CSR.p>0&&CSR.seq[CSR.p].t==='waitinfl') CSR.p--; renderLocal(); } };
  if(nx) nx.onclick=async()=>{
    if(CSR.busy) return;
    const st=T.sr.stage;
    if(s.t==='infl'&&CSR.seq[CSR.p+1]&&CSR.seq[CSR.p+1].t==='infl'){ CSR.p++; renderLocal(); return; }
    if(s.t==='infl'){   // last influence page: save everyone's picks of this member
      CSR.busy=true; nx.disabled=true;
      const picks=[]; CSR.ideas.forEach(n=>CSR.cand[n.id].forEach(oid=>picks.push({node_id:n.id,from_node_id:oid,checked:!!CSR.infl[n.id][oid]})));
      const r=await api('/api/c/sr/influence',{code:T.code,pid:me(),picks}); CSR.busy=false;
      if(!r.ok){ toast(r.data.error||'Could not save your answers. Please try again.','var(--red)'); nx.disabled=false; return; }
      CSR.inflSubmitted=true; CSR.inflDone=true; CSR.p++; renderLocal(); pollOnce(); return;
    }
    if(s.t==='intro'||CSR.p<CSR.seq.length-1){ CSR.p++; renderLocal(); return; }
    // last rating page: save this member's round
    CSR.busy=true; nx.disabled=true;
    const round=st==='r1'?1:2;
    const answers=CSR.ideas.map(n=>Object.assign({node_id:n.id},CSR.a[round][n.id]));
    const r=await api('/api/c/sr/round',{code:T.code,pid:me(),round,answers}); CSR.busy=false;
    if(!r.ok){ toast(r.data.error||'Could not save your answers. Please try again.','var(--red)'); nx.disabled=false; return; }
    const m=mineM(); if(round===1) m.r1_done=true; else m.r2_done=true;
    renderSR(true); pollOnce();
  };
}
// Finished with this round, the teammate has not: wait. Reflection only starts after BOTH have answered.
function renderWaitPartner(st){ renderWaitMsg(otherM()); }
// Everything is done: the shared tree with everyone's dotted lines (tagged with participant IDs)
function renderFinal(){
  // Back to the ideation platform, exactly as in Condition A after the questions: the tree is live again
  $('self-report-modal').style.display='none'; hideTreeTooltip(); CSR.hl=null;
  CSR.on=false; CSR.over=true; window.TREE_READONLY=false;
  document.body.classList.remove('c-sr-mode');
  $('c-sr').style.display='none'; $('c-sr').innerHTML='';
  const side=document.querySelector('.a5-side:not(.c-sr)'); if(side) side.style.display='';
  const bd=$('btn-done'); if(bd) bd.style.display='none';
  softRefresh();
}
