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
