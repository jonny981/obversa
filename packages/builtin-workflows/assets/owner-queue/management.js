// One conversation per factory. Only the pane layout and unsent text live in the browser.
(() => {
  const pane=document.getElementById('management-pane');
  if(pane.dataset.available!=='true')return;
  const get=id=>document.getElementById('management-'+id);
  const make=(tag,text)=>{const node=document.createElement(tag);node.textContent=text;return node;};
  const composer=window.sessionChat.composer(get('form'),{input:'management-input',send:'management-send',stop:'management-interrupt'},'Message');
  const toggle=get('toggle'), input=composer.input, dialog=get('record'), divider=get('divider');
  const mobile=matchMedia('(max-width:760px)'), path='/api/management';
  let snapshot,stream,busy=false,connected=false,version=0,recordRead=0,actionsSignature;
  function stored(key){try{return localStorage.getItem('factory-management:'+key);}catch{return null;}}
  function save(key,value){try{localStorage.setItem('factory-management:'+key,value);}catch{}}
  function status(message){get('status').textContent=message;}
  function width(value){
    const max=Math.max(300,Math.floor(innerWidth*.6)),actual=Math.max(280,Math.min(max,value));
    document.body.style.setProperty('--management-width',actual+'px');
    divider.setAttribute('aria-valuemin','280');divider.setAttribute('aria-valuemax',String(max));divider.setAttribute('aria-valuenow',String(actual));
  }
  function resize(value){save('width',String(value));width(value);}
  width(Number(stored('width'))||390);
  window.addEventListener('resize',()=>width(Number(stored('width'))||390));
  divider.onpointerdown=event=>{divider.setPointerCapture(event.pointerId);};
  divider.onpointermove=event=>{if(divider.hasPointerCapture(event.pointerId))resize(event.clientX);};
  divider.onkeydown=event=>{
    if(!['ArrowLeft','ArrowRight','Home'].includes(event.key))return;
    event.preventDefault();resize(event.key==='Home'?390:Number(divider.getAttribute('aria-valuenow'))+(event.key==='ArrowLeft'?-20:20));
  };
  const conversationSettings=window.sessionChat.settings(value=>post('settings',value));
  pane.querySelector('.management-bar h2').after(conversationSettings.panel);
  function controls(){
    const working=snapshot?.status==='working';
    conversationSettings.update(snapshot?.settings,busy || !connected || working);
    get('send').disabled=busy || !connected || !snapshot || working || !input.value.trim();
    get('interrupt').hidden=!working;get('interrupt').disabled=busy || !connected;
    get('retry').hidden=snapshot?.status!=='interrupted';get('retry').disabled=busy || !connected;
    for(const button of document.querySelectorAll('#management-pane button[data-decision],#waiting [data-proposal] button[data-decision]'))button.disabled=busy || !connected;
  }
  function sessionButton(key,title,sourceRef) {
    const button=make('button','Open');button.type='button';button.setAttribute('aria-label','Open '+title);
    button.onclick=async()=>{
      try{
        if(sourceRef){
          const response=await fetch(path+'/records/'+encodeURIComponent(sourceRef));
          if(!response.ok)throw Error('The saved record is unavailable.');
          const record=await response.json();
          if(!key){await readRecord(sourceRef,title);return;}
          if(record.sessionKey!==key)throw Error('This session is no longer waiting. Read the current queue.');
        }
        if(dialog.open)dialog.close();window.briefSession.open(key);
      }catch(error){if(dialog.open)dialog.close();status(error.message);}
    };return button;
  }
  function issueCard(issue,key,ref){
    const card=make('div','');card.className='management-issue';
    window.queueIssue(card,issue,issue.state);
    card.append(sessionButton(key,issue.id,ref));return card;
  }
  async function savedCard(offered,placeholder){
    try{
      const response=await fetch(path+'/records/'+encodeURIComponent(offered.sourceRef));
      if(!response.ok)return;
      const record=await response.json();
      let issue=record.issue;
      if(!issue && record.sessionKey===offered.key){
        const row=(await (await fetch('/items')).json()).find(item=>item.key===offered.key && item.status==='waiting');
        if(row)issue={id:row.id,title:row.title,state:{brief:'Waiting for your brief',plan:'Waiting for your plan review',outcome:'Waiting for your outcome review'}[row.kind]};
      }
      if(issue && placeholder.isConnected){
        const card=issueCard(issue,record.sessionKey,offered.sourceRef);card.classList.add('management-offer');placeholder.replaceWith(card);
      }
    }catch{/* The record remains available from its citation. */}
  }
  async function readRecord(id,title){
    const request=++recordRead;dialog.querySelector('h2').textContent=title;
    const body=dialog.querySelector('pre');body.textContent='Reading record…';dialog.querySelector('.record-session')?.remove();
    if(!dialog.open)dialog.showModal();
    dialog.querySelector('button').focus();
    try{
      const response=await fetch(path+'/records/'+encodeURIComponent(id));
      if(!response.ok)throw Error((await response.text()) || 'Record unavailable.');
      const record=await response.json();if(!dialog.open || request!==recordRead)return;
      dialog.querySelector('h2').textContent=record.title;body.textContent=record.text;
      if(record.sessionKey){const open=sessionButton(record.sessionKey,record.title,id);open.className='record-session';dialog.append(open);}
    }catch(error){if(request===recordRead)body.textContent=error.message;}
  }
  dialog.querySelector('button').onclick=()=>dialog.close();
  function citation(source,ref=source.id){
    const button=make('button',source.title);button.type='button';button.className='management-cite';
    button.onclick=()=>readRecord(ref,source.title);return button;
  }
  function proposalCard(proposal,submit){
    const view=proposal.presentation || {}, card=make('section','');
    card.className='proposal-card';card.dataset.status=proposal.status;
    const accept=view.acceptLabel || proposal.action;
    const heading=view.heading || proposal.action.replace(/\?$/,'')+'?';
    if(proposal.status!=='pending'){
      const fallback={applied:proposal.action+' agreed',rejected:'Declined: '+proposal.action,
        stale:'Changed before you answered',uncertain:'Check the result before retrying',
        'confirmed-preview':'Preview confirmed'};
      const text=proposal.status==='stale' ? (proposal.staleReason || 'The saved record changed before you answered.') : (view.receipt || fallback[proposal.status] || proposal.status);
      card.append(make('span',text));
      if(proposal.answeredAt){
        const date=new Date(proposal.answeredAt);
        if(Number.isFinite(date.getTime())){const time=make('time',date.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}));time.dateTime=proposal.answeredAt;card.append(' at ',time);}
      }
      return card;
    }
    card.append(make('h3',heading));
    const issue=make('p','');issue.className='proposal-issue';
    if(view.issue){issue.append(make('code',view.issue.id),' ',view.issue.title);}
    else issue.textContent=proposal.target;
    card.append(issue);
    const effect=view.effect || proposal.effect || '';
    const commit=view.commit || effect.match(/\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/i)?.[0];
    card.append(make('p',effect.replace(/\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/gi,sha=>sha.slice(0,7))));
    if(commit){
      const copy=make('button','Copy'),commitRow=make('div','');commitRow.className='proposal-commit';
      copy.type='button';copy.setAttribute('aria-label','Copy full commit');
      copy.onclick=async()=>{try{await navigator.clipboard.writeText(commit);copy.textContent='Copied';}catch{copy.textContent='Copy unavailable';}};
      commitRow.append('Commit ',make('code',commit.slice(0,7)),copy);card.append(commitRow);
    }
    const actions=make('div','');actions.className='proposal-actions';
    function button(label,action,choice){
      const el=make('button',label);el.type='button';el.dataset.decision=choice===undefined?action:String(choice);
      el.onclick=()=>submit(action,{id:proposal.id,revision:proposal.revision,...(choice===undefined?{}:{accept:choice})});actions.append(el);
    }
    button(accept,'decision',true);button(view.rejectLabel || 'Not now','decision',false);
    if(view.raiseBudgetLabel)button(view.raiseBudgetLabel,'raise-budget');
    card.append(actions);return card;
  }
  window.managementProposalCard=proposalCard;
  function draw(data){
    const previous=snapshot; snapshot=data;connected=true;
    window.queueProposals?.(data.proposals || [],post);
    const sources=new Map((data.sources || []).map(source=>[source.id,source]));
    const thread=pane.querySelector('.management-thread'),follow=thread.scrollHeight-thread.scrollTop-thread.clientHeight<90;
    const log=get('messages');
    for(const row of [...log.children])if(!data.messages.some(msg=>msg.id===row.dataset.id))row.remove();
    for(const msg of data.messages){
      let article=Array.from(log.children).find(row=>row.dataset.id===msg.id);
      if(!article){article=window.sessionChat.message(msg,'Management');log.append(article);}
      window.sessionChat.actions(article,msg,{edit:msg.canEdit,retry:msg.canRetry,
        onEdit:text=>post('edit',{messageId:msg.id,requestId:crypto.randomUUID(),text}),
        onRetry:()=>post('retry',{messageId:msg.id,requestId:crypto.randomUUID()})});
      const body=article.querySelector('.message-body');
      const signature=JSON.stringify([msg.text,msg.citations,data.sources]);
      if(body.dataset.signature===signature)continue;
      body.dataset.signature=signature;
      window.sessionChat.write(body,msg,id=>{
        const ref=msg.citations?.find(entry=>entry.id===id)?.ref,source=sources.get(id);
        if(!ref && (msg.citations || !source))return;
        const button=citation(source || {id,title:id},ref || id);
        const number=(msg.citations || data.sources).findIndex(entry=>entry.id===id)+1;
        button.setAttribute('aria-label',button.textContent);button.title=button.textContent;
        button.textContent='['+number+']';button.classList.add('inline-reference');return button;
      });
    }
    const pinned=get('sources'),pins=data.pinnedSources || [];
    if(pinned.dataset.signature!==JSON.stringify([pins,data.sources])){
      pinned.dataset.signature=JSON.stringify([pins,data.sources]);pinned.replaceChildren();
      for(const id of pins){const source=sources.get(id);if(!source)continue;
        if(!pinned.childElementCount)pinned.append(make('h3','Pinned records'));
        const row=make('div','');row.append(citation(source));pinned.append(row);
      }
    }
    get('starters').hidden=Boolean(data.messages.length || data.proposals?.length || pins.length || data.openSession);
    const issues=data.messages.flatMap(message=>(message.issues||[]).map(issue=>({...issue,messageId:message.id})));
    const actions=get('actions'), signature=JSON.stringify([data.proposals,data.openSession,issues]);
    if(signature!==actionsSignature){
      actionsSignature=signature;actions.replaceChildren();
      for(const section of log.querySelectorAll('.management-offer'))section.remove();
      function attach(node,messageId){
        node.classList.add('management-offer');
        const article=messageId && Array.from(log.children).find(row=>row.dataset.id===messageId);
        (article || actions).append(node);
      }
      for(const issue of issues)attach(issueCard(issue,issue.sessionKey,issue.sourceRef),issue.messageId);
      const offered=data.openSession;
      if(offered && !issues.some(issue=>issue.messageId===offered.messageId && (issue.sessionKey===offered.key || issue.sourceRef===offered.sourceRef))){
        if(offered.issue)attach(issueCard(offered.issue,offered.key,offered.sourceRef),offered.messageId);
        else{
          const placeholder=make('span','');attach(placeholder,offered.messageId);
          void savedCard(offered,placeholder);
        }
      }
      for(const proposal of data.proposals || []){
        const card=proposalCard(proposal,post);
        attach(card,proposal.messageId);
      }
    }
    const pending=stored('request');
    if(pending && data.messages.some(msg=>msg.role==='owner' && msg.id===pending)){
      if(input.value===stored('sent')){input.value='';save('draft','');}
      save('request','');save('sent','');
    }
    const activity=get('activity');activity.hidden=data.status!=='working';activity.textContent=data.activity || 'Reading the factory records…';
    status(data.error || '');controls();composer.resize();
    if(follow){thread.scrollTop=thread.scrollHeight;get('new').hidden=true;}
    else if(previous?.messages.at(-1)?.text!==data.messages.at(-1)?.text)get('new').hidden=false;
    get('new').onclick=()=>{thread.scrollTop=thread.scrollHeight;get('new').hidden=true;};
    if(previous?.status==='working' && data.status==='idle' && !pane.hidden && !dialog.open && !document.body.classList.contains('brief-active') && (pane.contains(document.activeElement)||document.activeElement===document.body))input.focus({preventScroll:true});
  }
  async function post(action,body){
    if(busy || !connected)return;
    busy=true;controls();const prior=version;
    try{
      const response=await fetch(path+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if(!response.ok)throw Error((await response.text()) || 'The request could not be saved.');
      if(response.headers.get('content-type')?.includes('application/json')){const data=await response.json();if(version===prior)draw(data);}
    }catch(error){status(error.message);if(pane.hidden)document.getElementById('status').textContent=error.message;}finally{busy=false;controls();}
  }
  function open(value,focus=true){
    pane.hidden=!value;document.body.classList.toggle('management-open',value);
    toggle.setAttribute('aria-expanded',String(value));toggle.title=(value?'Close':'Open')+' management (M)';save('open',value?'yes':'no');
    if(!value){if(focus)toggle.focus();return;}
    composer.resize();if(focus)input.focus();
  }
  function connect(){
    const events=new EventSource(path+'/events');stream=events;
    const previous=version;
    events.addEventListener('snapshot',event=>{if(stream!==events)return;
      try{version++;draw(JSON.parse(event.data));}catch{status('The management conversation could not be read.');}});
    events.onerror=()=>{if(stream===events){connected=false;controls();status('Connection interrupted. Reconnecting…');}};
    fetch(path).then(async response=>{if(!response.ok)throw Error((await response.text()) || 'Management is unavailable.');
      const data=await response.json();if(stream===events && previous===version)draw(data);
    }).catch(error=>{if(stream===events && previous===version)status(error.message);});
  }
  for(const question of get('starters').querySelectorAll('button'))question.onclick=()=>{
    if(!connected || busy)return;
    input.value=question.textContent;input.dispatchEvent(new Event('input',{bubbles:true}));get('form').requestSubmit();
  };
  toggle.hidden=false;toggle.onclick=()=>open(pane.hidden);get('close').onclick=()=>open(false);
  input.value=stored('draft') || '';
  input.oninput=()=>{save('draft',input.value);controls();};
  get('form').onsubmit=event=>{
    event.preventDefault();if(get('send').disabled)return;
    const text=input.value,requestId=(stored('sent')===text && stored('request')) || crypto.randomUUID();
    save('request',requestId);save('sent',text);void post('turn',{text,requestId});
  };

  get('retry').onclick=()=>post('continue',{requestId:crypto.randomUUID()});
  get('interrupt').onclick=()=>post('interrupt',{});
  document.addEventListener('keydown',event=>{
    if(document.body.classList.contains('brief-active') || document.querySelector('dialog[open]') || event.ctrlKey || event.metaKey || event.altKey)return;
    if(event.key==='Escape' && !pane.hidden && (pane.contains(event.target)||mobile.matches)){event.preventDefault();open(false);return;}
    if(event.key.toLowerCase()==='m' && !event.target.closest('input,textarea,select,[contenteditable=true]')){event.preventDefault();open(pane.hidden);}
  });
  connect();
  if(stored('open')==='yes')open(true,false);
})();
