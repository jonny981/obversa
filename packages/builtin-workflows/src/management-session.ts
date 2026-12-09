import type { ConversationChoice, ConversationSettings } from './conversation-settings.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { authorizeFactoryAction, factoryRequest, type FactoryAction, type FactoryActionPresentation, type FactoryCommands } from './factory-permissions.js';
import { createBriefSessions, type BriefMessage, type BriefSessionSnapshot, type BriefTurn, type EditBriefMessage, type RetryBriefReply } from './brief-session.js';

export interface ManagementIssueCard { id: string; title: string; state: string }
export interface ManagementSource { id: string; title: string; text: string; sessionKey?: string; issue?: ManagementIssueCard }
type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'stale' | 'confirmed-preview' | 'uncertain';
interface Proposal {
  id: string; revision: string; messageId?: string; target: string; action: string; effect: string;
  status: ProposalStatus; preview?: boolean; answeredAt?: string; staleReason?: string;
  presentation?: FactoryActionPresentation & {heading: string; queueLabel: string; acceptLabel: string; rejectLabel: string; raiseBudgetLabel?: string; receipt?: string};
}
interface CitedIssue extends ManagementIssueCard {sourceRef:string;sessionKey?:string}
interface ManagementMessage extends BriefMessage {
  citations?: readonly {id:string;ref:string}[];
  issues?: readonly CitedIssue[];
}
export interface ManagementSnapshot extends Pick<BriefSessionSnapshot,'status'|'error'|'activity'|'settings'> {
  messages: readonly ManagementMessage[];
  sources: readonly {id:string;title:string}[];
  proposals: readonly Proposal[];
  pinnedSources: readonly string[];
  openSession?: {key:string;title:string;messageId:string;sourceRef:string;issue?:ManagementIssueCard};
}
export interface ManagementSession {
  snapshot():Promise<ManagementSnapshot>;
  setSettings?(choice:ConversationChoice):Promise<ManagementSnapshot>;
  subscribe(listener:(snapshot:ManagementSnapshot)=>void):()=>void;
  turn(input:{text:string;requestId:string}):Promise<ManagementSnapshot>;
  continue(input:{requestId:string}):Promise<ManagementSnapshot>;
  edit?(input:EditBriefMessage):Promise<ManagementSnapshot>;
  retry?(input:RetryBriefReply):Promise<ManagementSnapshot>;
  interrupt():Promise<ManagementSnapshot>;
  record(id:string):Promise<ManagementSource|undefined>;
  raiseBudget(input:{id:string;revision:string}):Promise<ManagementSnapshot>;
  decide(input:{id:string;revision:string;accept:boolean}):Promise<ManagementSnapshot>;
}
interface Receipt { status: ProposalStatus; decidedAt: string; staleReason?: string; sourceId: string; revision: string }
interface SavedCommand { action: FactoryAction; explanation?: string; status: ProposalStatus; notified?: boolean; answeredAt?: string; staleReason?: string }
interface Journal { commands?: Record<string, SavedCommand>; completed?: string[]; turns: Record<string, ManagementSource[]>; decisions: Record<string, Receipt> }
interface Options { directory: string; settings?:ConversationSettings; instructions: string; commands?: FactoryCommands; read(): Promise<{sources: readonly ManagementSource[]}>; turn: BriefTurn }
const verbs: Record<string, {label:string;effect:string}> = {
  pin: {label:'Pin record',effect:'Keep this record in the conversation.'},
  prepare: {label:'Prepare issue',effect:'Research the issue and draft its brief.'},
  start: {label:'Start build',effect:'Give this work to a factory worker.'},
  retry: {label:'Retry build',effect:'Resume the saved work on a factory worker.'},
  budget: {label:'Change budget',effect:'Change the limit on this work.'},
  tracker: {label:'Write to tracker',effect:'Update the corresponding tracker item.'},
  'pr-edit': {label:'Edit pull request description',effect:'Update the saved pull request description.'},
  spend: {label:'Approve token spend',effect:'Approve the named token estimate.'},
  publish: {label:'Publish pull request',effect:'Publish the reviewed change as a pull request.'},
  push: {label:'Push branch',effect:'Send local commits to the remote branch.'},
  merge: {label:'Merge change',effect:'Merge the selected change into its target branch.'},
  stop: {label:'Stop work',effect:'Stop the worker on this item.'},
  delete: {label:'Delete item',effect:'Remove the selected item.'},
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const directive = /^\[\[(open-session|propose)(?::([a-z]+))?:([\w.-]+)\]\]$/;
const ref = (messageId: string, id: string) => messageId + '~' + id;

export function createManagementSession(options:Options):ManagementSession {
  const protocol = readFileSync(new URL('../assets/management/agent.md',import.meta.url),'utf8');
  const {directory} = options;
  const file = join(directory,'management-records.json');
  function journal():Journal {
    try {return JSON.parse(readFileSync(file,'utf8')) as Journal;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return {turns:{},decisions:{}};}
  }
  function save(data:Journal) {
    mkdirSync(directory,{recursive:true,mode:0o700});
    const tmp=file+'.'+randomUUID();
    writeFileSync(tmp,JSON.stringify(data),{mode:0o600});renameSync(tmp,file);
  }
  function saveCommand(messageId: string, command: SavedCommand) {
    const data = journal();
    (data.commands ??= {})[messageId] = command;
    save(data);
  }
  const actionReceipt = (action: FactoryAction) => digest([action.request, action.revision]);
  const settling = new Set<string>();
  async function settleCommand(key: string, command: SavedCommand | undefined) {
    const settled = options.commands?.settled;
    if (!settled || !command || command.notified || settling.has(key) ||
      command.status !== 'applied' && command.status !== 'rejected') return;
    settling.add(key);
    try {
      await settled(command.action, command.status, actionReceipt(command.action));
      saveCommand(key, { ...command, notified: true });
    } catch { /* The still-pending workflow request can retry this acknowledgement. */ }
    finally { settling.delete(key); }
  }
  async function recheckCommand(command: SavedCommand, confirmed: boolean) {
    const fresh=await options.commands?.resolve(command.action.request,'execute');
    const original=command.action;
    if (!fresh) return {reason:'The saved target is no longer available.'} as const;
    if (!isDeepStrictEqual(fresh.request,original.request)) return {reason:'The saved request now points to a different action.'} as const;
    if (fresh.review?.candidate!==original.review?.candidate) return {reason:'The pull request head changed after this proposal.'} as const;
    const policy=authorizeFactoryAction(fresh,confirmed);
    if (policy.status==='deny') return {reason:policy.reason} as const;
    if (fresh.revision!==original.revision) return {reason:'The saved revision changed after this proposal.'} as const;
    if (!isDeepStrictEqual(fresh.spend,original.spend)) return {reason:'The token estimate or budget changed after this proposal.'} as const;
    if (!isDeepStrictEqual(fresh,original)) return {reason:'The saved action details changed after this proposal.'} as const;
    return {fresh,policy} as const;
  }
  async function executeCommand(messageId: string, command: SavedCommand, confirmed: boolean) {
    const checked=await recheckCommand(command,confirmed);
    if (!checked.fresh || checked.policy.status!=='allow') {
      saveCommand(messageId,{...command,status:'stale',staleReason:checked.reason ?? 'This action now needs your agreement.'});
      return;
    }
    const fresh=checked.fresh;
    // A different tab or process must not dispatch the same action on the same saved revision.
    const receiptId=actionReceipt(fresh);
    const receipts=join(directory,'command-receipts');
    mkdirSync(receipts,{recursive:true,mode:0o700});
    const receipt=join(receipts,receiptId);
    try { writeFileSync(receipt,'uncertain',{flag:'wx',mode:0o600}); }
    catch(error){
      if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
      saveCommand(messageId,{...command,status:readFileSync(receipt,'utf8')==='applied'?'applied':'uncertain'});
      return;
    }
    saveCommand(messageId, { ...command, status: 'uncertain' });
    try {
      await options.commands!.execute(fresh, receiptId, confirmed ? 'owner' : 'automatic');
    } catch {
      return;
    }
    const complete=receipt+'.complete';
    writeFileSync(complete,'applied',{mode:0o600});
    renameSync(complete,receipt);
    saveCommand(messageId, { ...command, status: 'applied' });
  }
  async function runOwnerCommand(text: string, messageId: string, emit: Parameters<BriefTurn>[1]) {
    const request = factoryRequest(text);
    if (!request || !options.commands) return false;
    if (journal().commands?.[messageId]) {
      emit({ type: 'text', text: 'Review the recorded result before trying this command again.' });
      return true;
    }
    const action = await options.commands.resolve(request,'execute');
    if (!action || !isDeepStrictEqual(action.request, request)) {
      emit({ type: 'text', text: 'The factory could not verify that command for this target.' });
      return true;
    }
    const decision = authorizeFactoryAction(action);
    if (decision.status === 'deny') {
      emit({ type: 'text', text: decision.reason });
      return true;
    }
    const command: SavedCommand = { action, status: 'pending' };
    if (decision.status === 'ask') {
      command.explanation = decision.reason;
      saveCommand(messageId, command);
      emit({ type: 'text', text: 'Review the target and effect before deciding.' });
    } else {
      await executeCommand(messageId, command, false);
      emit({ type: 'text', text: 'The factory recorded the result below.' });
    }
    return true;
  }
  async function sources() {
    const {sources:rows}=await options.read();
    const ids=new Set<string>();
    for(const row of rows){
      if(!/^[\w.-]+$/.test(row.id)||ids.has(row.id))throw Error('Factory record IDs must be distinct and safe for links.');
      ids.add(row.id);
    }
    return [...rows];
  }
  const find=createBriefSessions({directory,settings:options.settings,settingsKind:'management',load:async()=>({title:'Factory management',cwd:directory,
    artifactPath:join(directory,'management-no-document'),questions:[],instructions:options.instructions}),
    canReplay(messages) {
      const saved = journal();
      return !messages.some(message => saved.commands?.[message.id] ||
        saved.completed?.includes(message.id) && message.text.split('\n').some(line => directive.exec(line.trim())?.[1] === 'propose'));
    },
    async turn(input,emit,signal){
      const base=await session();
      const messages=(await base.snapshot()).messages;
      const reply=messages.at(-1);
      if(reply?.role!=='assistant')throw Error('No management turn is active.');
      if (!input.operation && await runOwnerCommand(input.text, reply.id, emit)) return;
      if (input.operation && options.commands && factoryRequest(input.text)) {
        emit({ type: 'text', text: 'Send this as a new message to request a factory action.' });
        return;
      }
      emit({type:'activity', text:'Reading factory records'});
      const captured=await sources();
      signal.throwIfAborted();
      const j=journal();j.turns[reply.id]=captured;save(j);
      const localTime=new Intl.DateTimeFormat(undefined,{dateStyle:'full',timeStyle:'long'}).format(new Date());
      await options.turn({...input,artifactPath:'',instructions:[input.instructions,protocol,'Owner local time: '+localTime,'Factory records',JSON.stringify(captured)].join('\n\n')},emit,signal);
      if(!signal.aborted && input.operation !== 'edit' && input.operation !== 'retry'){ const latest=journal();(latest.completed??=[]).push(reply.id);save(latest); }
    },
    async finish(){throw Error('A management conversation has no workflow decision.');}
  });
  async function session(){return (await find('factory-management'))!;}
  let pendingCommands=new Map<string,SavedCommand>();
  async function refreshPending() {
    const commands=options.commands;
    const found=new Map<string,SavedCommand>();
    if(commands?.pending) for(const request of await commands.pending()){
      const action=await commands.resolve(request,'display');
      if(!action || !isDeepStrictEqual(action.request,request))continue;
      const key='workflow:'+actionReceipt(action);
      const saved=journal().commands?.[key];
      if(saved) await settleCommand(key,saved);
      const decision=authorizeFactoryAction(action);
      if(decision.status==='ask')found.set(key,{action,status:'pending',explanation:decision.reason});
    }
    for(const [key, previous] of pendingCommands){
      if(found.has(key) || journal().commands?.[key]) continue;
      const current=[...found.values()].find(next=>isDeepStrictEqual(next.action.request,previous.action.request));
      const staleReason=current && current.action.review?.candidate!==previous.action.review?.candidate
        ? 'The pull request head changed after this proposal.'
        : current?'The saved revision changed after this proposal.':'The workflow no longer has this decision waiting.';
      saveCommand(key,{...previous,status:'stale',staleReason});
    }
    pendingCommands=found;
  }
  function commandCard(key: string, command: SavedCommand, messageId?: string):Proposal {
    const {action,status,explanation,answeredAt,staleReason}=command;
    const {request,spend}=action;
    const {kind,target,tokens}=request;
    const host=action.presentation;
    const issue=host?.issue;
    const pr=host?.pullRequest;
    const raised=key.startsWith('budget:');
    const label=kind==='merge'?'Merge':kind==='budget'?(raised?'Raise budget':'Change budget'):kind==='delete'?'Delete':kind==='retry'?'Retry':kind==='prepare'?'Prepare':kind==='spend'?'Spend':'Start';
    const over=!!spend && ['start','retry','prepare','spend'].includes(kind) && !!explanation;
    const number=(value:number)=>value.toLocaleString();
    const heading=kind==='merge' && pr?'Merge pull request #'+pr.number+' into '+pr.base+'?':
      kind==='budget'?(raised?'Raise':'Change')+' the '+(request.budgetScope==='day'?'daily ':'')+'budget for '+target+' to '+number(tokens!)+' tokens?':
      over?label+' '+target+' over its budget?':verbs[kind]!.label+' for '+target+'?';
    const queueLabel=kind==='merge' && pr?'Merge #'+pr.number:
      kind==='budget'?(raised?'Raise':'Change')+(request.budgetScope==='day'?' daily':'')+' budget':
      over?label+' over budget':verbs[kind]!.label;
    const effect=host?.effect ?? (over && spend?
      'This is expected to use about '+number(spend.estimated)+' tokens'+
      (spend.runLimit===undefined?'':'. The run has a limit of '+number(spend.runLimit)+' tokens')+
      (spend.dayLimit===undefined?'':'. The daily limit is '+number(spend.dayLimit)+' tokens')+'.':action.effect);
    const receipt=status==='rejected'?(kind==='merge'?'Not merged':kind==='budget'?'Budget unchanged':'Not now'):
      status==='applied'?(kind==='merge' && pr?(answeredAt?'You agreed to merge #':'Merged #')+pr.number:kind==='budget'?(raised?'Budget raised':'Budget changed'):'Applied'):undefined;
    const commit=host?.commit ?? action.review?.candidate;
    return {id:digest([key,request]),revision:digest(action),...(messageId&&{messageId}),target:action.target,action:verbs[kind]!.label,
      effect,status,...(answeredAt&&{answeredAt}),...(staleReason&&{staleReason}),presentation:{
        ...host,issue,pullRequest:pr,heading,queueLabel,acceptLabel:over?label+' anyway':label,rejectLabel:'Not now',effect,
        commit:commit && /^[a-f0-9]{40,64}$/i.test(commit)?commit:undefined,receipt,
        ...(status==='pending' && over && offeredBudget(action) && {raiseBudgetLabel:'Raise the budget'}),
      }};
  }
  function offeredBudget(action: FactoryAction) {
    const request=action.presentation?.raiseBudget;
    const spend=action.spend;
    if(request?.kind!=='budget' || !Number.isSafeInteger(request.tokens) || !spend) return;
    const daily=request.budgetScope==='day';
    const limit=daily?spend.dayLimit:spend.runLimit;
    const projected=(daily?spend.dayUsed:spend.runUsed)+spend.estimated;
    if(limit!==undefined && projected>limit && request.tokens!>=projected) return request;
  }
  function project(raw:BriefSessionSnapshot):ManagementSnapshot {
    const j=journal();
    const proposals:Proposal[]=[];
    for(const key of new Set([...pendingCommands.keys(),...Object.keys(j.commands??{}).filter(key=>key.startsWith('workflow:')||key.startsWith('budget:'))])){
      proposals.push(commandCard(key,j.commands?.[key]??pendingCommands.get(key)!));
    }
    const listed=new Map<string,{id:string;title:string}>();
    let openSession:ManagementSnapshot['openSession'];
    const messages=raw.messages.map(message=>{
      if(message.role!=='assistant') return message;
      const command=j.commands?.[message.id];
      if(command){
        proposals.push(commandCard(message.id,command,message.id));
      }
      const captured=j.turns[message.id]??[];
      const records=new Map(captured.map(s=>[s.id,s]));
      const visible:string[]=[];
      for(const line of message.text.split('\n')){
        const match=directive.exec(line.trim());
        if(!match){visible.push(line);continue;}
        const record=records.get(match[3]!);
        if(!record || !j.completed?.includes(message.id))continue;
        if(match[1]==='open-session' && !match[2] && record.sessionKey){
          openSession={issue:record.issue,key:record.sessionKey,title:record.title,messageId:message.id,sourceRef:ref(message.id,record.id)};continue;
        }
        const verb=match[2];
        if(match[1]!=='propose'||!verb||!Object.hasOwn(verbs,verb))continue;
        const id=digest([message.id,verb,record.id]);
        if(proposals.some(p=>p.id===id))continue;
        const revision=digest([verb,record]);
        const saved=j.decisions[id];
        const status=saved?.status??'pending';
        proposals.push({id,revision,messageId:message.id,answeredAt:saved?.decidedAt,staleReason:saved?.staleReason,target:verb!=='pin' && record.issue ? record.issue.id+': '+record.issue.title : record.title,action:verbs[verb]!.label,
          effect:verb==='pin'?verbs[verb]!.effect:'Preview: '+verbs[verb]!.effect+' Confirming saves your answer only.',status,...(verb!=='pin'&&{preview:true})});
      }
      for (const record of captured) listed.set(record.id,{id:record.id,title:record.title});
      const citations=Array.from(visible.join('\n').matchAll(/\[record:([\w.-]+)\]/g),m=>m[1]!)
        .filter(id=>records.has(id)).map(id=>({id,ref:ref(message.id,id)}));
      const text=visible.join('\n').trimEnd();
      const named=new Set(text.match(/\b[A-Z][A-Z0-9]*-[1-9]\d*\b/gi)?.map(id=>id.toUpperCase()));
      const cited=new Set(citations.map(c=>c.id));
      const issues=new Map<string,CitedIssue>();
      for(const record of captured){
        const issue=record.issue;
        if(!issue || (!named.has(issue.id.toUpperCase()) && !cited.has(record.id)))continue;
        if(!issues.has(issue.id) || record.sessionKey)issues.set(issue.id,{...issue,sourceRef:ref(message.id,record.id),sessionKey:record.sessionKey});
      }
      return {...message,text,citations,issues:[...issues.values()]};
    });
    const pinnedSources=[...new Set(Object.values(j.decisions).filter(r=>r.status==='applied').map(r=>r.sourceId))];
    return {status:raw.status,settings:raw.settings,activity:raw.activity,error:raw.error,messages,sources:[...listed.values()],proposals,pinnedSources,openSession};
  }
  const listeners=new Set<(view:ManagementSnapshot)=>void>();
  function proposalKey(card: Proposal) {
    return card.messageId ?? [...new Set([...pendingCommands.keys(),...Object.keys(journal().commands??{})])].find(key=>{
      const saved=journal().commands?.[key] ?? pendingCommands.get(key);
      return saved && digest([key,saved.action.request])===card.id;
    });
  }
  function notify(view: ManagementSnapshot) {
    for(const listener of listeners)listener(view);
    return view;
  }
  let serial=Promise.resolve();
  return {
    async snapshot(){await refreshPending();return project(await (await session()).snapshot());},
    ...(options.settings && { async setSettings(choice:ConversationChoice){return project(await (await session()).setSettings!(choice));} }),
    subscribe(listener:(view:ManagementSnapshot)=>void){
      listeners.add(listener);
      let cancelled=false,off:(()=>void)|undefined,last='';
      const send=(view:ManagementSnapshot)=>{
        const signature=JSON.stringify(view);
        if(!cancelled && signature!==last){last=signature;listener(view);}
      };
      void session().then(s=>{if(!cancelled)off=s.subscribe(raw=>send(project(raw)));});
      const timer=options.commands?.pending && setInterval(()=>{
        void refreshPending().then(async()=>send(project(await (await session()).snapshot()))).catch(()=>{});
      },2000);
      timer?.unref();
      return ()=>{cancelled=true;listeners.delete(listener);off?.();if(timer)clearInterval(timer);};
    },
    async turn(input:{text:string;requestId:string}) {return project(await (await session()).turn(input));},
    async continue(input:{requestId:string}){return project(await (await session()).continue(input));},
    async edit(input:EditBriefMessage){return project(await (await session()).edit!(input));},
    async retry(input:RetryBriefReply){return project(await (await session()).retry!(input));},
    async interrupt(){return project(await (await session()).interrupt());},
    async record(id:string){
      const j=journal(), split=id.indexOf('~');
      const captured=split<0?Object.values(j.turns).reverse().flat():j.turns[id.slice(0,split)]??[];
      const record=captured.find(r=>r.id===(split<0?id:id.slice(split+1)));
      if(!record)return;
      // Navigation resolves a fresh queue key. The displayed evidence stays as it was at reply time.
      const latest=record.sessionKey?(await sources()).find(r=>r.id===record.id):undefined;
      return {...record,issue:record.issue??latest?.issue,sessionKey:latest?.sessionKey===record.sessionKey?record.sessionKey:undefined};
    },
    raiseBudget(input:{id:string;revision:string}):Promise<ManagementSnapshot>{
      const run=serial.then(async()=>{
        await refreshPending();
        const raw=await (await session()).snapshot();
        const card=project(raw).proposals.find(proposal=>proposal.id===input.id);
        if(!card || card.revision!==input.revision || card.status!=='pending' || !card.presentation?.raiseBudgetLabel)
          throw Error('This budget option changed. Read the latest proposal.');
        const key=proposalKey(card);
        const original=key && (journal().commands?.[key] ?? pendingCommands.get(key));
        if(!original)throw Error('The factory could not verify the saved spend proposal.');
        const checked=await recheckCommand(original,false);
        const request=checked.fresh && offeredBudget(checked.fresh);
        const budget=request && await options.commands?.resolve(request,'execute');
        if(!budget || !isDeepStrictEqual(budget.request,request) || authorizeFactoryAction(budget).status!=='ask')
          throw Error('The factory could not verify a separate budget change.');
        const budgetKey='budget:'+digest([card.id,actionReceipt(budget)]);
        if(!journal().commands?.[budgetKey])saveCommand(budgetKey,{action:budget,status:'pending'});
        return notify(project(await (await session()).snapshot()));
      });
      serial=run.then(()=>{},()=>{});return run;
    },
    decide(input:{id:string;revision:string;accept:boolean}):Promise<ManagementSnapshot>{
      const run=serial.then(async()=>{
        await refreshPending();
        const raw=await (await session()).snapshot();
        const view=project(raw), card=view.proposals.find(p=>p.id===input.id);
        if(!card||card.revision!==input.revision)throw Error('This proposal changed. Read the latest proposal.');
        if(card.status!=='pending')return view;
        const j=journal();
        const key=proposalKey(card);
        const command=key ? j.commands?.[key] ?? pendingCommands.get(key) : undefined;
        if(key && command && digest([key,command.action.request])===card.id){
          const answered={...command,answeredAt:new Date().toISOString()};
          if(input.accept) await executeCommand(key,answered,true);
          else saveCommand(key,{...answered,status:'rejected'});
          if(key.startsWith('workflow:')) await settleCommand(key,journal().commands?.[key]);
          const next=project(await (await session()).snapshot());
          for(const listener of listeners)listener(next);
          return next;
        }
        if(!card.messageId)throw Error('The workflow no longer has this proposal pending.');
        const captured=j.turns[card.messageId]!;
        const verb=Object.keys(verbs).find(v=>verbs[v]!.label===card.action)!;
        const source=captured.find(r=>digest([card.messageId,verb,r.id])===card.id)!;
        let status:ProposalStatus='rejected';
        if(input.accept){
          const current=(await sources()).find(s=>s.id===source.id);
          status=!current||digest([verb,current])!==card.revision?'stale':verb==='pin'?'applied':'confirmed-preview';
        }
        const latest=journal();
        latest.decisions[card.id]={status,revision:card.revision,sourceId:source.id,decidedAt:new Date().toISOString(),...(status==='stale'&&{staleReason:'The factory record changed after this proposal.'})};save(latest);
        const next=project(await (await session()).snapshot());
        for(const listener of listeners)listener(next);
        return next;
      });
      serial=run.then(()=>{},()=>{});return run;
    }
  };
}
