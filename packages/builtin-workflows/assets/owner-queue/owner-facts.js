// Small drawings made from the run's own numbers. Each has a text label; none carries meaning by colour alone.
window.ownerDraw = (() => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs, parent) => { const node = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v); parent?.append(node); return node; };
  // A ring that fills as requirements are met. What is still open shows in the warning colour.
  function ring(met, total, label, text) {
    const root = svg('svg', { viewBox: '0 0 28 28', class: 'ring', role: 'img', 'aria-label': label });
    svg('title', {}, root).textContent = label;
    const full = 2 * Math.PI * 11, share = total > 0 ? Math.min(met / total, 1) : 0;
    svg('circle', { cx: 14, cy: 14, r: 11, class: share < 1 && total > 0 ? 'track open' : 'track' }, root);
    if (share > 0) svg('circle', { cx: 14, cy: 14, r: 11, class: 'met', 'stroke-dasharray': (full * share).toFixed(2) + ' ' + full.toFixed(2), transform: 'rotate(-90 14 14)' }, root);
    if (text) svg('text', { x: 14, y: 14, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, root).textContent = text;
    return root;
  }
  // The mark of a finished piece: the Obversa coin.
  function coin(label) {
    const root = svg('svg', { viewBox: '0 0 28 28', class: 'ring coin-mark', role: 'img', 'aria-label': label });
    svg('title', {}, root).textContent = label;
    svg('circle', { cx: 14, cy: 14, r: 12, class: 'coin' }, root);
    svg('circle', { cx: 18, cy: 10, r: 3, class: 'pip' }, root);
    return root;
  }
  // Five blocks in the proportion of lines added to lines removed.
  function diffBar(added, removed) {
    const bar = document.createElement('span'); bar.className = 'diff-bar'; bar.setAttribute('aria-hidden', 'true');
    const total = added + removed, plus = total ? Math.round(added / total * 5) : 0;
    const green = total && added ? Math.max(1, Math.min(plus, removed ? 4 : 5)) : 0;
    for (let i = 0; i < 5; i++) { const block = document.createElement('i'); block.className = !total ? '' : i < green ? 'added' : 'removed'; bar.append(block); }
    return bar;
  }
  return { ring, coin, diffBar };
})();
// Facts supplied by the checked run. The same strip appears in the queue and its outcome.
window.ownerFacts = function ownerFacts(facts) {
  const strip = document.createElement('div');
  strip.className = 'row-facts';
  if (!facts) return strip;

  function add(text, rank) {
    const field = document.createElement('span');
    field.className = 'fact-' + rank;
    field.textContent = text;
    strip.append(field);
    return field;
  }
  function count(value, singular, rank) {
    if (value > 0) add(value + ' ' + singular + (value === 1 ? '' : 's'), rank);
  }
  if (facts.diff?.files > 0) {
    const {files, added, removed} = facts.diff;
    const field = add(files + (files === 1 ? ' file' : ' files'), 1);
    for (const [amount,kind,sign] of [[added,'added','+'],[removed,'removed','−']]) {
      if (!(amount > 0)) continue;
      const number = document.createElement('span');
      number.className = kind;
      number.textContent = sign + amount;
      field.append(' ',number);
    }
    if (added != null && removed != null) field.append(' ',window.ownerDraw.diffBar(added,removed));
  }
  count(facts.builds,'build',2);
  count(facts.reviewRounds,'review round',2);
  if (facts.elapsedMs > 0) {
    const minutes = Math.floor(facts.elapsedMs / 60_000);
    const hours = Math.floor(minutes / 60);
    const remaining = minutes % 60;
    const time = [hours && hours+' h', remaining && remaining+' min'].filter(Boolean).join(' ');
    add(time || 'Under a minute',3);
  }
  if (facts.checks) add('Checks ' + facts.checks,3);
  if (facts.criteria?.total > 0) add((facts.criteria.met || 'None')+' of '+facts.criteria.total+' criteria',2);
  if (facts.unresolved > 0) add(facts.unresolved+' unresolved',3);
  if (facts.plan) {
    for (const change of ['revise','drop','new']) if(facts.plan[change]>0)add(facts.plan[change]+' '+change,1);
    if(facts.plan.source)add('From '+facts.plan.source,2);
  }
  if (facts.priority) add(facts.priority+' priority',2);
  if (facts.labels?.length) add(facts.labels.join(', '),4);
  if (facts.estimate?.files > 0) add('Estimated '+facts.estimate.files+' files',4);
  if (facts.estimate?.risk) add(facts.estimate.risk+' risk',4);
  if (facts.branch) add(facts.branch,4).title=facts.branch;
  if (facts.pr) {
    const field = add('#'+facts.pr.number+' '+facts.pr.state,2);
    try {
      const url = new URL(facts.pr.url);
      if(url.protocol==='https:' && !url.username && !url.password) {
        const link=document.createElement('a');
        link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';link.textContent=field.textContent;
        field.replaceChildren(link);
      }
    } catch { /* Keep the recorded number and state as plain text. */ }
  }
  return strip;
};

window.ownerDecisions = function ownerDecisions(facts,key,refresh) {
  const block=document.createElement('div');
  const add=(parent,tag,text)=>{const node=document.createElement(tag);node.textContent=text;parent.append(node);return node;};
  if(!facts)return block;
  block.className='owner-decisions';
  const heading=(title,count)=>{const h=add(block,'h3',title+' ');add(h,'small',String(count));return h;};
  // What could not be proved comes first: it is the part that needs a look.
  if(facts.unproven?.length){
    heading('Not proven',facts.unproven.length);
    const list=add(block,'ul','');list.className='unproven';
    for(const fact of facts.unproven){
      const [first,...lines]=fact.split('\n');
      const match=/^([\w-]+:\d+|[A-Z]+-\d+) · (.*)$/.exec(first);
      const item=add(list,'li','');
      const line=lines.length?add(add(item,'details',''),'summary',''):add(item,'p','');
      add(line,'span',match?match[2].replace(/^Missing (part|required proof):\s*/i,'Missing: '):first);
      if(match){line.append(' ');add(line,'span',match[1]).className='ref';}
      if(lines.length)add(line.parentNode,'p',lines.join('\n'));
    }
  }
  if(facts.decided.length||Number.isInteger(facts.asked)){
    heading('Decided for you',facts.decided.length);
    if(Number.isInteger(facts.asked))add(block,'p',facts.asked===0?'No questions for you.':facts.asked+(facts.asked===1?' question':' questions')+' for you.').className='quiet';
  }
  for(const row of facts.decided){
    const section=add(block,'section','');section.className='decision';
    add(section,'strong',row.text);
    add(section,'p',row.reason);
    if(row.why && row.why!==row.reason)add(section,'p',row.why);
    for(const ref of row.references){
      if(ref.text){const disclosure=add(section,'details','');add(disclosure,'summary',ref.title);add(disclosure,'p',ref.text);}
      else add(section,'p',ref.title);
    }
    if(row.instruction)add(section,'p','Your replacement: '+row.instruction);
    if(!key)continue;
    const edit=add(section,'button','Overturn decision');edit.type='button';edit.className='overturn';
    edit.onclick=()=>{
      const dialog=add(document.body,'dialog',''),form=add(dialog,'form','');dialog.className='overturn-decision';dialog.setAttribute('aria-label','Overturn decision');
      add(form,'h2','Overturn decision');add(form,'p',row.text);
      const label=add(form,'label','Replacement instruction'),input=add(label,'textarea','');
      input.required=true;input.value=row.instruction||'';
      const save=add(form,'button','Save replacement'),cancel=add(form,'button','Cancel');
      cancel.type='button';cancel.onclick=()=>dialog.close();
      const status=add(form,'p','');status.setAttribute('role','status');
      form.onsubmit=async event=>{
        event.preventDefault();if(!input.value.trim())return;
        save.disabled=true;
        try{
          const response=await fetch('/overturn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key,id:row.id,decision:row.text,instruction:input.value})});
          if(!response.ok)throw Error(await response.text());
          dialog.close();await refresh();
        }catch(error){status.textContent=error.message;save.disabled=false;}
      };
      dialog.onclose=()=>{dialog.remove();edit.focus();};dialog.showModal();input.focus();
    };
  }
  return block;
};
