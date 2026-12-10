// The server owns the conversation and the agreed text. Only the unsent draft stays in the browser.
window.briefSession = (() => {
  const pane = document.getElementById('brief-session'), queue = document.getElementById('queue-view');
  let sequence=0, key, stream, snapshot, opener, busy = false, closing, returning=false, connected=false, changes = [], lastText, firstRevision, actionId, compared, reading, confirmRevision, receiptId, receiptCount, factsHash, confirming, confirmedMessage, confirmedPr;
  const $ = selector => pane.querySelector(selector);
  const el = (tag,text) => { const node = document.createElement(tag); node.textContent = text; return node; };
  const api = () => '/api/session/' + encodeURIComponent(key);
  const route = () => location.pathname.match(/^\/session\/([^/]+)$/)?.[1];
  const storageKey = suffix => 'brief-session:' + key + ':' + suffix;
  function saved(suffix) { try { return localStorage.getItem(storageKey(suffix)); } catch { return null; } }
  function save(suffix,value) { try { localStorage.setItem(storageKey(suffix),value); } catch { /* Storage is optional. */ } }
  function notice(message) { $('#brief-notice').textContent=message; }
  let conversationSettings;
  function controls() {
    const working=snapshot?.status==='working', pending=snapshot?.pendingDecision, done=['agreed','stopped','approved','sent-back'].includes(snapshot?.status);
    conversationSettings?.update(snapshot?.settings,busy || !connected || working || done || !!pending);
    $('#brief-send').disabled=busy || !connected || !snapshot || working || done || !!pending || !$('#brief-message').value.trim();
    $('#outcome-send-back').disabled=busy || !connected || !snapshot || working || done || !!pending;
    const plan=snapshot?.plan;
    const undecided=plan?.proposals.some((_,i)=>!plan.choices[i+1]);
    $('#brief-agree').disabled=busy || !connected || !snapshot || working || done || !!undecided || !!plan?.error || !!snapshot?.briefError || (snapshot?.kind==='outcome' && !!snapshot.facts?.decisions?.pendingOverrides?.length);
    for(const button of pane.querySelectorAll('[data-brief-action]'))button.disabled=busy || !connected || working || done || !!pending;
    for(const row of pane.querySelectorAll('.plan-proposal'))row.disabled=busy || !connected || working || done || !!pending;
    $('#brief-interrupt').hidden=!working || !!pending;$('#brief-send').hidden=working;
    $('#brief-continue').hidden=snapshot?.status!=='interrupted';
    $('#brief-continue').textContent=pending?'Retry saved decision':snapshot?.retryOwnerMessage?'Retry message':'Continue reply';
  }
  function back() {
    if(returning)return; returning=true;
    if (history.state?.ownerSession) history.back();
    else { history.replaceState(null,'','/'); showQueue(); }
  }
  function showQueue() {
    stream?.close(); key=undefined;
    if (!pane.childElementCount) return;
    pane.inert=true; queue.hidden=false; queue.getBoundingClientRect(); queue.inert=false; document.body.classList.remove('brief-active');
    clearTimeout(closing);
    closing=setTimeout(()=>{if(!key)pane.hidden=true;},matchMedia('(prefers-reduced-motion: reduce)').matches?0:230);
    const target=opener?.isConnected?opener:document.querySelector('#waiting button[data-key]') ?? document.getElementById('waiting-heading');
    target?.focus({preventScroll:true});
    window.dispatchEvent(new Event('focus'));
  }
  const listItem=/^( *)([-*+]|\d+[.)])\s+(.*)$/;
  const tableDivider=/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  function paragraphs(text) {
    const lines=text.replace(/\r\n/g,'\n').split('\n'),blocks=[];
    for(let i=0;i<lines.length;){
      if(!lines[i].trim()){i++;continue;}
      const start=i,line=lines[i++];
      if(/^ {0,3}```/.test(line)){
        while(i<lines.length && !/^ {0,3}```\s*$/.test(lines[i]))i++;
        if(i<lines.length)i++;
      }else if(listItem.test(line)){
        while(i<lines.length){
          if(listItem.test(lines[i]) || /^\s+\S/.test(lines[i])){i++;continue;}
          if(!lines[i].trim() && (listItem.test(lines[i+1]||'') || /^\s+\S/.test(lines[i+1]||''))){i++;continue;}
          break;
        }
      }else if(line.includes('|') && tableDivider.test(lines[i]||'')){
        i++;while(i<lines.length && lines[i].includes('|'))i++;
      }else if(!/^#{1,6}\s/.test(line)){
        while(i<lines.length && lines[i].trim() && !/^(?:#{1,6}\s| {0,3}```)/.test(lines[i]) && !listItem.test(lines[i]) && !(lines[i].includes('|') && tableDivider.test(lines[i+1]||'')))i++;
      }
      blocks.push(lines.slice(start,i).join('\n'));
    }
    return blocks;
  }
  function readingLines(raw,structured){
    if(!structured)return paragraphs(raw);
    let brief;
    try{brief=JSON.parse(raw);}catch{return [];}
    if(!brief || typeof brief.outcome!=='string')return [];
    const lines=['Outcome: '+brief.outcome];
    for(const q of brief.questions||[]){
      lines.push('Question: '+q.text);
      for(const [field,label] of [['recommendation','Recommendation'],['reason','Reason'],['answer','Answer'],['proposedAnswer','Proposed answer']])if(q[field])lines.push(q.text+' — '+label+': '+q[field]);
    }
    for(const [key,label] of [['criteria','Acceptance criterion'],['decisions','Decision'],['outOfScope','Not in this issue'],['risks','Risk']]){
      for(const item of brief[key]||[]){const text=typeof item==='string'?item:item.text;if(text)lines.push(label+': '+text);if(item.evidence)lines.push(text+' — Evidence: '+item.evidence);}
    }
    return lines;
  }
  const diagramTheme=matchMedia('(prefers-color-scheme: dark)');
  function sendDiagram(frame) {
    const theme=diagramTheme.matches?'dark':'light';
    if(!frame.dataset.ready || frame.dataset.theme===theme || !frame.getBoundingClientRect().width)return;
    frame.dataset.theme=theme;
    const source=frame.dataset.source;
    const style=getComputedStyle(document.documentElement);
    const color=name=>style.getPropertyValue('--'+name).trim();
    frame.contentWindow.postMessage({type:'diagram-source',source,theme,colors:{surface:color('surface'),ink:color('ink'),line:color('line'),action:color('action'),background:color('bg')},fontFamily:style.fontFamily,fontSize:parseFloat(style.fontSize)},'*');
  }
  function drawVisibleDiagrams(){
    for(const frame of pane.querySelectorAll('iframe.diagram'))sendDiagram(frame);
  }
  const diagramLayout=new ResizeObserver(drawVisibleDiagrams);
  diagramTheme.addEventListener('change',drawVisibleDiagrams);
  window.addEventListener('message',event=>{
    if(event.origin!=='null')return;
    const frame=Array.from(pane.querySelectorAll('iframe.diagram')).find(child=>child.contentWindow===event.source);
    if(!frame)return;
    const message=event.data;
    if(message?.type==='diagram-ready'){frame.dataset.ready='true';sendDiagram(frame);}
    if(message?.type==='diagram-size' && Number.isFinite(message.height) && message.height>0){
      frame.style.height=Math.ceil(message.height)+'px';
      if(Number.isFinite(message.width) && message.width>0)frame.style.width=Math.ceil(message.width)+'px';
      frame.hidden=false;frame.style.opacity='';
      const figure=frame.closest('figure');
      figure.querySelector('.diagram-error').textContent='';
      const open=figure.querySelector('.diagram-open');
      if(open){open.hidden=false;if(open.dataset.restoreFocus){delete open.dataset.restoreFocus;open.focus({preventScroll:true});}}
    }
    if(message?.type==='diagram-error'){
      frame.hidden=true;
      const figure=frame.closest('figure'),open=figure.querySelector('.diagram-open');if(open)open.hidden=true;
      figure.querySelector('.diagram-error').textContent=typeof message.message==='string'?message.message:'Unable to draw this diagram.';
      figure.querySelector('details').open=true;
    }
  });
  function expandDiagram(source,opener) {
    const dialog=el('dialog',''), bar=el('div',''), viewport=el('div',''), figure=diagram(source,false);
    dialog.className='diagram-viewer';dialog.setAttribute('aria-label','Expanded diagram');bar.className='diagram-toolbar';viewport.className='diagram-canvas';
    const smaller=el('button','−'),larger=el('button','+'),level=el('output','100%'),close=el('button','Close');
    smaller.setAttribute('aria-label','Zoom out');larger.setAttribute('aria-label','Zoom in');
    let scale=1;
    function zoom(delta){
      scale=Math.max(.25,Math.min(4,scale+delta));figure.querySelector('.diagram-scroll').style.zoom=String(scale);
      level.textContent=Math.round(scale*100)+'%';smaller.disabled=scale<=.25;larger.disabled=scale>=4;
    }
    smaller.onclick=()=>zoom(-.25);larger.onclick=()=>zoom(.25);close.onclick=()=>dialog.close();
    let drag;
    viewport.onpointerdown=e=>{if(e.button!==0 || e.target.closest('details'))return;drag=[e.clientX,e.clientY,viewport.scrollLeft,viewport.scrollTop];viewport.setPointerCapture(e.pointerId);};
    viewport.onpointermove=e=>{if(drag){viewport.scrollLeft=drag[2]+drag[0]-e.clientX;viewport.scrollTop=drag[3]+drag[1]-e.clientY;}};
    viewport.onlostpointercapture=()=>{drag=undefined;};
    bar.append(smaller,level,larger,close);viewport.append(figure);dialog.append(bar,viewport);pane.append(dialog);
    let currentSource=source;
    let triggers=Array.from($('#brief-document').querySelectorAll('.diagram-open'));
    dialog.refreshDiagram=()=>{
      const next=Array.from($('#brief-document').querySelectorAll('.diagram-open'));
      const exact=next.find(button=>button.previousElementSibling.dataset.source===currentSource);
      const trigger=exact || (triggers.length===next.length && next[triggers.indexOf(opener)]);
      if(!trigger){dialog.close();return;}
      opener=trigger;triggers=next;
      const updated=trigger.previousElementSibling.dataset.source;
      if(currentSource===updated)return;
      currentSource=updated;
      const frame=figure.querySelector('iframe');
      frame.dataset.source=updated;delete frame.dataset.theme;frame.hidden=false;
      figure.querySelector('code').textContent=updated;sendDiagram(frame);
    };
    function restoreFocus(){
      if(!opener.isConnected){$('#brief-back').focus();return;}
      if(opener.hidden){opener.dataset.restoreFocus='true';opener.closest('figure').querySelector('summary').focus();return;}
      opener.focus({preventScroll:true});
    }
    dialog.oncancel=event=>{event.preventDefault();dialog.close();restoreFocus();};
    dialog.onclose=()=>{
      const active=document.activeElement;
      const needsFocus=active===document.body || dialog.contains(active);
      dialog.remove();
      if(needsFocus)restoreFocus();
    };
    dialog.showModal();close.focus();
  }
  function diagram(source,inline=true) {
    const figure=el('figure',''), frame=el('iframe',''), details=el('details',''), pre=el('pre','');
    frame.className='diagram';frame.title='Mermaid diagram';frame.style.opacity='0';
    frame.setAttribute('sandbox','allow-scripts');frame.src='/diagram.html';frame.dataset.source=source;frame.tabIndex=-1;
    pre.append(el('code',source));details.append(el('summary','Diagram source'),pre);
    const error=el('p','');error.className='diagram-error';error.setAttribute('role','status');
    const scroll=el('div',''),stage=el('div','');scroll.className='diagram-scroll';stage.className='diagram-stage';stage.append(frame);
    if(inline){
      const open=el('button','');open.className='diagram-open';open.setAttribute('aria-label','Expand diagram');open.title='Expand diagram';open.hidden=true;
      open.onclick=()=>expandDiagram(source,open);stage.append(open);
    }
    scroll.append(stage);figure.append(scroll,error,details);
    return figure;
  }
  function inlineText(node,text){
    const tokens=/`([^`\n]+)`|\*\*(.+?)\*\*|\*([^*\n]+)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let end=0;
    for(const match of String(text).matchAll(tokens)){
      node.append(text.slice(end,match.index));
      if(match[1])node.append(el('code',match[1]));
      else if(match[2] || match[3]){
        const emphasis=el(match[2]?'strong':'em','');inlineText(emphasis,match[2] || match[3]);node.append(emphasis);
      }else{
        const link=el('a',match[4]);link.href=match[5];link.target='_blank';link.rel='noopener noreferrer';node.append(link);
      }
      end=match.index+match[0].length;
    }
    node.append(text.slice(end));
  }
  function renderBlock(block){
    const lines=block.split('\n'),heading=/^(#{1,6})\s+(.+)/.exec(lines[0]);
    if(/^ {0,3}```/.test(lines[0])){
      const content=lines.slice(1,/^ {0,3}```\s*$/.test(lines.at(-1))?-1:undefined).join('\n');
      if(/^ {0,3}```mermaid\s*$/i.test(lines[0]))return diagram(content);
      const pre=el('pre','');pre.append(el('code',content));return pre;
    }
    if(listItem.test(lines[0])){
      const root=document.createDocumentFragment(),stack=[];
      for(const line of lines){
        const item=listItem.exec(line);
        if(!item){if(line.trim() && stack.length){stack.at(-1).item.append(' ');inlineText(stack.at(-1).item,line.trim());}continue;}
        const indent=item[1].length,tag=/^\d/.test(item[2])?'ol':'ul';
        while(stack.length && stack.at(-1).indent>indent)stack.pop();
        if(stack.at(-1)?.indent===indent && stack.at(-1).list.localName!==tag)stack.pop();
        if(!stack.length || stack.at(-1).indent<indent){
          const list=el(tag,'');if(tag==='ol' && parseInt(item[2],10)!==1)list.start=parseInt(item[2],10);
          (stack.at(-1)?.item || root).append(list);stack.push({indent,list});
        }
        const level=stack.at(-1);level.item=el('li','');inlineText(level.item,item[3]);level.list.append(level.item);
      }
      return root;
    }
    if(lines[0].includes('|') && tableDivider.test(lines[1]||'')){
      const scroll=el('div','');scroll.className='chat-table';
      const table=el('table',''),header=table.createTHead().insertRow(),body=table.createTBody();
      const cells=line=>line.trim().replace(/^\||\|$/g,'').split('|').map(cell=>cell.trim());
      for(const value of cells(lines[0])){const th=el('th','');th.scope='col';inlineText(th,value);header.append(th);}
      for(const line of lines.slice(2)){const row=body.insertRow();for(const value of cells(line))inlineText(row.insertCell(),value);}
      scroll.append(table);return scroll;
    }
    const node=el(heading?'h'+Math.min(6,heading[1].length+1):'p','');inlineText(node,heading?heading[2]:block);return node;
  }
  function markedBlock(block,add){
    const mark=el(add?'ins':'del','');mark.className='brief-changed';mark.setAttribute('aria-label',add?'Added':'Removed');
    mark.append(renderBlock(block));return mark;
  }
  function renderDocument(text,previous,article=$('#brief-document')){
    const before=new Set(paragraphs(previous ?? text));
    article.replaceChildren(...paragraphs(text).map(block=>before.has(block)?renderBlock(block):markedBlock(block,true)));
  }
  function renderComparison(changes,view=$('#brief-comparison')){
    view.replaceChildren(...changes.flatMap(change=>paragraphs(change.text || '').map(block=>markedBlock(block,change.add))));
  }
  function fileControl(file,caption) {
    const detail=el('details',''), address=api()+'/diff?path='+encodeURIComponent(file.path);
    const summary=el('summary',caption);
    if(file.added>0)summary.append(' ',delta('added',file.added));
    if(file.removed>0)summary.append(' ',delta('removed',file.removed));
    detail.append(summary); let loading=false,loaded=false;
    async function load(){
      if(loading || loaded || !detail.open)return;
      loading=true;
      const content=el('div','Reading the checked diff…');detail.append(content);
      try {
        const response=await fetch(address);
        if(!response.ok)throw Error((await response.text()) || 'Could not read this diff.');
        const text=await response.text(), pre=el('pre','');
        let oldLine,newLine;
        for(const line of text.trimEnd().split('\n')){
          const hunk=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
          if(hunk){oldLine=Number(hunk[1]);newLine=Number(hunk[2]);const heading=el('span',line+'\n');heading.className='diff-hunk';pre.append(heading);continue;}
          if(oldLine===undefined && /^(diff --git |index |--- |\+\+\+ )/.test(line))continue;
          if(oldLine===undefined || ![' ','+','-'].includes(line[0])){pre.append(el('span',line+'\n'));continue;}
          const row=el('span','');row.className='diff-line';
          if(line[0]==='+')row.classList.add('diff-add');
          if(line[0]==='-')row.classList.add('diff-remove');
          const old=line[0]==='+'?'':String(oldLine++),next=line[0]==='-'?'':String(newLine++);
          row.dataset.old=old;row.dataset.new=next;
          row.append(el('small',old),el('small',next),el('code',line));pre.append(row);
        }
        content.replaceChildren(pre);loaded=true;
      }catch(error){
        content.replaceChildren(el('p',error.message));
        const retry=el('button','Retry diff');retry.onclick=()=>{content.remove();void load();};content.append(retry);
      }finally{loading=false;}
    }
    detail.ontoggle=load;return detail;
  }
  function delta(kind,count){const node=el('span',(kind==='added'?'+':'−')+count);node.className=kind;return node;}
  function outcomeFacts(facts,fields,criteria,files){
    fields.append(window.ownerFacts(facts));
    const diff=facts.diff;
    const entries=facts.criteria?.entries||[];
    if(entries.length)criteria.append(el('h2','Criteria'));
    if(facts.independentReview?.length){
      const history=el('details','');
      history.append(el('summary','Independent review'));
      for(const group of facts.independentReview){
        history.append(el('h3',group.source));
        const list=el('ul','');
        for(const finding of group.findings)list.append(el('li',finding));
        history.append(list);
      }
      fields.append(history);
    }
    const rank={open:0,unknown:1,met:2};
    for(const entry of [...entries].sort((a,b)=>rank[a.status]-rank[b.status])){
      const detail=el('details',''),summary=el('summary','');
      summary.append(el('span',{met:'✓ Met',open:'○ Open',unknown:'? Unknown'}[entry.status]),' ');inlineText(summary,entry.label||entry.id);detail.append(summary);
      const evidence=entry.evidence?.length?entry.evidence:['No evidence was recorded for this criterion.'];
      for(const text of evidence){const line=el('p','');inlineText(line,text);detail.append(line);}
      criteria.append(detail);
    }
    if(!diff?.entries?.length)return;
    files.append(el('h2','Changed files'));
    const folders=new Map();
    for(const file of diff.entries){
      const slash=file.path.lastIndexOf('/'),folder=slash<0?'Repository root':file.path.slice(0,slash);
      if(!folders.has(folder))folders.set(folder,[]);folders.get(folder).push(file);
    }
    for(const [folder,group] of folders){
      files.append(el('h3',folder));
      for(const file of group)files.append(fileControl(file,(file.previousPath?file.previousPath+' → ':'')+file.path.slice(file.path.lastIndexOf('/')+1)));
    }
  }
  function proposedChange(plan,i){
    const item=plan.proposals[i],choice=plan.choices[i+1],edited=choice?.decision==='edit';
    const target=(plan.labels?.[i] || item.id || '').split(/ [—·] /);
    const id=target.shift(),before=plan.before?.[i];
    const kind=edited && item.kind==='drop'?'revise':item.kind;
    const title=edited?choice.title:item.title || before?.title || target.join(': ');
    const brief=edited?choice.brief:item.brief;
    const verb=kind==='new'?'New issue':(kind==='revise'?'Revise ':'Drop ')+id;
    return {kind,id,title,brief,before,heading:verb+(title?': '+title:'')};
  }
  function planSummary(plan){
    let accepted=0,rejected=0;
    const counts={new:0,revise:0,drop:0};
    plan.proposals.forEach((_,i)=>{
      const choice=plan.choices[i+1];if(!choice)return;
      if(choice.decision==='reject')rejected++;
      else{accepted++;counts[proposedChange(plan,i).kind]++;}
    });
    const undecided=plan.proposals.length-accepted-rejected;
    if(!accepted && !rejected && undecided)return undecided+' undecided.'+(plan.destination?' Agreed changes apply to '+plan.destination+'.':'');
    const choices=[accepted+' accepted',rejected+' rejected',...(undecided?[undecided+' undecided']:[])].join(', ')+'.';
    const writes=[];
    for(const [kind,verb] of [['new','creates'],['revise','rewords'],['drop','drops']]){
      if(counts[kind])writes.push(verb+' '+counts[kind]+(writes.length?'':counts[kind]===1?' issue':' issues'));
    }
    const last=writes.pop();
    const destination=plan.destination;
    return choices+' '+(last?'Agreeing '+(writes.length?writes.join(', ')+' and ':'')+last+(destination?' in '+destination:'')+'.':'Agreeing leaves '+(destination || 'the project plan')+' unchanged.');
  }
  function planView(data) {
    const host=$('#plan-proposals'), plan=data.plan, revision=data.artifact.revision;
    host.hidden=!plan;
    if(!plan)return;
    const signature=JSON.stringify([revision,plan]);
    if(host.dataset.signature===signature)return;
    host.dataset.signature=signature;
    const active=document.activeElement;
    const focusedRow=active?.closest('.plan-proposal')?.dataset.index, focusedAction=active?.dataset.action;
    host.replaceChildren(el('h2','Proposed changes'),el('p',planSummary(plan)));
    if(plan.error){const error=el('p',plan.error);error.setAttribute('role','alert');host.append(error);}
    if(!plan.proposals.length)host.append(el('p','There are no changes to the plan.'));
    const next=Object.keys(plan.choices).length ? plan.proposals.findIndex((_,i)=>!plan.choices[i+1]) : -1;
    plan.proposals.forEach((item,i)=>{
      const index=i+1, choice=plan.choices[index], row=el('fieldset','');
      row.className='plan-proposal';row.dataset.index=index;
      const {kind,title,brief,id,before,heading}=proposedChange(plan,i);
      const headingId='proposal-heading-'+index;
      const header=el('h3',heading);header.id=headingId;row.setAttribute('aria-labelledby',headingId);
      row.dataset.decision=choice?.decision || 'undecided';
      row.append(header);
      if(!choice){
        if(i===next){row.classList.add('next-question');const label=el('small','Next');label.id='plan-next-proposal';row.setAttribute('aria-describedby',label.id);row.append(label);}
        else row.append(el('small','Undecided'));
      }
      if(kind==='revise'){
        const comparison=el('div','');comparison.className='plan-comparison';
        if(before)comparison.append(el('del','Before: '+before.title+'\n'+before.brief));
        else comparison.append(el('small','Current wording was not recorded.'));
        const proposed=el('ins','Proposed: '+title+'\n');proposed.append(el('span',brief));comparison.append(proposed);row.append(comparison);
      }else if(brief)row.append(el('p',brief));
      if(choice?.decision==='reject')row.append(el('p',id?id+' stays as written.':'No issue will be created.'));
      const original=plan.original?.[i] || item;
      if(choice?.decision==='edit' || original.title!==item.title || original.brief!==item.brief){
        const detail=el('details','');detail.append(el('summary','Original proposal'));
        detail.append(el('p',original.kind==='drop'?'Drop '+id:original.title),el('p',original.brief || original.reason));
        row.append(detail);
      }
      for(const [label,text] of [['Reason',item.reason],['Evidence',item.evidence]]){
        const line=el('p','');line.append(el('strong',label+' '),el('span',text));row.append(line);
      }
      const actions=el('div',''),editor=el('form','');actions.className='proposal-actions';editor.hidden=true;
      for(const [decision,label] of [['agree','Accept'],['edit','Edit'],['reject','Reject']]){
        const chosen=choice?.decision===decision;
        const button=el('button',chosen?{agree:'✓ Accepted',edit:'✓ Edited and accepted',reject:'× Rejected'}[decision]:label);
        button.type='button';button.dataset.action=decision;button.setAttribute('aria-label',label);
        button.setAttribute('aria-pressed',String(choice?.decision===decision));
        button.onclick=()=>{
          if(decision!=='edit'){void post('proposal',{revision,index,choice:{decision}});return;}
          editor.hidden=false;editor.querySelector('input').focus();
        };
        actions.append(button);
      }
      const name=el('input',''),description=el('textarea','');
      name.value=title || '';description.value=brief || '';name.required=true;description.required=true;
      for(const [caption,input] of [['Title',name],['Brief',description]]){
        const label=el('label',caption);label.append(input);editor.append(label);
      }
      const saveEdit=el('button','Save edit'),cancel=el('button','Cancel');cancel.type='button';
      cancel.onclick=()=>{editor.hidden=true;name.value=title || '';description.value=brief || '';actions.children[1].focus();};
      editor.append(saveEdit,cancel);
      editor.onsubmit=event=>{event.preventDefault();if(name.value.trim() && description.value.trim())void post('proposal',{revision,index,choice:{decision:'edit',title:name.value,brief:description.value}});};
      row.append(actions,editor);host.append(row);
    });
    if(focusedRow)host.querySelector('[data-index="'+focusedRow+'"] [data-action="'+(focusedAction || 'edit')+'"]')?.focus({preventScroll:true});
  }
  function outcomeView(data) {
    const outcome=data.kind==='outcome';
    $('#outcome-send-back').hidden=!outcome;
    $('#brief-agree').textContent=outcome?'Approve':'Agree and continue';
    $('.brief-kind').textContent=outcome?'Outcome review':'Brief';
    $('#brief-tab-paper').textContent=outcome?'Outcome':'Brief';
    $('#brief-paper').setAttribute('aria-label',outcome?'Outcome review':'Draft brief');
    $('#outcome-description').hidden=!outcome;
    const isPlan=data.kind==='plan';
    $('#brief-stop').hidden=isPlan;
    if(isPlan){$('.brief-kind').textContent='Plan review';$('#brief-tab-paper').textContent='Plan';$('#brief-paper').setAttribute('aria-label','Project plan');}
    planView(data);
    if(!outcome)return;
    if($('#outcome-facts').previousElementSibling!==$('#brief-comparison')){
      $('#brief-comparison').after($('#outcome-facts'),$('#brief-questions-section'));
      $('#brief-questions-section').open=data.questions.length<=3;
    }
    $('#brief-questions-section summary').textContent='Open questions ('+data.questions.filter(q=>!q.settled).length+')';
    const facts=data.facts ?? {};
    $('#outcome-description').textContent=facts.pr?'Pull request description':'Draft pull request description';
    const updated=JSON.stringify(facts);
    if(updated!==factsHash){
      factsHash=updated;const fields=$('#outcome-facts'),files=$('#outcome-files');
      const criteria=$('#outcome-criteria');fields.replaceChildren();files.replaceChildren();criteria.replaceChildren();
      outcomeFacts(facts,fields,criteria,files);
    }
  }
  async function showReference(ref){
    const dialog=$('#brief-reference'), passage=dialog.querySelector('pre');
    dialog.querySelector('h2').textContent=ref.title;passage.textContent='Loading…';
    dialog.dataset.reference=ref.id;dialog.showModal();
    try{
      const params=new URLSearchParams({id:ref.id}), response=await fetch(api()+'/reference?'+params);
      if(!response.ok)throw Error('This passage is unavailable.');
      const text=await response.text();
      if(dialog.dataset.reference===ref.id)passage.textContent=text;
    }catch(error){if(dialog.dataset.reference===ref.id)passage.textContent=error.message;}
  }
  function passageButton(ref,index){
    const link=el('button','['+(index+1)+']');link.type='button';link.className='brief-source';
    link.title=ref.title;link.setAttribute('aria-label',ref.title);link.onclick=()=>showReference(ref);return link;
  }
  // Older saved replies used line coordinates and narrated JSON edits. Keep the saved transcript intact.
  function ownerReply(message,references){
    if(message.role!=='assistant')return message;
    const cite=(first,last)=>{
      const end=last || first;
      const ref=references.find(item=>item.id==='L'+first+'-'+end || (!last && item.id==='L'+first));
      return ref?'[record:'+ref.id+']':'';
    };
    const text=message.text.split(/\n\s*\n/).flatMap(paragraph=>{
      if(/^I(?:'|’)ve started the discussion on (?:\*\*)?q\d+:/i.test(paragraph))return [];
      if(/^\*\*Change made:\*\*.*(?:proposedAnswer|owner-brief\.json)/is.test(paragraph)){
        return [/question is still open/i.test(paragraph) ? "I've put the suggestion in the brief. The question is still open." : "I've put the suggestion in the brief."];
      }
      return [paragraph.replace(/\(L(\d+)(?:[–—-]L?(\d+))?\)|(?<!\[record:)\bL(\d+)[–—-]L?(\d+)\b/g,
        (_,start,end,rangeStart,rangeEnd)=>cite(start||rangeStart,end||rangeEnd))
        .replace(/\*\*Source\s*(\[record:[^\]]+\])?:\*\*/g,(_,ref)=>ref?'Source '+ref+':':'Source:')
        .replace(/\[record:([^\]]+)\]/g,(raw,id)=>references.some(ref=>ref.id===id)?raw:'')];
    }).join('\n\n');
    return {...message,text};
  }
  function nextQuestion(data){
    if(data.questions.some(q=>!q.settled && q.id===data.topic) || !data.questions.some(q=>q.settled))return;
    return data.questions.find(q=>!q.settled);
  }
  function structuredBrief(data){
    const brief=data.brief,outline=$('#brief-outline'),topic=$('#brief-topic'),rail=$('#brief-contents');
    outline.hidden=!brief || compared;topic.hidden=!brief;rail.hidden=!brief || compared;
    if(!brief)return;
    $('#brief-document').hidden=true;
    const signature=JSON.stringify([brief,data.questions,data.topic,data.suggestedTopic,data.artifact.revision]);
    if(outline.dataset.signature===signature)return;
    const focused=document.activeElement?.dataset.briefFocus;
    const expanded=new Set([...outline.querySelectorAll('details[open]')].map(node=>node.dataset.id));
    outline.dataset.signature=signature;outline.replaceChildren();topic.replaceChildren();rail.replaceChildren();
    function button(text,handler,key,action=true){
      const control=el('button',text);control.type='button';control.onclick=handler;
      if(key)control.dataset.briefFocus=key;if(action)control.dataset.briefAction='';return control;
    }
    function prose(node,text){
      for(const [index,part] of String(text).split(/`([^`\n]+)`/g).entries())
        node.append(index%2?el('code',part):document.createTextNode(part));
    }
    const refs=new Map(brief.references.map(ref=>[ref.id,ref]));
    function references(node,ids=[]){for(const id of ids){
      const ref=refs.get(id);if(ref)node.append(' ',passageButton(ref,brief.references.indexOf(ref)));
    }}
    function section(id,title){
      const block=el('section','');block.id='brief-section-'+id;block.append(el('h2',title));outline.append(block);
      const link=el('a',title);link.href='#'+block.id;link.onclick=e=>{e.preventDefault();block.scrollIntoView({block:'start'});};rail.append(link);return block;
    }
    function discuss(q){tab('chat');void post('topic',{id:q.id,revision:data.artifact.revision,requestId:crypto.randomUUID()});}
    const active=data.questions.find(q=>q.id===data.topic && !q.settled),suggested=data.questions.find(q=>q.id===data.suggestedTopic);
    if(active){topic.append(el('strong','Topic: '+active.text),button('Clear topic',()=>post('topic',{id:null,revision:data.artifact.revision,requestId:crypto.randomUUID()}),'clear-topic'));}
    else if(suggested && data.messages.length){topic.append(el('span','Suggested topic'),button(suggested.text,()=>discuss(suggested),'suggest-topic'));}
    else topic.hidden=true;
    const outcome=el('p','');prose(outcome,brief.outcome);references(outcome,brief.outcomeReferences);section('outcome','Outcome').append(outcome);
    if(data.questions.length){
      const group=section('questions','Questions to settle');
      const next=nextQuestion(data);
      for(const q of [...data.questions].sort((a,b)=>Number(a.settled)-Number(b.settled))){
        const row=el(q.settled?'details':'div','');row.className='brief-question';row.dataset.id=q.id;group.append(row);
        const change=(action,answer)=>post('question',{id:q.id,action,revision:data.artifact.revision,...(answer&&{answer})});
        if(q.settled){row.open=expanded.has(q.id);const answer=el('p','');prose(answer,q.answer||'');row.append(el('summary','Settled · '+q.text),answer,button('Reopen',()=>change('reopen'),q.id+'-reopen'));continue;}
        if(q.id===data.topic){row.classList.add('in-discussion');row.append(el('small','In discussion'));}
        const title=button(q.text,()=>discuss(q),q.id+'-topic');title.className='question-topic';
        if(q===next){
          const label=el('small','Next');label.id='brief-next-question';row.classList.add('next-question');
          title.setAttribute('aria-describedby',label.id);row.append(label);
        }
        row.append(title);
        if(q.recommendation){const answer=el('p','');answer.append(el('strong','Recommendation '));prose(answer,q.recommendation);row.append(answer);}
        if(q.reason){const reason=el('p','');prose(reason,q.reason);references(reason,q.references);row.append(reason);}
        else references(row,q.references);
        if(q.forWhom)row.append(el('small',q.forWhom.toLowerCase()==='owner'?'For you':'For '+q.forWhom));
        if(q.proposedAnswer){const suggested=el('div','');suggested.className='settlement';const wording=el('p','');prose(wording,q.proposedAnswer);suggested.append(el('strong','Settled?'),wording,button('Yes, settled',()=>change('accept'),q.id+'-yes'),button('Not yet',()=>change('dismiss'),q.id+'-dismiss'));row.append(suggested);}
        const editor=el('form','');editor.hidden=true;const input=el('input','');input.required=true;input.setAttribute('aria-label','Settled answer');input.placeholder='Enter the agreed answer';
        const submit=el('button','Save answer');submit.type='submit';submit.dataset.briefAction='';
        editor.onsubmit=e=>{e.preventDefault();if(input.value.trim())void change('answer',input.value.trim());};
        editor.append(input,submit);if(q.recommendation)editor.append(button('Use the recommendation',()=>change('recommendation'),q.id+'-recommend'));
        editor.append(button('Cancel',()=>{editor.hidden=true;mark.focus();},undefined,false));
        const mark=button('Mark as answered',()=>{if(q.proposedAnswer)return change('accept');if(q.answer)return change('answer',q.answer);editor.hidden=false;input.focus();},q.id+'-answer');
        mark.setAttribute('aria-keyshortcuts','A');mark.title='Mark as answered (A while focused on this question)';row.append(mark,editor);row.onkeydown=e=>{if(e.key.toLowerCase()==='a' && !e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.target.matches('input,textarea') && !mark.disabled){e.preventDefault();mark.click();}};
      }
    }
    for(const [id,title,items] of [['criteria','Acceptance criteria',brief.criteria],['decisions','Decisions already taken',brief.decisions],['scope','Not in this issue',brief.outOfScope],['risks','Risks or unknowns',brief.risks]]){
      if(!items.length)continue;const list=el(id==='criteria'?'ol':'ul','');
      for(const item of items){const li=el('li','');prose(li,typeof item==='string'?item:item.text);
        if(item.evidence){const evidence=el('small','');prose(evidence,'Evidence: '+item.evidence);li.append(evidence);}references(li,item.references);list.append(li);}
      section(id,title).append(list);
    }
    if(brief.background){const link=button('Background the builder gets',()=>showReference(brief.background),undefined,false);link.className='brief-background';outline.append(link);}
    const pages=$('.brief-pages');
    function updateRail(){
      if(!rail.isConnected)return;
      rail.hidden=compared || pages.scrollHeight<=pages.clientHeight+2;
      const top=pages.getBoundingClientRect().top+65;
      const blocks=[...outline.querySelectorAll('section')],current=blocks.filter(b=>b.getBoundingClientRect().top<=top).at(-1)||blocks[0];
      for(const a of rail.children){if(a.hash==='#'+current?.id)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current');}
    }
    const qlink=rail.querySelector('a[href="#brief-section-questions"]');
    if(qlink && data.questions.some(q=>!q.settled))qlink.append(el('span',' · Open'));
    pages.onscroll=updateRail;requestAnimationFrame(updateRail);
    if(focused)[...pane.querySelectorAll('[data-brief-focus]')].find(b=>b.dataset.briefFocus===focused)?.focus({preventScroll:true});
  }
  function replaceText(node,value) { if(node.textContent!==value)node.textContent=value; }
  function draw(data) {
    if (!data?.artifact || typeof data.artifact.text!=='string') throw Error('The factory returned an unreadable brief.');
    const was=snapshot;
    snapshot=data;connected=true;document.title=data.title+' · Factory';
    const {artifact,questions,messages}=data;outcomeView(data);
    const panel=$('#brief-decisions'),decisions=data.facts?.decisions,signature=JSON.stringify([key,decisions]);
    if(panel.dataset.signature!==signature){
      panel.dataset.signature=signature;panel.replaceChildren();
      if(decisions){
        if(data.kind==='outcome'&&decisions.pendingOverrides?.length)panel.append(el('p','Send this outcome back so the builder can apply your replacement.'));
        else if(data.kind==='outcome'&&!questions.some(q=>!q.settled))panel.append(el('p','No major decisions are open. Approve this outcome or send it back.'));
        const more=el('details','');more.append(el('summary','Decided for you'),window.ownerDecisions(decisions,key,async()=>{const response=await fetch(api());if(response.ok)draw(await response.json());}));
        panel.append(more);
      }
    }
    const input=$('#brief-message');
    if(actionId && messages.some(message=>message.id===actionId && message.role==='owner')){
      if(input.value===saved('submittedText')){input.value='';save('draft','');}
      actionId=undefined;save('requestId','');save('submittedText','');
    }
    replaceText($('#brief-title'),data.title);$('#brief-title').title=data.title;
    $('#brief-id').hidden=!data.issueId;replaceText($('#brief-id'),data.issueId||'');
    const progress=questions.filter(q=>q.settled).length+' of '+questions.length+' settled';
    $('#brief-progress').hidden=!questions.length && !data.plan;
    $('#brief-progress').textContent=data.plan?data.plan.proposals.filter((_,i)=>data.plan.choices[i+1]).length+' of '+data.plan.proposals.length+' decided':questions.length?progress:'';
    if (lastText!==artifact.text || firstRevision===undefined) {
      if(firstRevision===undefined){
        firstRevision=artifact.revision;
        reading=saved('lastReadText') ?? artifact.previousText ?? artifact.text;
        save('lastReadText',reading);
      }
      const current=readingLines(artifact.text,data.brief);
      let old=readingLines(reading,data.brief);
      if(data.brief && !old.length){old=current;reading=artifact.text;save('lastReadText',reading);}
      changes=[...old.filter(x=>!current.includes(x)).map(text=>({text,add:false})),...current.filter(x=>!old.includes(x)).map(text=>({text,add:true}))];
      if(lastText!==undefined || artifact.previousText){
        const recent=readingLines(lastText ?? artifact.previousText,data.brief);
        receiptCount=data.brief && !recent.length?0:current.filter(x=>!recent.includes(x)).length+recent.filter(x=>!current.includes(x)).length;
        receiptId=messages.filter(msg=>msg.role==='assistant').at(-1)?.id;
        tabUpdate('paper');
      }
      if(!data.brief)renderDocument(artifact.text,lastText ?? reading);lastText=artifact.text;
      pane.querySelector('.diagram-viewer[open]')?.refreshDiagram();
      const toggle=$('#brief-changes');toggle.parentNode.hidden=!changes.length;
      $('#brief-change-count').textContent=changes.length+' change'+(changes.length===1?'':'s')+' since you last looked';
      if(compared)showComparison();
      if(confirmRevision && confirmRevision!==artifact.revision && $('#brief-confirm').open){
        $('#brief-confirm-text').textContent=data.kind==='outcome'?'The description changed. Read the latest version before approving.':'The brief changed. Read the latest version before agreeing.';
        $('#brief-confirm-submit').disabled=true;
      }
    }
    if(data.plan){
      $('#brief-document').hidden=true;$('#brief-comparison').hidden=true;$('#brief-changes').parentNode.hidden=true;
      if(confirming==='agree' && $('#brief-confirm').open && was && (JSON.stringify(was.plan)!==JSON.stringify(data.plan) || confirmRevision!==artifact.revision)){
        $('#brief-confirm-submit').disabled=true;$('#brief-confirm-text').textContent='The plan changed. Review your choices before agreeing.';
      }
    }
    const next=nextQuestion(data);
    $('#brief-questions').replaceChildren(...questions.map(q=>{
      const li=el('li',''),wording=el('span','');inlineText(wording,q.text);
      if(q===next)li.classList.add('next-question');
      li.append(el('span',q.settled?'✓ Settled':q===next?'Next':'○ Open'),wording);
      if(data.kind==='outcome'){
        if(q.recommendation)li.append(el('p','Recommendation: '+q.recommendation));
        if(q.reason)li.append(el('p',q.reason));
      }
      return li;
    }));
    $('#brief-questions-section').hidden=!questions.length || !!data.brief;
    structuredBrief(data);
    const empty=$('#brief-empty');empty.hidden=!!messages.length;
    if(!empty.hidden){
      const questions=data.questions.filter(q=>!q.settled),active=data.kind==='plan'?'plan':data.kind==='outcome'?'outcome':'brief';
      if(empty.dataset.signature!==JSON.stringify([active,questions,data.artifact.revision])){
        empty.dataset.signature=JSON.stringify([active,questions,data.artifact.revision]);
        empty.replaceChildren(el('p','Let’s talk through the '+active+'.'));
        if(data.brief){for(const q of questions.slice(0,3)){const chip=el('button',q.text);chip.type='button';chip.dataset.briefAction='';chip.onclick=()=>post('topic',{id:q.id,revision:data.artifact.revision,requestId:crypto.randomUUID()});empty.append(chip);}}
        else{for(const prompt of active==='outcome'?['Explain the reviewed change','What still needs checking?']:active==='plan'?['Explain the proposed changes']:['What should we settle first?']){const chip=el('button',prompt);chip.type='button';chip.dataset.briefAction='';chip.onclick=()=>post('turn',{text:prompt,requestId:crypto.randomUUID()});empty.append(chip);}}
      }
    }
    if(data.briefError)notice(data.briefError);
    const log=$('#brief-history'), activity=$('#brief-activity'), follow=log.scrollHeight-log.scrollTop-log.clientHeight<80;
    const known=new Map([...log.querySelectorAll('article')].map(n=>[n.dataset.id,n]));
    for(const [id,article] of known)if(!messages.some(msg=>msg.id===id))article.remove();
    let received=false;
    for(const msg of messages){
      let n=known.get(msg.id);
      if(!n){n=window.sessionChat.message(msg,'Agent');log.append(n);}
      n.hidden=!!data.retryOwnerMessage && msg===messages.at(-1) && (!msg.text || msg.text==='Not logged in · Please run /login');
      const body=n.querySelector('.message-body') ?? n.children[1]; body.className='message-body';
      const references=data.brief?.references || [],display=data.brief?ownerReply(msg,references):msg;
      if(body.dataset.text!==display.text){window.sessionChat.write(body,display,id=>{
        const index=references.findIndex(ref=>ref.id===id);
        return index>=0?passageButton(references[index],index):undefined;
      });body.dataset.text=display.text;received=true;}
      window.sessionChat.actions(n,msg,{edit:msg.canEdit,retry:msg.canRetry,
        onEdit:text=>post('edit',{messageId:msg.id,requestId:crypto.randomUUID(),text}),
        onRetry:()=>post('retry',{messageId:msg.id,requestId:crypto.randomUUID()})});
      const edit=msg.edit;
      if(edit || (msg.id===receiptId && receiptCount)){
        const receipt=n.querySelector('.edit-receipt') ?? el('button','');receipt.className='edit-receipt';
        const count=edit?.count ?? receiptCount;receipt.textContent=(data.plan?'Edited the plan · ':data.kind==='outcome'?'Edited the description · ':'Edited the brief · ')+count+' change'+(count===1?'':'s');
        receipt.onclick=()=>{
          tab('paper');
          if(snapshot.brief){if(changes.length){compared=true;showComparison();firstChange();}else $('#brief-outline').scrollIntoView({block:'start'});return;}
          if(snapshot.plan){$('#plan-proposals').scrollIntoView({block:'start'});return;}
          const target=edit?.text?.trim() && [...$('#brief-document').children].find(part=>part.textContent.includes(edit.text.trim()) || edit.text.trim().includes(part.textContent.trim()));
          if(target){target.scrollIntoView({block:'center'});target.classList.add('brief-changed');}
          else if(edit && edit.revision!==snapshot.artifact.revision){
            const view=$('#brief-comparison');compared=true;renderComparison([{text:edit.previousText,add:false},{text:edit.text,add:true}],view);view.hidden=false;$('#brief-document').hidden=true;$('#brief-changes').parentNode.hidden=false;$('#brief-changes').textContent='Back to brief';view.scrollIntoView();
          } else firstChange();
        };n.append(receipt);
      }
    }
    const agent=log.querySelector('article[data-role="assistant"]:last-of-type');
    if(agent)agent.firstElementChild.after(activity);
    if(data.status!=='working')activity.hidden=true;
    else {activity.hidden=false;replaceText(activity,data.activity || data.error || 'Writing a reply…');}
    if(received){if(follow)log.scrollTop=log.scrollHeight;else $('#brief-new').hidden=false;tabUpdate('chat');}
    if(confirming==='approve' && $('#brief-confirm').open && confirmedPr!==data.prConflict?.latestRevision){$('#brief-confirm-text').textContent='The published description changed. Review it before approving.';$('#brief-confirm-submit').disabled=true;}
    if(confirming==='send-back' && $('#brief-confirm').open && confirmedMessage!==messages.findLast(msg=>msg.role==='owner')?.id){
      $('#brief-confirm-text').textContent='Your last message changed. Review the new instruction before sending back.';$('#brief-confirm-submit').disabled=true;
    }
    if(data.error && data.status==='interrupted'){notice(data.retryOwnerMessage?(data.error.includes('EEXIST')?'Your message is saved. Retry it to continue.':'Claude could not sign in. Your message is saved.'):data.error);if(!data.pendingDecision)$('#brief-menu').open=true;}
    if(was?.status==='working' && data.status==='idle' && !pane.querySelector('dialog[open]') && !input.closest('[inert]') && (!matchMedia('(max-width:899px)').matches || pane.dataset.tab==='chat'))input.focus({preventScroll:true});
    controls();
    if(['agreed','stopped','approved','sent-back'].includes(data.status)){
      if(!returning)dispatchEvent(new CustomEvent('brief-session-finished',{detail:{key,issueId:data.issueId,status:data.status}}));
      back();
    }
  }
  function firstChange(){
    const view=$(compared?'#brief-comparison':'#brief-document');
    (view.querySelector('.brief-changed') || view).scrollIntoView({block:'nearest'});
  }
  function showComparison(){
    $('#brief-outline').hidden=compared || !snapshot.brief;$('#brief-document').hidden=compared || !!snapshot.brief;$('#brief-comparison').hidden=!compared;
    $('#brief-changes').textContent=compared?(snapshot.kind==='outcome'?'Back to description':'Back to brief'):'Show changes';
    if(compared)renderComparison(changes);
    else {reading=snapshot.artifact.text;save('lastReadText',reading);changes=[];$('#brief-changes').parentNode.hidden=true;}
  }
  function tab(which){
    pane.dataset.tab=which;
    for(const name of ['paper','chat']){const t=$('#brief-tab-'+name);t.setAttribute('aria-selected',String(name===which));if(name===which)delete t.dataset.new;}
    if(which==='chat')$('#brief-new').hidden=true;
  }
  function tabUpdate(which){if(pane.dataset.tab!==which && snapshot)$('#brief-tab-'+which).dataset.new='true';}
  async function post(name,payload={}) {
    const current=key, address=api(), sentAt=sequence;
    if (busy || !current) return;
    busy=true; controls();
    try {
      const response=await fetch(name==='terminal'?'/open':address+'/'+name,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(name==='terminal'?{key:current}:payload)});
      if (!response.ok) throw Error((await response.text()) || 'The factory could not complete that request.');
      if(key!==current)return;
      notice(name==='terminal'?'Opened in your terminal.':'');
      if(name==='turn'){ if($('#brief-message').value===payload.text){$('#brief-message').value='';save('draft','');}actionId=undefined;save('requestId','');save('submittedText',''); }
      if(['agree','stop','approve','send-back'].includes(name)){if(!returning)dispatchEvent(new CustomEvent('brief-session-finished',{detail:{key,issueId:snapshot?.issueId,status:{agree:'agreed',stop:'stopped',approve:'approved','send-back':'sent-back'}[name]}}));back();return;}
      if(response.headers.get('content-type')?.includes('application/json')) { const received=await response.json(); if(key===current && sentAt===sequence)draw(received); }
    } catch(error){if(key===current)notice(error.message);}
    finally {if(key===current){busy=false;controls();}}
  }
  function confirmAction(name) {
    const dialog=$('#brief-confirm'), revision=snapshot?.artifact.revision, open=snapshot.questions.filter(q=>!q.settled).length;
    $('#brief-confirm-heading').textContent=name==='stop'?'Stop this issue?':'Agree to this brief?';
    confirming=name;
    const outcome=snapshot.kind==='outcome';
    const last=snapshot.messages.findLast(msg=>msg.role==='owner');
    confirmRevision=['agree','approve','send-back'].includes(name)?revision:undefined;
    const replacement=snapshot.facts?.decisions?.pendingOverrides?.[0];
    const instruction=$('#outcome-instruction'), permission=$('#outcome-pr-permission'), checkbox=permission.querySelector('input');
    $('#outcome-instruction-label').hidden=name!=='send-back';instruction.value=name==='send-back'?(last?.text || replacement || ''):'';confirmedMessage=last?.id;confirmedPr=snapshot.prConflict?.latestRevision;
    permission.hidden=name!=='approve' || !snapshot.prEditRequired || !!snapshot.publicationAutomatic;checkbox.checked=false;
    const conflict=$('#outcome-conflict');conflict.hidden=name!=='approve'||!snapshot.prConflict;conflict.replaceChildren();
    if(!conflict.hidden){conflict.append(el('strong','The published description changed.'),el('p','Review the latest published text before replacing it.'),el('pre',snapshot.prConflict.latestText));}
    const remaining=snapshot.questions.filter(q=>!q.settled).map(q=>q.text);
    $('#brief-confirm-text').textContent=name==='stop'?'Work on this issue will stop.':(open ? open+(open===1?' question is still open: ':' questions are still open: ')+remaining.join(' ') : snapshot.questions.length?'All '+snapshot.questions.length+' questions are settled.':'')+' The builder will get the brief exactly as it is shown.';
    const confirm=$('#brief-confirm-submit');
    if(outcome){
      $('#brief-confirm-heading').textContent={stop:'Stop this issue?',approve:'Approve this outcome?','send-back':'Send this work back?'}[name];
      if(name==='approve')$('#brief-confirm-text').textContent=(open?open+' open question'+(open===1?' remains.':'s remain.')+' ':'')+'Approve the description and reviewed changes shown here.';
      if(name==='send-back')$('#brief-confirm-text').textContent=replacement && !last?'Send your saved replacement to the builder.':last?'Edit the instruction below. The builder will receive this exact text.':'Send your instruction in the conversation first.';
    }
    if(snapshot.plan && name==='agree'){
      $('#brief-confirm-heading').textContent='Agree to the plan?';
      const summary=$('#brief-confirm-text');summary.replaceChildren(el('p',planSummary(snapshot.plan)));
      const list=el('ol','');snapshot.plan.proposals.forEach((item,i)=>{
        const choice=snapshot.plan.choices[i+1];
        const change=proposedChange(snapshot.plan,i);
        const effect=choice?.decision==='reject'?(change.id?change.id+' stays as written.':'No issue will be created.'):
          change.kind==='new'?'Create issue: '+change.title:change.kind==='drop'?'Drop '+change.id+': '+(change.title || ''):'Reword '+change.id+': '+change.title;
        const entry=el('li',effect);
        if(choice?.decision==='edit')entry.append(el('br',''),document.createTextNode(choice.brief));
        list.append(entry);
      });summary.append(list);
    }
    confirm.disabled=(name==='approve' && !permission.hidden) || (name==='send-back' && !last && !replacement);
    instruction.readOnly=!!replacement && !last;
    instruction.oninput=()=>{confirm.disabled=!instruction.value.trim() || snapshot.artifact.revision!==revision || confirmedMessage!==snapshot.messages.findLast(msg=>msg.role==='owner')?.id;};
    checkbox.onchange=()=>{confirm.disabled=!checkbox.checked || snapshot.artifact.revision!==revision || confirmedPr!==snapshot.prConflict?.latestRevision;};
    confirm.textContent=name==='stop'?'Stop this issue':name==='approve'?'Approve':name==='send-back'?'Send back':'Agree and continue';
    confirm.onclick=()=>{dialog.close();void post(name,name==='agree'?{revision,allowOpen:open>0}:name==='approve'?{revision,allowOpen:open>0,confirmPrEdit:!permission.hidden && checkbox.checked,...(confirmedPr && {prRevision:confirmedPr})}:name==='send-back'?{revision,messageId:last?.id??'saved-owner-replacement',instruction:instruction.value}:{});};
    dialog.showModal();$('#brief-cancel').focus();
  }
  function mount(id) {
    stream?.close(); clearTimeout(closing);
    key=id;factsHash=undefined;confirming=undefined;compared=false;reading=undefined;confirmRevision=undefined;receiptId=undefined;receiptCount=0;returning=false;connected=false;lastText=undefined;firstRevision=undefined;snapshot=undefined;changes=[];busy=false;actionId=saved('requestId') || undefined;
    pane.setAttribute('role','main');pane.setAttribute('aria-labelledby','brief-title');
    queue.hidden=false;pane.hidden=false; pane.inert=false;queue.inert=true;
    pane.innerHTML = `
      <div class="brief-bar">
        <button id="brief-back" aria-label="Back to queue">← Queue</button>
        <button id="brief-id" title="Copy issue ID" hidden></button><h1 id="brief-title">Brief session</h1>
        <span class="brief-kind">Brief</span><span id="brief-progress"></span><button id="outcome-send-back" hidden>Send back</button><button id="brief-agree">Agree and continue</button>
        <details id="brief-menu"><summary aria-label="Session menu">⋯</summary><div>
          <button id="brief-terminal">Open in terminal</button><button id="brief-stop">Stop this issue</button><button id="brief-help">Keyboard shortcuts</button>
        </div></details>
      </div>
      <div class="brief-tabs" role="tablist" aria-label="Session panes"><button role="tab" id="brief-tab-chat" aria-controls="brief-chat">Conversation</button><button role="tab" id="brief-tab-paper" aria-controls="brief-paper">Brief</button></div>
      <p id="brief-notice" role="status"></p>
      <div class="brief-split">
        <section class="brief-chat" id="brief-chat" aria-label="Conversation">
          <div id="brief-topic" hidden></div><div id="brief-empty" hidden></div><div id="brief-history" role="region" aria-label="Conversation history" tabindex="0"><p id="brief-activity" role="status" hidden></p></div><button id="brief-new" aria-label="Go to newest reply" hidden>↓</button>
          <button id="brief-continue" hidden>Continue reply</button>
          <form id="brief-form"></form>
        </section>
        <div id="brief-divider" role="separator" aria-label="Resize the conversation pane" aria-orientation="vertical" aria-valuemin="25" aria-valuemax="75" tabindex="0"></div>
        <section class="brief-paper" id="brief-paper" aria-label="Draft brief">
          <div class="brief-pages"><nav id="brief-contents" aria-label="Brief contents" hidden></nav><div class="brief-copy"><div id="brief-outline" hidden></div>
            <div id="brief-decisions"></div><div id="outcome-facts"></div><section id="plan-proposals" hidden></section><details id="brief-questions-section" open><summary>Questions</summary><ul id="brief-questions"></ul></details>
            <h2 id="outcome-description" hidden></h2><div id="brief-document"></div><div id="brief-comparison" hidden></div><div id="outcome-criteria"></div><div id="outcome-files"></div>
          </div></div>
          <div class="brief-foot" hidden><button id="brief-change-count"></button><button id="brief-changes">Show changes</button></div>
        </section>

      </div>
      <dialog id="brief-reference" aria-labelledby="brief-reference-title"><button type="button">Close</button><h2 id="brief-reference-title"></h2><pre></pre></dialog>
      <dialog id="brief-confirm" aria-labelledby="brief-confirm-heading"><h2 id="brief-confirm-heading"></h2><section id="brief-confirm-text"></section><label id="outcome-instruction-label" hidden>Instruction for the builder<textarea rows="4" id="outcome-instruction"></textarea></label><div id="outcome-conflict" hidden></div><label id="outcome-pr-permission" hidden><input type="checkbox"> Update pull request description with this text</label><div><button id="brief-cancel">Keep talking</button><button id="brief-confirm-submit"></button></div></dialog>
      <dialog id="brief-shortcuts" aria-label="Keyboard shortcuts"><h2>Keyboard shortcuts</h2><p>Enter sends your message. Shift+Enter adds a line. Escape returns to the queue. Use the arrow keys on the divider to resize the panes. On a brief question, Enter starts the discussion and A marks it as answered.</p><button>Close</button></dialog>
    `;
    $('#brief-reference button').onclick=()=>$('#brief-reference').close();
    conversationSettings=window.sessionChat.settings(value=>post('settings',value));
    $('#brief-menu>div').prepend(conversationSettings.panel);
    const composer=window.sessionChat.composer($('#brief-form'),{input:'brief-message',send:'brief-send',stop:'brief-interrupt'},'Message');
    const divider=$('#brief-divider'), split=$('.brief-split');
    function width(value){const pct=Math.max(25,Math.min(75,value));split.style.gridTemplateColumns='minmax(0,'+pct+'fr) 6px minmax(0,'+(100-pct)+'fr)';divider.setAttribute('aria-valuenow',String(Math.round(pct)));try{localStorage.setItem('brief-pane-width',String(pct));}catch{}}
    let initial=39;try{initial=Number(localStorage.getItem('brief-pane-width'))||39;}catch{}width(initial);
    divider.onpointerdown=e=>{divider.setPointerCapture(e.pointerId);};divider.onpointermove=e=>{if(divider.hasPointerCapture(e.pointerId))width(100*(e.clientX-split.getBoundingClientRect().left)/split.clientWidth);};
    divider.ondblclick=()=>width(50);divider.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home'].includes(e.key)){e.preventDefault();width(e.key==='Home'?50:Number(divider.getAttribute('aria-valuenow'))+(e.key==='ArrowLeft'?-2:2));}};
    diagramLayout.disconnect();diagramLayout.observe($('#brief-document'));
    for(const which of ['paper','chat']){const t=$('#brief-tab-'+which);t.onclick=()=>tab(which);t.onkeydown=e=>{if(['ArrowRight','ArrowLeft'].includes(e.key)){e.preventDefault();const other=which==='paper'?'chat':'paper';tab(other);$('#brief-tab-'+other).focus();}};}
    tab('paper');$('#brief-change-count').onclick=firstChange;$('#brief-new').onclick=()=>{const log=$('#brief-history');log.scrollTop=log.scrollHeight;$('#brief-new').hidden=true;};
    $('#brief-help').onclick=()=>{$('#brief-menu').open=false;$('#brief-shortcuts').showModal();};$('#brief-shortcuts button').onclick=()=>$('#brief-shortcuts').close();
    $('#brief-id').onclick=async()=>{try{await navigator.clipboard.writeText(snapshot.issueId);notice('Issue ID copied.');}catch{notice('Copy this issue ID: '+snapshot.issueId);}};
    pane.getBoundingClientRect(); document.body.classList.add('brief-active');
    closing=setTimeout(()=>{if(key===id)queue.hidden=true;},matchMedia('(prefers-reduced-motion: reduce)').matches?0:230);
    $('#brief-back').focus({preventScroll:true}); $('#brief-back').onclick=back;
    $('#brief-terminal').onclick=()=>post('terminal'); $('#brief-stop').onclick=()=>snapshot && confirmAction('stop');
    $('#brief-agree').onclick=()=>confirmAction(snapshot?.kind==='outcome'?'approve':'agree');$('#outcome-send-back').onclick=()=>confirmAction('send-back'); $('#brief-cancel').onclick=()=>$('#brief-confirm').close();
    $('#brief-continue').onclick=()=>{
      const decision=snapshot?.pendingDecision;
      if(!decision)return post('continue',{requestId:crypto.randomUUID()});
      const messageId=snapshot.messages.findLast(message=>message.role==='owner')?.id;
      return post(decision,{revision:snapshot.artifact.revision,allowOpen:true,...(decision==='send-back' && {messageId})});
    }; $('#brief-interrupt').onclick=()=>post('interrupt');
    const input=$('#brief-message');input.value=saved('draft') || '';
    composer.resize();
    input.oninput=()=>{actionId=undefined;save('requestId','');save('draft',input.value);controls();};
    $('#brief-form').onsubmit=e=>{e.preventDefault();if($('#brief-send').disabled)return;actionId??=crypto.randomUUID();save('requestId',actionId);save('submittedText',input.value);void post('turn',{text:input.value,requestId:actionId});};

    $('#brief-changes').onclick=()=>{compared=!compared;showComparison();if(compared)firstChange();};
    controls();
    const source=new EventSource(api()+'/events'); stream=source;
    let gotEvent=false;
    source.addEventListener('snapshot',event=>{if(stream!==source)return;try {sequence++;gotEvent=true;notice('');draw(JSON.parse(event.data));}catch(error){notice(error.message);}});
    source.onerror=()=>{if(stream===source && key===id){connected=false;controls();notice(snapshot?'Connection interrupted. Reconnecting…':'Opening the brief… If it cannot connect, open it in your terminal.');if(!snapshot)$('#brief-menu').open=true;}};
    fetch(api()).then(async r=>{if(!r.ok)throw Error((await r.text()) || 'Could not open the brief.');const data=await r.json();if(key===id&&!gotEvent)draw(data);}).catch(error=>{if(key===id&&!gotEvent){connected=false;controls();notice(error.message+' You can open this session in your terminal.');$('#brief-menu').open=true;}});
  }
  function open(key) {opener=document.activeElement;history.pushState({ownerSession:true},'', '/session/'+encodeURIComponent(key));mount(key);}
  addEventListener('popstate',()=>{const id=route();if(id)mount(decodeURIComponent(id));else showQueue();});
  document.addEventListener('keydown',event=>{if(key && event.key==='Escape' && !document.querySelector('dialog[open]')){event.preventDefault();if($('#brief-menu').open)$('#brief-menu').open=false;else back();}});
  if(route())mount(decodeURIComponent(route()));
  return {open};
})();
