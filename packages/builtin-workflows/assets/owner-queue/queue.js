const locale = document.documentElement.lang;
const clockTime = stamp => new Date(stamp).toLocaleTimeString(locale, {hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const date = document.querySelector('#date');
const statusLine = document.querySelector('#status');
const sessionNames = { brief: 'Brief', plan: 'Plan change', outcome: 'Outcome review', merge: 'Ready to merge' };
const emptyText = { waiting: 'Briefs, plan changes and outcome reviews will appear here.', running: 'Started issues and issues ready to resume will appear here.', done: 'Issues that finish today will appear here.' };
let lastView;
const feedback = new Map();
let latestItems = [], latestOverview, lastRead = 0, offline = false;
let confirmedStop, refreshPromise, timer;
const connection = document.getElementById('connection');
let clearMessage;

function elapsed(since, inMinutes) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60000));
  if (minutes < 1) return 'less than a minute';
  if (inMinutes || minutes < 60) return minutes + ' min';
  if (minutes < 1440) return Math.floor(minutes / 60) + ' hr';
  return Math.floor(minutes / 1440) + (minutes < 2880 ? ' day' : ' days');
}
function element(tag, className, text) {
  const result = document.createElement(tag);
  result.className = className;
  result.textContent = text;
  return result;
}
function describe(item) {
  if (item.status === 'waiting') {
    if(item.kind==='merge')return 'Ready to merge';
    if(item.kind==='plan')return 'Approve the proposed project changes.';
    if(item.facts?.decisions && item.kind!=='plan')return item.firstQuestion || (item.kind==='outcome'?'Approve this outcome or send it back.':'Review the open decision.');
    const count = item.kind === 'outcome'
      ? (item.unresolved > 0 && item.facts?.unresolved == null ? item.unresolved + ' unresolved' : '')
      : (Number.isInteger(item.questions) ? item.questions + (item.questions === 1 ? ' question' : ' questions') : '');
    return [sessionNames[item.kind], count, 'Waiting ' + elapsed(item.since, false)].filter(Boolean).join(' · ');
  }
  if (item.status === 'running' || item.status === 'attention') return [item.step, elapsed(item.since, true)].filter(Boolean).join(' · ');
  const time = clockTime(item.since);
  return 'Finished ' + time;
}
function factoryRecovery(item) {
  if (item.stopped || item.stopAt || !['attention','running'].includes(item.status)) return item;
  const reason = item.step || '';
  const assigned = reason.endsWith('The factory is fixing it.');
  if (!assigned && /budget|estimated spend|owner decision|approval|continue repairs\?|stopped by|stopped at your request/i.test(reason)) return item;
  const retry = (item.actions?.includes('restart') && /Restart retries |clean worktree|changed after checks|reconcil|uncertain|may have|publish|pull request|merge step/i.test(reason)) || /worker stopped during|saved answer did not start a worker|prepared brief has no worker scheduled|could not read the saved issue record|workflow declaration changed|not (?:logged|signed) in|session id is already in use/i.test(reason);
  const recovering = /^The factory is (?:handling a problem|recovering the issue record|retrying a step)/.test(reason);
  if (!assigned && !recovering && !(item.status === 'attention' && retry)) return item;
  const step = assigned ? 'The factory operator is handling this issue.' : 'The factory is retrying a step.';
  return {...item, status:'running', recovering:true, step, actions:(item.actions || []).filter(action => action !== 'restart')};
}
function progress(day) {
  const values = [];
  if (day.outcomes) values.push(day.outcomes + (day.outcomes === 1 ? ' issue reached outcome review' : ' issues reached outcome review'));
  if (day.approved) values.push(day.approved + ' approved');
  if (day.finished) values.push(day.finished + ' finished');
  if (day.started) values.push(day.started + ' started');
  if (day.builds) values.push(day.builds + (day.builds === 1 ? ' build' : ' builds'));
  return values.join(', ');
}
function duration(value) {
  const minutes = Math.round(value);
  if (!minutes) return 'less than a minute';
  if (minutes < 60) return minutes + ' min';
  return Math.floor(minutes/60) + ' h' + (minutes%60 ? ' ' + minutes%60 + ' min' : '');
}
function renderOverview(items, overview) {
  const section = document.getElementById('overview');
  section.hidden = !overview;
  if (!overview) return;
  const active = items.filter(i => i.status === 'running' && !i.queued && !i.stopped && !i.recovering);
  const held = items.filter(i => i.status !== 'done');
  const waits = items.filter(i => i.status === 'waiting');
  const faults = overview.health.map(f => f.id + ': ' + (items.find(i => i.id === f.id && i.recovering)?.step || f.detail));
  const now=active.length?'Building '+active.map(i=>i.id).join(', ')+', with '+waits.length+' waiting for you.':held.length?'Nothing building, with '+waits.length+' waiting for you.':'The factory is idle.';
  document.getElementById('now').textContent=now;
  document.getElementById('health').textContent=faults.join(' / ') || 'No recorded faults.';
  const today = progress(overview.today);
  document.getElementById('today').textContent = today ? 'Today: ' + today + '.' : '';
  const usage = overview.spendToday;
  const spend = document.getElementById('spend-today');
  spend.hidden = !usage;
  if (usage) spend.textContent = 'Recorded spend today: ' + usage.tokens.toLocaleString(locale) + ' tokens'
    + (usage.limit ? ' of ' + usage.limit.toLocaleString(locale) : '') + (usage.incomplete ? ' (partial records).' : '.');
  renderProjectSettings(overview.projects ?? []);
  const days = overview.days.filter(day => progress(day)).map(day => {
    const date = new Date(day.date + 'T12:00:00').toLocaleDateString(locale, {day:'numeric',month:'short'});
    if (day.issues?.length) {
      const summaries = day.issues.map(issue => {
        const took = [issue.minutes == null ? '' : duration(issue.minutes), issue.builds == null ? '' : issue.builds + (issue.builds === 1 ? ' build' : ' builds')].filter(Boolean);
        return issue.id + ' reached its outcome review' + (took.length ? ' after ' + took.join(' and ') : '') + '.';
      });
      if (day.approved) summaries.push(day.approved + (day.approved === 1 ? ' issue was approved.' : ' issues were approved.'));
      return element('p','',date + ': ' + summaries.join(' '));
    }
    const parts = [progress(day)];
    if (day.outcomes >= 3 && day.meanMinutes != null) parts.push(duration(day.meanMinutes) + ' to outcome on average');
    if (day.outcomes >= 3 && day.meanBuilds != null) parts.push(day.meanBuilds + ' builds per issue on average');
    return element('p','',date + ': ' + parts.join(', ') + '.');
  });
  if (overview.historyIncomplete) days.push(element('p','','Some run records are incomplete.'));
  if (!days.length) days.push(element('p','','No activity recorded in the previous seven days.'));
  document.getElementById('history').replaceChildren(...days);
}
let savingProjectSetting = false;
function renderProjectSettings(projects) {
  const panel = document.getElementById('merge-settings');
  panel.hidden = !projects.length;
  if (savingProjectSetting || panel.dataset.version === JSON.stringify(projects)) return;
  panel.dataset.version = JSON.stringify(projects);
  const options = panel.querySelector('div');
  options.replaceChildren(...projects.map(project => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = project.mergeAutomatically;
    label.append(input, 'Merge automatically for ' + project.name);
    input.addEventListener('change', async () => {
      savingProjectSetting = true;
      options.inert = true;
      try {
        const result = await fetch('/project-settings', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({key:project.id,mergeAutomatically:input.checked})});
        if (!result.ok) throw Error();
        project.mergeAutomatically = input.checked;
        document.getElementById('status').textContent = 'Saved merge setting for ' + project.name + '.';
      } catch {
        input.checked = project.mergeAutomatically;
        document.getElementById('status').textContent = 'Could not save the merge setting. Try again.';
      } finally {
        savingProjectSetting = false;
        options.inert = false;
      }
    });
    return label;
  }));
}
function inlineCode(text) {
  const line = element('div','question','');
  line.title = text;
  for (const [index,part] of text.split(/`([^`]+)`/).entries()) {
    line.append(index % 2 ? element('code','',part) : document.createTextNode(part));
  }
  return line;
}
function button(text, action) {
  const b = element('button','',text);
  b.type = 'button';
  b.onclick = action;
  return b;
}
function addActions(row, item) {
  const state = feedback.get(item.key);
  const actions = item.actions ?? (item.status === 'waiting' ? ['open'] : []);
  const area = element('div','row-actions','');
  for (const action of actions) {
    const labels = { open: (state?.error || item.session?.state === 'launch-failed') ? 'Retry'
      : item.session?.state === 'open' ? 'Focus session' : ['crashed','unfinished'].includes(item.session?.state) ? 'Reopen' : 'Open',
      merge: 'Merge', restart: 'Retry', stop: 'Stop', 'undo-stop':'Undo stop' };
    const label = action === 'open' && item.inPage ? 'Open' : labels[action];
    if (!label) continue;
    const control = button(state?.working && state.action === action ? 'Working…' : label, () => {
      if (action === 'open' && item.inPage) { window.briefSession.open(item.key); return; }
      if (action === 'stop' && confirmedStop !== item.key) {
        confirmedStop = item.key; repaint(); return;
      }
      confirmedStop = undefined;
      perform(item,action);
    });
    control.dataset.focus = action + ':' + item.key;
    if (action === 'open') {
      control.classList.add('open-action');
      control.dataset.key = item.key;
      control.setAttribute('aria-label',label + ' ' + sessionNames[item.kind] + ' for ' + item.id);
    }
    const target = action === 'stop' ? row.querySelector('.row-more') : area;
    control.classList.toggle('secondary', !['Open','Retry','Reopen','Merge'].includes(label));
    if (action === 'stop' && confirmedStop === item.key) {
      control.textContent = 'Stop ' + item.id + '?';
      target.open = true;
      target.append(button('Cancel',()=>{confirmedStop=undefined;repaint();}));
    }
    control.disabled = offline;
    control.setAttribute('aria-disabled', String(offline || Boolean(state?.working)));
    target.append(control);
  }
  if (area.childNodes.length) row.append(area);
  const labels = {open:'Open in your terminal.', crashed:'The session stopped unexpectedly. Reopen it to continue.', opening:'Opening the session…'};
  const message = state?.message ?? (item.session?.state === 'unfinished' ? undefined : item.session?.message ?? labels[item.session?.state]);
  if (!message && !item.stopAt) return;
  const note = element('div','row-note',message ?? 'Stop requested. Undo before ' + clockTime(item.stopAt) + '.');
  note.setAttribute('role','status');
  const cmd = item.session?.command ?? item.command;
  if (cmd && (state?.error || state?.slow || item.session?.state === 'launch-failed')) {
    const code = element('code','command',cmd);
    const copy = button('Copy command',async()=>{
      try { await navigator.clipboard.writeText(cmd); copy.textContent='Copied'; }
      catch { const range=document.createRange();range.selectNodeContents(code);getSelection().removeAllRanges();getSelection().addRange(range);copy.textContent='Command selected. Copy it from here.'; }
    });
    note.append(code,copy);
  }
  row.append(note);
}
function trackerLink(label, address) {
  if (address) {
    try {
      const url = new URL(address);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        const link = element('a','',label);
        link.href = url.href;
        return link;
      }
    } catch { /* Local records may have no usable tracker link. */ }
  }
  return element('span','',label);
}
function projectOf(row) {
  return row.projectRef ?? (row.project ? {id:row.project,name:row.project} : null);
}
function projectKey(project) {
  const ancestry = [];
  for (let p = project; p; p = p.parent) ancestry.unshift(p.id);
  return JSON.stringify(ancestry);
}
function projectGroups(section, rows, children) {
  if (section === 'attention') return children;
  const groups = new Map();
  rows.forEach((row,i) => {
    const project = projectOf(row);
    const key = projectKey(project);
    const group = groups.get(key) ?? {project,key,oldest:row.since,nodes:[]};
    if (row.since < group.oldest) group.oldest = row.since;
    group.nodes.push(children[i]);
    groups.set(key,group);
  });
  if (groups.size === 1 && (section !== 'waiting' || !rows[0].projectRef && !rows[0].project)) return children;
  return [...groups.values()].sort((a,b) => Number(!a.project)-Number(!b.project) || a.oldest.localeCompare(b.oldest)).map(group => {
    const wrapper = element('li','project-group','');
    const heading = element('h3','','');
    const list = element('ul','','');
    list.append(...group.nodes);
    const key = 'factory:project:' + section + ':' + group.key;
    wrapper.dataset.project = group.key;
    const toggle = button('',() => {
      update(!list.hidden);
      try { localStorage.setItem(key,String(list.hidden)); } catch { /* Storage is optional. */ }
    });
    toggle.dataset.focus = key;
    const name = group.project?.name ?? 'No project';
    function update(hidden) {
      list.hidden = hidden;
      toggle.textContent = hidden ? '▸' : '▾';
      toggle.setAttribute('aria-label',(hidden ? 'Show ' : 'Hide ') + name);
      toggle.setAttribute('aria-expanded',String(!hidden));
    }
    let hidden = false;
    try { hidden = localStorage.getItem(key) === 'true'; } catch { /* Storage is optional. */ }
    update(hidden);
    heading.append(toggle, trackerLink(name,group.project?.url), element('small','',String(group.nodes.length) +
      (section === 'waiting' ? ' waiting · oldest ' + elapsed(group.oldest,false) : ' ' + section)));
    wrapper.append(heading,list);
    return wrapper;
  });
}
// Keep the highest-priority facts that fit. Details always has the full record.
function fitQueueFacts() {
  for (const strip of document.querySelectorAll('[data-row] .row-facts')) {
    if (!strip.clientWidth) continue;
    const fields = [...strip.children];
    for (const field of fields) field.hidden = false;
    const candidates = fields.reverse().sort((a,b) => Number(b.className.slice(5)) - Number(a.className.slice(5)));
    for (const field of candidates) {
      if (strip.scrollWidth <= strip.clientWidth) break;
      field.hidden = true;
    }
  }
}
// Queue and management use the same issue identity, title, and state.
window.queueIssue = function queueIssue(row, item, description) {
  const details = element('div', 'details', '');
  const title = element('div', 'title', item.title);
  if (item.detailUrl) {
    const url = new URL(item.detailUrl, location.href);
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password) {
      const link = element('a', '', item.title);
      link.href = url.href;
      link.dataset.focus = 'detail:' + url.href;
      title.replaceChildren(link);
    }
  }
  details.append(title, element('div', 'meta', description));
  row.append(element('span','id',item.id), details);
  return details;
};
let proposalRows = [], submitProposal;
window.queueProposals = (proposals, submit) => {
  submitProposal = submit;
  const pending = proposals.filter(proposal => proposal.status === 'pending');
  if (JSON.stringify(pending) === JSON.stringify(proposalRows)) return;
  proposalRows = pending;
  repaint(false);
};
function waitingDecision(proposal) {
  const row = element('li','queue-decision','');
  row.dataset.proposal = proposal.id;
  row.setAttribute('aria-label','Decision: ' + (proposal.presentation?.queueLabel || proposal.action));
  row.append(window.managementProposalCard(proposal,async (action,body) => {
    await submitProposal(action,body);
    if (document.activeElement === document.body)
      (document.querySelector('#waiting [data-proposal] button:not(:disabled)') || document.getElementById('waiting-heading')).focus();
  }));
  for (const [i,button] of [...row.querySelectorAll('button')].entries())
    button.dataset.focus = 'proposal:' + proposal.id + ':' + i;
  return row;
}
// One mark per row says where the issue stands before any text is read.
function stateMark(item, group) {
  const draw = window.ownerDraw;
  if (group === 'done') return draw.coin('Finished');
  if (group === 'attention') return draw.ring(0, 1, 'Stopped and needs attention', '!');
  if (group === 'running' && item.recovering) return draw.ring(0, 0, item.step);
  if (group === 'running') { const mark = draw.ring(0, 0, item.queued ? 'Up next' : 'Building'); mark.classList.add(item.queued ? 'queued' : 'building'); return mark; }
  if (item.kind === 'outcome') {
    const read = /(\d+) of (\d+) obligations met/.exec((item.details ?? []).join('\n'));
    const met = read ? +read[1] : item.facts?.criteria?.met, total = read ? +read[2] : item.facts?.criteria?.total;
    if (total > 0) return draw.ring(met, total, met + ' of ' + total + ' requirements met');
  }
  const asks = item.ownerQuestions?.length ?? item.questions ?? item.facts?.decisions?.asked;
  const mark = draw.ring(0, 0, asks ? asks + (asks === 1 ? ' question' : ' questions') + ' for you' : 'Waiting for you', asks ? String(asks) : '');
  mark.classList.add('asks');
  return mark;
}
// The four states as one strip, each as wide as its share of the work.
function renderFlow(groups, decisions) {
  const flow = document.getElementById('flow');
  if (!flow) return;
  const parts = [['waiting','Waiting for you',groups.waiting.length + decisions],['running','Running',groups.running.length],['attention','Needs attention',groups.attention.length],['done','Done today',groups.done.length]];
  flow.replaceChildren(...parts.map(([id,label,count]) => {
    const link = element('a', 'flow-' + id, '');
    link.href = '#' + id + '-heading';
    link.style.flexGrow = String(Math.max(count, .6));
    if (!count) link.dataset.empty = '';
    link.append(element('span','flow-bar',''), element('strong','',String(count)), element('span','',label));
    link.onclick = event => { event.preventDefault(); const heading = document.getElementById(id + '-heading'); heading?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); heading?.focus?.({ preventScroll: true }); };
    return link;
  }));
}
function render(items, overview) {
  renderOverview(items, overview);
  const today = new Date();
  date.textContent = today.toLocaleDateString(locale, {weekday:'short', month:'short', day:'numeric'});
  const groups = { waiting: [], running: [], attention: [], done: [] };
  for (const item of items) {
    groups[item.stopped ? 'attention' : item.status].push({ ...item, description: describe(item) });
  }
  const next = JSON.stringify([groups, proposalRows, [...feedback], confirmedStop, offline]);
  if (next === lastView) return;
  lastView = next;
  const focused = document.activeElement?.dataset.focus;
  const projects = new Map(items.map(item=>{const project=projectOf(item);return [projectKey(project),project];}));
  const singleProject = projects.size === 1 && projects.values().next().value;
  const label = document.getElementById('queue-project');
  label.replaceChildren(...(singleProject ? [trackerLink(singleProject.name,singleProject.url)] : []));
  for (const [group, rows] of Object.entries(groups)) {
    const list = document.getElementById(group);
    list.removeAttribute('aria-busy');
    if (group === 'attention') document.getElementById('attention-section').hidden = !rows.length;
    const decisions = group === 'waiting' && window.managementProposalCard ? proposalRows : [];
    document.getElementById(group + '-count').textContent = rows.length + decisions.length;
    const children = rows.map(item => {
      const row = document.createElement('li');
      const details=window.queueIssue(row,item,item.description);
      if (item.session?.state === 'unfinished') details.querySelector('.meta').append(' · You left this one unfinished.');
      const facts = window.ownerFacts(item.facts);
      if (facts.childElementCount && (!item.facts?.decisions || item.kind==='outcome') && item.kind!=='plan') details.append(facts);
      if (!item.facts?.decisions && item.kind === 'brief' && item.firstQuestion) details.append(inlineCode(item.firstQuestion));
      window.queueControls.row(row,item);
      row.querySelector('.id')?.append(stateMark(item, group));
      { const project = projectOf(item); if (project?.name) details.prepend(element('div','card-project',project.name)); }
      // On the board the card is the way in: a click opens the session when one waits, otherwise the details. Buttons on it are quick actions.
      row.addEventListener('click', event => {
        if (document.documentElement.dataset.view !== 'board' || !matchMedia('(min-width: 900px)').matches) return;
        const title = event.target.closest('.title a');
        if (!title && event.target.closest('button, a, summary, input, textarea, .row-panel, dialog')) return;
        if (event.target instanceof HTMLDetailsElement) return;
        event.preventDefault();
        const open = row.querySelector('.row-actions .open-action:not(:disabled)');
        if (open) open.click(); else { const more = row.querySelector('.row-more'); if (more) more.open = true; }
      });
      if(item.facts?.decisions || item.kind==='plan'){
        const more=row.querySelector('.row-more');
        if(more){const summary=more.querySelector('summary');summary.textContent='Details';summary.setAttribute('aria-label','Decided for you on '+item.id);
          (more.querySelector('[data-slot=decisions]')||summary).append(window.ownerDecisions(item.facts?.decisions,item.status==='done'?undefined:item.key,refresh));}
      }
      addActions(row,item);
      { // Later, Stop and the like sit at the foot of the panel, so they travel with it when it opens beside the board.
        const more=row.querySelector('.row-more'), panel=more?.querySelector('.row-panel');
        if(panel){const foot=element('div','panel-foot','');
          for(const node of [...more.children]) if(node!==panel && node.tagName!=='SUMMARY') foot.append(node);
          if(foot.childElementCount) panel.append(foot);}
      }
      return row;
    });
    const shown = singleProject ? children : projectGroups(group,rows,children);
    shown.push(...decisions.map(waitingDecision));
    list.replaceChildren(...(shown.length ? shown : [element('li', 'empty', emptyText[group])]));
  }
  renderFlow(groups, window.managementProposalCard ? proposalRows.length : 0);
  fitQueueFacts();
  if (focused) {
    const controls = Array.from(document.querySelectorAll('[data-focus]'));
    (controls.find(control => control.dataset.focus === focused) ?? (focused.startsWith('proposal:') && document.querySelector('#waiting [data-proposal] button:not(:disabled)') || null) ?? document.querySelector('#waiting button[data-key]:not(:disabled)') ?? document.getElementById('waiting-heading')).focus();
  }
}
function repaint(force = true) {
  if (force) lastView = undefined;
  const paint = items => render(items, latestOverview);
  if (window.queueControls) window.queueControls.render(latestItems,paint,latestOverview);
  else paint(latestItems);
}
function syncStatus() {
  const late = !lastRead || Date.now() - lastRead > 7000;
  connection.hidden = !(offline || (lastRead && late));
  if (!connection.hidden) {
    const saved = lastRead ? ' Showing the last update from ' + clockTime(lastRead) + '.' : '';
    connection.querySelector('span').textContent = 'Cannot reach the factory.' + saved + ' Retrying automatically.';
  }
}
async function refresh() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const signal = AbortSignal.timeout(4000);
      const [items, overview] = await Promise.all([fetch('/items',{signal}),fetch('/overview',{signal})]);
      if (!items.ok || (!overview.ok && overview.status !== 404)) throw Error('Queue unavailable');
      const [rows, summary] = await Promise.all([items.json(),overview.ok ? overview.json() : null]);
      latestItems = rows.map(factoryRecovery); latestOverview = summary; lastRead = Date.now(); offline = false;
      syncStatus(); repaint(false);
    } catch {
      offline = true; syncStatus();
      if (lastRead) repaint(false);
      else for (const list of document.querySelectorAll('ul[aria-busy]')) {
        list.setAttribute('aria-busy','false');
        list.replaceChildren(element('li','empty','Waiting for the factory connection.'));
      }
    } finally {
      refreshPromise = undefined;
      clearTimeout(timer); timer = setTimeout(refresh, 2500);
    }
  })();
  return refreshPromise;
}
async function perform(item, action) {
  if (offline || feedback.get(item.key)?.working) return;
  const state = {action, working:true, message:action === 'open' ? 'Opening the session…' : 'Sending the request…'};
  feedback.set(item.key,state); repaint();
  const slow = setTimeout(()=>{
    if (state.working) {state.slow=true;state.message='Still waiting for the factory to respond.';repaint();}
  },1400);
  try {
    const response = await fetch(action === 'open' ? '/open' : '/action', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:item.key,action}),signal:action==='merge'?undefined:AbortSignal.timeout(1950),
    });
    if (!response.ok) throw Error(await response.text() || 'Request failed. Try again.');
    feedback.delete(item.key);
    const message = action === 'open' ? 'Opened ' + item.id + ' in your terminal.' : 'Request saved for ' + item.id + '.';
    statusLine.textContent = message;
    clearTimeout(clearMessage);
    clearMessage = setTimeout(()=>{if(statusLine.textContent===message) statusLine.textContent='';},4000);
    await refresh();
  } catch (error) {
    state.working=false;state.error=true;
    state.message=error.name === 'TimeoutError' ? 'The factory has not confirmed the request. Retry to check it.' : error.message;
    if (!latestItems.some(row=>row.key===item.key)) statusLine.textContent=state.message;
  } finally { clearTimeout(slow); repaint(); }
}
window.addEventListener('brief-session-finished', async event => {
  const {issueId, status} = event.detail;
  if (!issueId || !['agreed','approved','sent-back','stopped'].includes(status)) return;
  // If a poll began before agreement, read again after it finishes.
  await refreshPromise;
  await refresh();
  const queued = !offline && latestItems.some(row => row.id === issueId && row.status === 'running' && row.queued);
  const message = status === 'agreed' ? issueId + ' agreed.' + (queued ? ' It is up next.' : '') : status === 'approved' ? issueId + ' approved.' : status === 'sent-back' ? issueId + ' sent back to the builder.' : 'Stop requested for ' + issueId + '.';
  statusLine.textContent = message;
  clearTimeout(clearMessage);
  clearMessage = setTimeout(()=>{if(statusLine.textContent === message) statusLine.textContent='';},5000);
});
document.getElementById('retry-connection').onclick=refresh;
window.addEventListener('focus',refresh);
window.addEventListener('online',refresh);
window.addEventListener('offline',()=>{offline=true;syncStatus();repaint();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
setInterval(syncStatus,2000);
new ResizeObserver(fitQueueFacts).observe(document.getElementById('queue-view'));
window.queueControls?.bind();
refresh();

// Board or list is a preference of this browser. The board needs room, so narrow screens always get the list.
(() => {
  let view = 'board';
  try { view = localStorage.getItem('owner-queue:view') || 'board'; } catch { /* private browsing */ }
  const apply = () => {
    document.documentElement.dataset.view = view;
    for (const choice of document.querySelectorAll('[data-view-choice]')) choice.setAttribute('aria-pressed', String(choice.dataset.viewChoice === view));
  };
  for (const choice of document.querySelectorAll('[data-view-choice]')) choice.onclick = () => {
    view = choice.dataset.viewChoice;
    try { localStorage.setItem('owner-queue:view', view); } catch { /* private browsing */ }
    apply();
  };
  apply();
  const openPanel = () => document.documentElement.dataset.view === 'board' && matchMedia('(min-width: 900px)').matches && document.querySelector('.row-more[open]');
  document.addEventListener('keydown', event => { const more = event.key === 'Escape' && openPanel(); if (more) { more.open = false; more.querySelector('summary')?.focus(); } });
  document.addEventListener('click', event => { if (event.target instanceof HTMLDetailsElement && event.target === openPanel()) event.target.open = false; });
})();
