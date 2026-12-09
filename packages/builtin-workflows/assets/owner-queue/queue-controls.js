// Preferences belong to this browser. Session decisions stay in the factory.
window.queueControls = (() => {
  const prefix = 'owner-queue:';
  function read(key, fallback) {
    try { return JSON.parse(localStorage.getItem(prefix + key)) ?? fallback; }
    catch { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(prefix + key, JSON.stringify(value)); } catch { /* private browsing */ }
  }
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(label, action) {
    const control = element('button', label);
    control.type = 'button';
    control.onclick = action;
    return control;
  }
  const identity = item => item.key ?? item.detailUrl ?? JSON.stringify([item.project, item.id, item.status]);
  let latest, paint, lastOverview, order = [], previous, initial = true;
  const expanded = new Set();
  let snoozed = read('later', {});
  let welcome, live, help;
  const start = Date.now();
  const lastVisit = read('visit', null);
  let broughtBack = false;
  function announce(message) { live.textContent = message; }
  function repeat() { if (paint) render(latest, paint, lastOverview); }
  function midnight() {
    const next = new Date();
    next.setHours(24,0,0,0);
    return next.getTime();
  }
  function copy(control, value, label = "Copy ID") {
    navigator.clipboard?.writeText(value).then(() => {
      control.textContent = 'Copied';
      announce('Copied ' + value);
      setTimeout(() => { control.textContent = label; }, 2000);
    }).catch(() => showCopy(control, value));
    if (!navigator.clipboard) showCopy(control, value);
  }
  function showCopy(control, value) {
    const field = element('input');
    field.readOnly = true;
    field.value = value;
    field.setAttribute('aria-label', 'Select and copy ' + (control.classList.contains('copy-id') ? 'the issue ID' : 'the branch'));
    control.after(field);
    field.focus();
    field.select();
    field.onblur = () => field.remove();
  }
  function facts(disclosure, facts) {
    const fields = element('dl');
    fields.className = 'full-facts';
    function field(label,value) {
      if (value === undefined || value === null || value === '') return;
      fields.append(element('dt',label),element('dd', String(value)));
    }
    field('Builds',facts.builds);
    field('Review rounds',facts.reviewRounds);
    if (facts.elapsedMs != null) field('Elapsed', Math.floor(facts.elapsedMs / 60000) + ' min ' + Math.floor(facts.elapsedMs / 1000 % 60) + ' sec');
    field('Checks',facts.checks);
    field('Unresolved',facts.unresolved);
    field('Priority',facts.priority);
    field('Labels',facts.labels?.join(', '));
    field('Estimated files',facts.estimate?.files);
    field('Estimated risk',facts.estimate?.risk);
    if (facts.plan) {
      field('Plan source',facts.plan.source);
      field('Revise',facts.plan.revise); field('Drop',facts.plan.drop); field('New',facts.plan.new);
    }
    if (facts.branch) {
      field('Branch',facts.branch);
      const control = button('Copy branch',()=>copy(control,facts.branch,'Copy branch'));
      fields.lastElementChild.append(' ',control);
    }
    if (facts.pr) {
      field('Pull request','#' + facts.pr.number + ' · ' + facts.pr.state);
      try {
        const url = new URL(facts.pr.url);
        if (url.protocol === 'https:' && !url.username && !url.password) {
          const cell=fields.lastElementChild;
          const link=element('a',cell.textContent); link.href=url.href; link.target='_blank'; link.rel='noopener noreferrer';
          cell.replaceChildren(link);
        }
      } catch { /* The recorded number and state are still available. */ }
    }
    if (facts.diff) field('Changed files',facts.diff.files + ' · +' + facts.diff.added + ' / −' + facts.diff.removed);
    if (facts.criteria) field('Criteria met',facts.criteria.met + ' of ' + facts.criteria.total);
    if (fields.childElementCount) disclosure.append(fields);
    if (facts.diff?.entries?.length) {
      const folders = new Map();
      for (const file of facts.diff.entries) {
        const slash = file.path.lastIndexOf('/');
        const folder = slash === -1 ? 'Repository root' : file.path.slice(0,slash);
        if (!folders.has(folder)) folders.set(folder,[]);
        folders.get(folder).push(file);
      }
      for (const [folder,files] of folders) {
        const group = element('ul');
        group.className='changed-files';
        group.setAttribute('aria-label','Changed files in ' + folder);
        disclosure.append(element('h3',folder),group);
        for (const file of files) {
          const name=file.path.slice(file.path.lastIndexOf('/')+1);
          const delta=file.added == null || file.removed == null ? 'Line counts unavailable' : '+' + file.added + ' / −' + file.removed;
          const caption=(file.previousPath ? file.previousPath + ' → ' : '') + name + ' · ' + delta;
          group.append(element('li',caption));
        }
      }
    }
    if (facts.criteria?.entries?.length) {
      const table = element('table'); table.className='criteria-table';
      const headings=table.createTHead().insertRow();
      for (const title of ['Criterion','Status']) {
        const heading=element('th',title); heading.scope='col'; headings.append(heading);
      }
      const body=table.createTBody();
      for (const entry of facts.criteria.entries) {
        const tr=body.insertRow(); tr.insertCell().textContent=[entry.id,entry.label].filter(Boolean).join(' · ');
        tr.insertCell().textContent={met:'Met',open:'Open',unknown:'Unknown'}[entry.status];
      }
      table.createCaption().textContent='Criteria';
      disclosure.append(table);
    }
  }
  function row(node, item) {
    const key = identity(item);
    node.dataset.row = key;
    node.dataset.focus = 'row:' + key;
    node.tabIndex = -1;
    const id = node.querySelector('.id');
    let tracker;
    try {
      const url = new URL(item.trackerUrl);
      if (url.protocol === 'https:' && !url.username && !url.password) tracker=url.href;
    } catch { /* A local issue can have no tracker. */ }
    const copyId = button(item.id,event=>{
      if (tracker && (event.metaKey || event.ctrlKey)) window.open(tracker,'_blank','noopener,noreferrer');
      else copy(copyId,item.id,item.id);
    });
    copyId.className = 'copy-id';
    copyId.dataset.focus = 'copy:' + key;
    copyId.setAttribute('aria-label','Copy ' + item.id + ' issue ID');
    copyId.title = tracker ? 'Copy issue ID. Ctrl or Command-click opens the tracker.' : 'Copy issue ID';
    id?.replaceChildren(copyId);
    const meta = node.querySelector('.meta');
    if (meta && item.since) {
      const stamp = new Date(item.since).toLocaleString(document.documentElement.lang,{dateStyle:'full',timeStyle:'long',hourCycle:'h23'});
      meta.title = stamp;
      meta.tabIndex = 0;
      meta.dataset.focus = 'time:' + key;
      meta.setAttribute('aria-label', meta.textContent + '. ' + stamp);
      const time = element('time', stamp);
      time.dateTime = item.since;
      time.className = 'exact-time';
      time.hidden = true;
      meta.append(time);
      meta.onfocus = meta.onmouseenter = () => { time.hidden = false; };
      meta.onblur = meta.onmouseleave = () => { time.hidden = !(meta.matches(':focus') || meta.matches(':hover')); };
    }
    const disclosure = element('details');
    disclosure.className = 'row-more';
    const summary = element('summary', 'Details');
    summary.setAttribute('aria-label', 'Details for ' + item.id);
    summary.dataset.focus = 'expand:' + key;
    disclosure.append(summary);
    if (tracker) {
      const link=element('a','Open ' + item.id + ' in tracker');
      link.href=tracker; link.target='_blank'; link.rel='noopener noreferrer';
      disclosure.append(link);
    }
    const content = item.details?.length ? item.details : [item.firstQuestion ?? item.step].filter(Boolean);
    for (const paragraph of content) disclosure.append(element('p', paragraph));
    if (item.facts) facts(disclosure,item.facts);
    if (!item.facts && !content.length) disclosure.append(element('p', 'No further details were recorded.'));

    if (item.status === 'waiting') {
      const asleep = snoozed[key] > Date.now();
      disclosure.append(button(asleep ? 'Bring back' : 'Later', () => {
        snoozed = read('later', snoozed);
        if (asleep) delete snoozed[key]; else snoozed[key] = midnight();
        save('later', snoozed);
        broughtBack = true;
        repeat();
        announce(asleep ? item.id + ' moved back to Waiting for you.' : item.id + ' moved below the other requests until tomorrow.');
      }));
      if (asleep) {
        const label = element('span', 'Later until tomorrow');
        label.className = 'later-label';
        node.querySelector('.details')?.append(label);
      }
    }
    disclosure.open = expanded.has(key);
    disclosure.ontoggle = () => {
      if (disclosure.open) expanded.add(key); else expanded.delete(key);
    };
    node.querySelector('.details')?.append(disclosure);
  }
  function dayCounts(overview) {
    return Object.fromEntries([overview.today, ...overview.days].map(day => [day.date, day.outcomes]));
  }
  function recordVisit(waiting, overview) {
    if (!overview) return;
    const snapshot = {time: Date.now(), keys:[...waiting], counts:dayCounts(overview)};
    if (initial && lastVisit && start - lastVisit.time > 30 * 60_000) {
      const fresh = [...waiting].filter(key => !lastVisit.keys.includes(key)).length;
      const enoughHistory = start - lastVisit.time < 7 * 86_400_000 && !overview.historyIncomplete;
      const outcomes = enoughHistory && Object.values(snapshot.counts).every(Number.isFinite) &&
        Object.values(lastVisit.counts).every(Number.isFinite)
        ? Object.entries(snapshot.counts).reduce((n,[day,count]) => n + Math.max(0, count - (lastVisit.counts[day] ?? 0)), 0) : 0;
      const message = [outcomes && (outcomes + ' reached outcome review'), fresh && (fresh + ' new waiting')].filter(Boolean);
      if (message.length) welcome.textContent = 'Since you were last here: ' + message.join(', ') + '.';
    }
    if (!document.hidden) save('visit', snapshot);
  }
  let alertsEnabled = read('alerts', true);
  async function notify(items) {
    if (!alertsEnabled || !('Notification' in window) || Notification.permission !== 'granted' || !navigator.locks) return;
    await navigator.locks.request(prefix + 'notifications', () => {
      const seen = read('notified', {});
      for (const item of items) {
        const key = identity(item);
        if (seen[key]) continue;
        try { new Notification('Waiting for you', {body:item.id + ': ' + item.title, tag:key}); }
        catch { continue; }
        seen[key] = Date.now();
      }
      for (const [key,ts] of Object.entries(seen)) if (Date.now()-ts > 7*86_400_000) delete seen[key];
      save('notified',seen);
    });
  }
  function render(items, draw, overview) {
    latest = items; paint = draw; lastOverview = overview;
    const waiting = items.filter(item => item.status === 'waiting');
    const keys = new Set(waiting.map(identity));
    if (!document.getElementById('queue-view')?.inert) document.title = (keys.size ? '(' + keys.size + ') ' : '') + 'Factory';
    if (previous) {
      const arrivals = waiting.filter(item => !previous.has(identity(item)));
      if (arrivals.length) {
        announce(arrivals.map(item => item.id).join(', ') + ' waiting for you.');
        void notify(arrivals);
      }
    }
    recordVisit(keys, overview);
    previous = keys;
    const navigating = document.querySelector('[data-row]:hover') || document.activeElement?.closest('[data-row]');
    const ranks = new Map(order.map((key,i) => [key,i]));
    const ranked = items.map(item => ({...item, ownerLater:snoozed[identity(item)] > Date.now()}));
    ranked.sort((a,b) => Number(a.ownerLater) - Number(b.ownerLater) ||
      (navigating && !broughtBack ? (ranks.get(identity(a)) ?? Infinity) - (ranks.get(identity(b)) ?? Infinity) : 0));
    order = ranked.map(identity);
    broughtBack = false;
    draw(ranked);
    if (initial) {
      initial = false;
      try { window.scrollTo(0, Number(sessionStorage.getItem(prefix + 'scroll')) || 0); } catch { /* optional */ }
    }
  }
  function bind() {
    const tools = document.getElementById('queue-tools');
    welcome = element('p'); welcome.className = 'since-visit'; tools.before(welcome);
    live = element('div'); live.className = 'sr-only'; live.setAttribute('role','status'); live.setAttribute('aria-live','polite'); tools.append(live);
    help = element('dialog');
    help.setAttribute('aria-label','Keyboard shortcuts');
    help.append(element('h2','Keyboard shortcuts'),element('p','Use J or Down to move to the next issue. K or Up moves back. G moves to the next project and Shift+G goes back. Enter opens the selected issue. S opens the selected issue’s Stop confirmation, when available. Tab moves between controls. Escape closes details or help.'),
      button('Close',()=>help.close()));
    if(document.getElementById('management-pane')?.dataset.available==='true')help.querySelector('p').append(' M opens or closes management.');
    const helpButton=button('?',()=>help.showModal());
    helpButton.setAttribute('aria-label','Keyboard shortcuts');
    helpButton.title='Keyboard shortcuts (?)';
    (document.getElementById('queue-help') ?? tools).append(helpButton);
    tools.append(help);
    const alerts = document.getElementById('queue-notifications');
    if (alerts && 'Notification' in window && navigator.locks) {
      function showAlerts() {
        const on = alertsEnabled && Notification.permission === 'granted';
        alerts.hidden = false;
        alerts.textContent = on ? 'Alerts on' : 'Alerts off';
        alerts.setAttribute('aria-pressed', String(on));
        alerts.title = Notification.permission === 'denied' ? 'Allow notifications in your browser’s site settings.'
          : on ? 'Turn off notifications for new waiting requests' : 'Notify me when a new request is waiting';
      }
      alerts.onclick = async () => {
        if (Notification.permission === 'denied') { document.getElementById('status').textContent = alerts.title; return; }
        try {
          if (Notification.permission === 'default') alertsEnabled = await Notification.requestPermission() === 'granted';
          else alertsEnabled = !alertsEnabled;
          save('alerts',alertsEnabled);
        } catch {
          document.getElementById('status').textContent = 'Could not change alerts. Check your browser’s notification settings.';
          return;
        }
        showAlerts();
        if (Notification.permission === 'denied') document.getElementById('status').textContent = alerts.title;
        announce(alerts.getAttribute('aria-pressed') === 'true' ? 'Alerts are on for new waiting requests.' : 'Alerts are off.');
      };
      window.addEventListener('focus', showAlerts);
      window.addEventListener('storage', event => {
        if (event.key === prefix + 'alerts') { alertsEnabled = read('alerts',true); showAlerts(); }
      });
      showAlerts();
    }
    for (const list of document.querySelectorAll('ul#waiting, ul#running, ul#done, ul#attention')) {
      const heading = list.closest('section')?.querySelector('h1,h2,h3');
      if (!heading) continue;
      const toggle=button('',()=>{set(!list.hidden);save('collapse:'+list.id,list.hidden);});
      toggle.className='collapse';
      toggle.setAttribute('aria-controls',list.id);
      function set(hidden) {
        list.hidden=hidden;
        toggle.setAttribute('aria-expanded',String(!hidden));
        indicator.textContent=hidden?'▸':'▾';
        toggle.setAttribute('aria-label',(hidden?'Show ':'Hide ')+name);
      }
      const name=heading.firstChild.textContent.trim();
      const indicator=element('span');
      indicator.setAttribute('aria-hidden','true');
      const label=element('span',name);
      const original=[...heading.childNodes];
      heading.replaceChildren(toggle);
      toggle.append(indicator,label,...original.slice(1));
      set(read('collapse:'+list.id,false));
    }
    window.addEventListener('storage',event=>{
      if (event.key===prefix+'later') {snoozed=read('later',{});broughtBack=true;repeat();}
    });
    window.addEventListener('pagehide',()=>{try{sessionStorage.setItem(prefix+'scroll',String(scrollY));}catch{/* optional */}});
    document.addEventListener('click',()=>{welcome.textContent='';});
    document.addEventListener('keydown',event=>{
      if(event.target.closest('#management-pane') || document.getElementById('queue-view')?.inert || document.getElementById('queue-view')?.hidden)return;
      if(event.ctrlKey || event.altKey || event.metaKey || event.target.closest('input,textarea,select,[contenteditable=true]')) return;
      welcome.textContent='';
      if(event.key==='?' && !help.open){event.preventDefault();help.showModal();return;}
      if(help.open)return;
      const selected=document.activeElement?.closest('[data-row]');
      if(event.key==='s' && selected) {
        const stop=[...selected.querySelectorAll('button')].find(control=>control.dataset.focus?.startsWith('stop:'));
        if(stop && !stop.disabled){event.preventDefault(); const detail=selected.querySelector('details'); if(detail)detail.open=true;stop.click();document.querySelector('button[data-focus="'+CSS.escape(stop.dataset.focus)+'"]')?.focus();}
        return;
      }
      if(event.key==='Escape'){const detail=selected?.querySelector('details[open]');if(detail){detail.open=false;detail.querySelector('summary').focus();}return;}
      if(event.key==='Enter' && selected===document.activeElement){
        event.preventDefault();
        (selected.querySelector('button[data-key]:not(:disabled)') ?? selected.querySelector('.title a') ?? selected.querySelector('summary'))?.click();
        return;
      }
      if (event.key === 'g' || event.key === 'G') {
        const groups = [...document.querySelectorAll('.project-group')].filter(group=>!group.closest('[hidden]'));
        if (!groups.length) return;
        event.preventDefault();
        const index = groups.indexOf(document.activeElement?.closest('.project-group'));
        const step = event.key === 'G' ? -1 : 1;
        const next = index < 0 ? (step > 0 ? 0 : groups.length-1) : (index+step+groups.length)%groups.length;
        groups[next].querySelector('h3 button')?.focus();
        return;
      }
      const down=['j','ArrowDown'].includes(event.key),up=['k','ArrowUp'].includes(event.key);
      if(!down&&!up)return;
      const rows=[...document.querySelectorAll('[data-row]')].filter(node=>!node.closest('[hidden]'));
      if(!rows.length)return;
      event.preventDefault();
      let current=rows.indexOf(selected);
      if (current < 0) {
        const group=document.activeElement?.closest('.project-group');
        if(group){const first=rows.findIndex(row=>group.compareDocumentPosition(row)&Node.DOCUMENT_POSITION_FOLLOWING);current=first<0?rows.length:first-(down?1:0);}
      }
      rows[Math.min(rows.length-1,Math.max(0,current<0?(down?0:rows.length-1):current+(down?1:-1)))].focus();
    });
  }
  return {bind,row,render};
})();
