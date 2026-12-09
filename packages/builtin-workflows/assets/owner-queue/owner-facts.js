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
  if(Number.isInteger(facts.asked))add(block,'p',facts.asked+' asked · '+facts.decided.length+' decided for you');
  for(const row of facts.decided){
    const section=add(block,'section','');
    add(section,'strong',row.text);
    add(section,'p',row.reason);
    if(row.why && row.why!==row.reason)add(section,'p',row.why);
    for(const ref of row.references){
      if(ref.text){const disclosure=add(section,'details','');add(disclosure,'summary',ref.title);add(disclosure,'p',ref.text);}
      else add(section,'p',ref.title);
    }
    if(row.instruction)add(section,'p','Your replacement: '+row.instruction);
    if(!key)continue;
    const edit=add(section,'button','Overturn decision');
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
  if(facts.unproven?.length){
    add(block,'h3','Unproven');
    const list=add(block,'ul','');for(const fact of facts.unproven)add(list,'li',fact);
  }
  return block;
};
