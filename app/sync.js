'use strict';
// Two-way sync with Google Calendar (events) and Google Tasks (chores), in the same form the tablet app uses.
const CLIENT_ID='1031526893983-i062lf4eq317fgoq4hhksd3mu6jh7fsg.apps.googleusercontent.com';
const S_EVENTS='https://www.googleapis.com/auth/calendar.events';
const S_LIST='https://www.googleapis.com/auth/calendar.calendarlist.readonly';
const S_TASKS='https://www.googleapis.com/auth/tasks';
const CAL='https://www.googleapis.com/calendar/v3/';
const TASKS='https://tasks.googleapis.com/tasks/v1/lists/%40default/tasks';
const TOKEN='calandex-web-token';
let tokenClient=null,syncing=false,again=false,status='',trouble=false;

const token=()=>{try{const t=JSON.parse(localStorage.getItem(TOKEN));return t&&t.until>Date.now()?t:null}catch(e){return null}};
const forgetToken=()=>{try{localStorage.removeItem(TOKEN)}catch(e){}};
const say=(text,bad)=>{status=text;trouble=!!bad;render()};

// Must run straight from a tap, or the browser blocks Google's window.
function signIn(){
  if(!window.google||!google.accounts){say('Google sign-in has not loaded. Check the internet connection and reopen the page.',true);return}
  if(!tokenClient)tokenClient=google.accounts.oauth2.initTokenClient({
    client_id:CLIENT_ID,scope:[S_EVENTS,S_LIST,S_TASKS].join(' '),
    callback:r=>{
      if(!r.access_token){say('Google did not allow access.',true);return}
      const has=s=>google.accounts.oauth2.hasGrantedAllScopes(r,s);
      if(!has(S_EVENTS)||!has(S_LIST)){say('Calendar access was not ticked. Tap Sync and allow it.',true);return}
      try{localStorage.setItem(TOKEN,JSON.stringify({key:r.access_token,tasks:has(S_TASKS),until:Date.now()+(r.expires_in-60)*1000}))}catch(e){}
      data.google.on=true;save();sync();
    },
    error_callback:()=>say('The Google window was closed or blocked. Tap Sync to try again.',true)
  });
  tokenClient.requestAccessToken({prompt:''});
}

async function api(method,url,body,etag){
  const t=token();
  if(!t)throw{expired:true};
  const headers={Authorization:'Bearer '+t.key};
  if(body)headers['Content-Type']='application/json';
  if(etag)headers['If-Match']=etag;
  const r=await fetch(url,{method,headers,body:body?JSON.stringify(body):undefined,cache:'no-store'});
  if(r.status===401){forgetToken();throw{expired:true}}
  let json={};
  try{json=await r.json()}catch(e){}
  if(r.status===403||r.status===429||r.status>=500)throw{message:((json.error&&json.error.message)||'Google refused the request')+' ('+r.status+')'};
  return{code:r.status,json};
}
async function pages(url){
  let out=[],page='';
  for(let i=0;i<40;i++){
    const{code,json}=await api('GET',url+(page?'&pageToken='+encodeURIComponent(page):''));
    if(code!==200)throw{message:((json.error&&json.error.message)||'Could not read from Google')+' ('+code+')'};
    out=out.concat(json.items||[]);
    page=json.nextPageToken;
    if(!page)return out;
  }
  throw{message:'Too much to read from Google'};
}

// ---------- translating ----------
const zone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone;
const whoText=w=>w.length?w.join(', '):'Everyone';
const shownTitle=(title,who)=>who.length?title+' ('+who.join(', ')+')':title;
function splitTitle(title){
  const open=title.lastIndexOf(' (');
  if(open>=0&&title.endsWith(')')){
    const who=title.slice(open+2,-1).split(', ').filter(Boolean);
    if(who.length&&who.every(n=>data.names.includes(n)))return{title:title.slice(0,open),who};
  }
  return{title,who:[]};
}
function toGoogle(e){
  const o={summary:shownTitle(e.title,e.who),description:e.notes,location:e.place,extendedProperties:{private:{who:whoText(e.who)}}};
  const last=e.last&&e.last>e.date?e.last:e.date;
  if(e.allDay){o.start={date:e.date,dateTime:null};o.end={date:add(last,1),dateTime:null}}
  else{
    let endDay=last,end=e.end;
    if(!end){const[h,m]=e.start.split(':').map(Number);end=String((h+1)%24).padStart(2,'0')+':'+String(m).padStart(2,'0');if(h===23)endDay=add(last,1)}
    else if(endDay===e.date&&end<=e.start)endDay=add(e.date,1);
    o.start={dateTime:e.date+'T'+e.start+':00',timeZone:zone(),date:null};
    o.end={dateTime:endDay+'T'+end+':00',timeZone:zone(),date:null};
  }
  return o;
}
function fromGoogle(o,e){
  const mine=(o.extendedProperties&&o.extendedProperties.private)||{};
  let title=o.summary||'(No title)',who;
  if(mine.who!==undefined){
    who=mine.who==='Everyone'?[]:mine.who.split(', ').filter(Boolean);
    for(const n of who)if(!data.names.includes(n))data.names.push(n);
    const suffix=' ('+whoText(who)+')';
    if(who.length&&title.endsWith(suffix))title=title.slice(0,-suffix.length);
  }else({title,who}=splitTitle(title));
  Object.assign(e,{title,who,notes:o.description||'',place:o.location||'',gid:o.id,etag:o.etag,series:o.recurringEventId||'',repeat:0,dirty:false,last:''});
  const a=o.start||{},b=o.end||{};
  if(a.dateTime){
    e.allDay=false;e.date=a.dateTime.slice(0,10);e.start=a.dateTime.slice(11,16);
    e.end=b.dateTime?b.dateTime.slice(11,16):'';
    const endDay=b.dateTime?b.dateTime.slice(0,10):e.date;
    if(endDay>e.date&&!(e.end==='00:00'&&endDay===add(e.date,1)))e.last=endDay;
  }else{
    e.allDay=true;e.date=a.date;e.start='';e.end='';
    if(b.date&&add(b.date,-1)>e.date)e.last=add(b.date,-1);
  }
  return e;
}

// ---------- calendar ----------
const eventsUrl=()=>CAL+'calendars/'+encodeURIComponent(data.google.calendar)+'/events';

async function chooseAccount(){
  const{code,json}=await api('GET',CAL+'users/me/calendarList?minAccessRole=writer&maxResults=250');
  if(code!==200)throw{message:'Could not read your calendar list ('+code+')'};
  const list=json.items||[];
  data.google.calendars=list.map(c=>({id:c.id,name:c.summaryOverride||c.summary||c.id}));
  const primary=(list.find(c=>c.primary)||{}).id||'';
  const known=list.some(c=>c.id===data.google.calendar);
  if(data.google.account&&data.google.account!==primary){unlink();data.google.calendar=primary}
  else if(!known){if(data.google.calendar)unlink();data.google.calendar=primary}
  data.google.account=primary;
}
/** Forget copies that belong to another account or calendar; keep what has not been sent yet. */
function unlink(){
  data.events=data.events.filter(e=>!e.gid||e.dirty);
  data.chores=data.chores.filter(c=>!c.gid||c.dirty);
  for(const x of[...data.events,...data.chores]){x.gid='';x.etag='';x.series='';x.dirty=true}
  data.gone=[];data.goneTasks=[];
}
function setCalendar(id){unlink();data.google.calendar=id;save();sync()}

async function sendDeletes(){
  for(const g of[...data.gone]){
    const{code}=await api('DELETE',eventsUrl()+'/'+encodeURIComponent(g));
    if(code<300||code===404||code===410)data.gone=data.gone.filter(x=>x!==g);
  }
}

async function sendEvents(problems){
  for(const id of data.events.filter(e=>!e.gid||e.dirty).map(e=>e.id)){
    let e=data.events.find(x=>x.id===id);
    if(!e)continue;
    const rev=e.rev,repeat=e.repeat,isNew=!e.gid,body=toGoogle(e);
    let r;
    if(isNew){
      const first=Object.assign({id:e.id},body);
      if(repeat)first.recurrence=['RRULE:FREQ='+['','DAILY','WEEKLY','MONTHLY','YEARLY'][repeat]];
      for(const k of['start','end'])delete first[k][first[k].date===null?'date':'dateTime'];
      r=await api('POST',eventsUrl(),first);
      if(r.code===409)r=await api('PATCH',eventsUrl()+'/'+e.id,body);
    }else{
      r=await api('PATCH',eventsUrl()+'/'+encodeURIComponent(e.gid),body,e.etag);
      if(r.code===412){
        if(confirm('"'+e.title+'" was also changed somewhere else.\n\nOK = keep the change made here\nCancel = keep the other one'))
          r=await api('PATCH',eventsUrl()+'/'+encodeURIComponent(e.gid),body);
        else{e=data.events.find(x=>x.id===id);if(e)e.dirty=false;continue}
      }
      if(r.code===404||r.code===410){data.events=data.events.filter(x=>x.id!==id);problems.push('"'+e.title+'" had been deleted elsewhere.');continue}
    }
    if(r.code!==200){problems.push('"'+e.title+'" was not sent ('+r.code+').');continue}
    e=data.events.find(x=>x.id===id);
    if(!e){data.gone.push(r.json.id);continue}      // deleted while it was being sent
    e.gid=r.json.id;e.etag=r.json.etag;
    if(e.rev===rev){
      e.dirty=false;
      if(isNew&&repeat)data.events=data.events.filter(x=>x!==e);   // the single days are read back below
    }
  }
}

async function readEvents(){
  const from=add(todayIso(),-31),to=add(todayIso(),400);
  const list=await pages(eventsUrl()+'?singleEvents=true&maxResults=250&timeZone='+encodeURIComponent(zone())
    +'&timeMin='+encodeURIComponent(from+'T00:00:00Z')+'&timeMax='+encodeURIComponent(to+'T00:00:00Z'));
  const seen=new Set();
  for(const o of list){
    if(o.status==='cancelled'||!o.start)continue;
    seen.add(o.id);
    if(data.gone.includes(o.id)||data.gone.includes(o.recurringEventId))continue;
    let e=data.events.find(x=>x.gid===o.id||x.id===o.id);
    if(e&&e.dirty)continue;
    if(!e){e={id:o.id,rev:0};data.events.push(e)}
    fromGoogle(o,e);
  }
  // inside the dates just read, anything Google no longer has was deleted elsewhere
  data.events=data.events.filter(e=>!(e.gid&&!e.dirty&&!seen.has(e.gid)&&e.date>from&&e.date<add(to,-1)));
}

// ---------- chores ----------
function toTask(c){
  const o={title:shownTitle(c.title,c.who),due:c.day?c.day+'T00:00:00.000Z':null,status:c.done?'completed':'needsAction'};
  if(!c.done)o.completed=null;
  return o;
}
async function syncChores(problems){
  const list=await pages(TASKS+'?maxResults=100&showCompleted=true&showHidden=true&showDeleted=true');
  for(const g of[...data.goneTasks]){
    const{code}=await api('DELETE',TASKS+'/'+encodeURIComponent(g));
    if(code<300||code===404||code===410)data.goneTasks=data.goneTasks.filter(x=>x!==g);
  }
  const sent=new Set();
  for(const id of data.chores.filter(c=>!c.gid||c.dirty).map(c=>c.id)){
    let c=data.chores.find(x=>x.id===id);
    if(!c)continue;
    if(!c.gid){
      // the same chore may already be there, typed on the tablet
      const taken=new Set(data.chores.map(x=>x.gid));
      const twin=list.find(o=>!o.deleted&&!taken.has(o.id)&&!data.goneTasks.includes(o.id)&&o.title===shownTitle(c.title,c.who)&&(o.due||'').slice(0,10)===c.day);
      if(twin)c.gid=twin.id;
    }
    const rev=c.rev,body=toTask(c);
    let r;
    if(c.gid)r=await api('PATCH',TASKS+'/'+encodeURIComponent(c.gid),body);
    else{if(body.due===null)delete body.due;delete body.completed;r=await api('POST',TASKS,body)}
    if(r.code!==200){problems.push('Chore "'+c.title+'" was not sent ('+r.code+').');continue}
    sent.add(r.json.id);
    c=data.chores.find(x=>x.id===id);
    if(!c){data.goneTasks.push(r.json.id);continue}
    c.gid=r.json.id;
    if(c.rev===rev)c.dirty=false;
  }
  const seen=new Set(sent),recent=add(todayIso(),-14);
  for(const o of list){
    if(sent.has(o.id)||data.goneTasks.includes(o.id))continue;
    let c=data.chores.find(x=>x.gid===o.id);
    if(o.deleted){if(c&&!c.dirty)data.chores=data.chores.filter(x=>x!==c);continue}
    seen.add(o.id);
    if(c&&c.dirty)continue;
    const done=o.status==='completed';
    if(!c){
      if(!o.title||done&&(o.completed||'').slice(0,10)<recent)continue;   // old history
      c={id:newId(),rev:0,who:[],cleared:false};data.chores.push(c);
    }
    const named=splitTitle(o.title||c.title);
    Object.assign(c,{title:named.title,who:named.who.length?named.who:c.who.filter(n=>data.names.includes(n)),day:(o.due||'').slice(0,10),done,gid:o.id,dirty:false});
    if(!done)c.cleared=false;
  }
  data.chores=data.chores.filter(c=>!(c.gid&&!c.dirty&&!seen.has(c.gid)));
}

// ---------- the whole thing ----------
async function sync(){
  if(!data.google.on)return;
  if(!token()){say('Tap Sync to reconnect to Google.',true);return}
  if(syncing){again=true;return}
  syncing=true;say('Syncing…');
  const problems=[];
  try{
    await chooseAccount();
    await sendDeletes();
    await sendEvents(problems);
    await readEvents();
    if(token().tasks)await syncChores(problems);else problems.push('Chores are not syncing: Tasks access was not ticked.');
    status='Synced '+new Date().toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+(problems.length?'. '+problems.join(' '):'');
    trouble=problems.length>0;
  }catch(e){
    status=e.expired?'Tap Sync to reconnect to Google.':'Not synced. '+(e.message==='Failed to fetch'?'You seem to be offline.':e.message||'');
    trouble=true;again=false;
  }
  syncing=false;persist();render();
  if(again){again=false;sync()}
}

function syncMenu(){
  if(!data.google.on||!token()){
    if(!data.google.on){
      show('Sync with Google',el('p',{class:'muted'},'Events go to Google Calendar and chores to Google Tasks, so your tablet and this device see the same things. Use the same Google account and calendar as the tablet.'),
        actions(btn('Cancel',()=>box.close()),btn('Connect Google',()=>{box.close();signIn()},'go')));
    }else signIn();
    return;
  }
  const pick=el('select',{},data.google.calendars.map(c=>el('option',{value:c.id},c.name)));
  pick.value=data.google.calendar;
  pick.onchange=()=>{if(confirm('Sync with this calendar instead?'))setCalendar(pick.value);else pick.value=data.google.calendar};
  show('Google sync',el('p',{class:'muted'},status||'Connected as '+data.google.account),field('Calendar (choose the one your tablet uses)',pick),
    actions(btn('Disconnect',()=>{if(confirm('Disconnect? What is on this device stays.')){forgetToken();data.google.on=false;status='';box.close();save()}},'red'),btn('Done',()=>box.close()),btn('Sync now',()=>{box.close();sync()},'go')));
}
