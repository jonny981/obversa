// Shared by issue sessions and the factory conversation. All text is inserted as DOM text.
window.sessionChat=(()=>{
  function node(tag,text){const element=document.createElement(tag);element.textContent=text;return element;}
  function message(msg,assistant){
    const article=node('article','');article.dataset.id=msg.id;article.dataset.role=msg.role;
    const body=node('div','');body.className='message-body';
    article.setAttribute('aria-label',msg.role==='owner'?'You said':assistant+' said');article.append(body);
    return article;
  }
  function write(body,msg,cite){
    body.replaceChildren();
    if(msg.role==='owner'){body.append(node('p',msg.text));return;}
    if(msg.builderContext==='session')body.append(node('p','From the builder’s conversation.'));
    if(msg.builderContext==='summary')body.append(node('p','Continuing from the builder’s saved summary.'));
    let list,paragraph,code;
    function inline(parent,line){
      const tokens=/\[record:([^\]\n]+)\]|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`/g;
      let end=0;
      for(const match of line.matchAll(tokens)){
        parent.append(line.slice(end,match.index));
        const [raw,id,bold,emphasis,mono]=match;
        const reference=id && cite?.(id);
        const previous=parent.lastChild;
        const tail=reference && previous?.nodeType===Node.TEXT_NODE && /[^\s]+[ \t]*$/.exec(previous.textContent);
        if(tail){
          previous.textContent=previous.textContent.slice(0,tail.index);
          const together=node('span',tail[0]);together.className='cited-word';together.append(reference);parent.append(together);
        }else parent.append(id?(reference || raw):node(bold?'strong':emphasis?'em':'code',bold || emphasis || mono));
        end=match.index+raw.length;
      }
      parent.append(line.slice(end));
    }
    const lines=msg.text.split('\n');
    for(let index=0;index<lines.length;index++){
      const line=lines[index];
      const next=lines[index+1] || '';
      if(!code && line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(next)){
        const cells=row=>row.trim().replace(/^\||\|$/g,'').split('|').map(value=>value.trim());
        const table=node('table',''),head=table.createTHead().insertRow(),rows=table.createTBody();
        for(const text of cells(line)){const th=node('th','');th.scope='col';inline(th,text);head.append(th);}
        index++;while(lines[index+1]?.includes('|')){const row=rows.insertRow();for(const text of cells(lines[++index]))inline(row.insertCell(),text);}
        const scroll=node('div','');scroll.className='chat-table';scroll.append(table);body.append(scroll);paragraph=undefined;list=undefined;continue;
      }
      if(/^\s*```/.test(line)){
        if(code)code=undefined;
        else{
          const block=node('div','');block.className='chat-code';const bar=node('div',''),pre=node('pre','');code=node('code','');
          const copy=node('button','Copy code');copy.type='button';const source=code;copy.onclick=()=>copyText(copy,source.textContent);
          bar.append(node('span',line.trim().slice(3).trim()||'Code'),copy);pre.append(code);block.append(bar,pre);body.append(block);
        }
        paragraph=undefined;list=undefined;continue;
      }
      if(code){code.append((code.childNodes.length?'\n':'')+line);continue;}
      if(!line.trim()){paragraph=undefined;list=undefined;continue;}
      const item=/^\s*([-*]|\d+\.)\s+(.+)/.exec(line);
      if(item){
        const tag=/^\d/.test(item[1])?'ol':'ul';
        if(list?.localName!==tag){list=node(tag,'');body.append(list);}
        const li=node('li','');inline(li,item[2]);list.append(li);paragraph=undefined;continue;
      }
      list=undefined;
      const heading=/^(#{1,6})\s+(.+)/.exec(line);
      if(heading){const h=node('h'+Math.min(6,heading[1].length+2),'');inline(h,heading[2]);body.append(h);paragraph=undefined;continue;}
      if(!paragraph){paragraph=node('p','');body.append(paragraph);}else paragraph.append('\n');
      inline(paragraph,line);
    }
  }
  async function copyText(control,text){
    try{await navigator.clipboard.writeText(text);control.textContent='Copied';}
    catch{control.textContent='Select text to copy';}
  }
  function actions(article,msg,options){
    let controls=article.querySelector('.turn-actions');
    const signature=JSON.stringify([options.edit,options.retry,msg.steps,msg.role==='owner'?msg.text:null]);
    if(controls?.dataset.signature===signature)return;
    controls?.remove();article.querySelector('.turn-steps')?.remove();article.querySelector('.turn-editor')?.remove();
    if(msg.steps?.length){
      const steps=node('div','');steps.className='turn-steps';
      for(const step of msg.steps){const detail=node('details','');detail.append(node('summary',step.label),node('p',step.detail||step.label));steps.append(detail);}
      article.append(steps);
    }
    controls=node('div','');controls.className='turn-actions';controls.dataset.signature=signature;
    function add(label,handler){const b=node('button',label);b.type='button';b.onclick=()=>handler(b);controls.append(b);}
    if(msg.role==='assistant'){add('Copy',b=>copyText(b,article.querySelector('.message-body')?.innerText||''));if(options.retry)add('Retry',()=>options.onRetry());}
    if(options.edit)add('Edit',()=>{
      if(article.querySelector('.turn-editor'))return;
      const form=node('form',''),input=node('textarea',''),save=node('button','Send edit'),cancel=node('button','Cancel');form.className='turn-editor';
      input.value=msg.text;input.rows=3;input.setAttribute('aria-label','Edit your message');save.type='submit';cancel.type='button';
      cancel.onclick=()=>{form.remove();controls.querySelector('button')?.focus();};form.onsubmit=e=>{e.preventDefault();if(input.value.trim())options.onEdit(input.value);};
      form.append(input,save,cancel);article.append(form);input.focus();
    });
    article.append(controls);
  }
  function composer(form,ids,label){
    form.classList.add('session-composer');
    const caption=node('label',label),row=node('div',''),input=node('textarea','');
    input.id=ids.input;input.rows=1;caption.htmlFor=input.id;caption.className='visually-hidden';input.placeholder='Reply to the agent';
    const send=node('button','↑');send.id=ids.send;send.setAttribute('aria-label','Send');
    const stop=node('button','■');stop.setAttribute('aria-label','Stop reply');stop.title='Stop reply';stop.type='button';stop.id=ids.stop;stop.hidden=true;
    row.append(input,send,stop);form.replaceChildren(caption,row);
    function resize(){input.style.height='auto';input.style.height=Math.min(168,input.scrollHeight+2)+'px';}
    input.addEventListener('input',resize);
    input.onkeydown=event=>{if(event.key==='Enter' && !event.shiftKey && !event.isComposing){event.preventDefault();form.requestSubmit();}};
    return {input,resize};
  }
  function settings(save) {
    const panel=node('details',''), summary=node('summary',''), form=node('form','');
    panel.className='conversation-settings';panel.hidden=true;panel.append(summary,form);
    const model=node('select',''),effort=node('select','');
    for(const [label,select] of [['Model',model],['Effort',effort]]){
      const field=node('label',label);select.required=true;field.append(select);form.append(field);
    }
    const apply=node('button','Save'),inherit=node('button','Use personal settings');
    apply.type='submit';inherit.type='button';form.append(apply,inherit);
    form.onsubmit=event=>{event.preventDefault();save({model:model.value,effort:effort.value});};
    inherit.onclick=()=>save({inherit:true});
    function displayModel({id,label}){
      const match=label===id && /^claude-([a-z]+)-(\d+)-(\d+)(\[1m\])?$/i.exec(id);
      return match ? match[1][0].toUpperCase()+match[1].slice(1)+' '+match[2]+'.'+match[3]+(match[4]?' (1M)':'') : label;
    }
    let last;
    function update(value,disabled){
      panel.hidden=!value || (!value.model && !value.models.length);
      if(panel.hidden)return;
      const signature=JSON.stringify(value);
      if(signature!==last){
        last=signature;
        model.replaceChildren(new Option('Choose a model',''),...value.models.map(item=>new Option(displayModel(item),item.id)));
        effort.replaceChildren(new Option('Choose effort',''),...value.efforts.map(item=>new Option(item,item)));
        model.value=value.model || '';effort.value=value.effort || '';
        const name=model.selectedOptions[0]?.value ? model.selectedOptions[0].text : value.model;
        summary.textContent=[name,value.effort].filter(Boolean).join(', ') || 'Personal settings';
        summary.title='Change model and effort';inherit.hidden=value.following;
      }
      model.disabled=effort.disabled=apply.disabled=inherit.disabled=disabled;
    }
    return {panel,update};
  }
  return {message,write,composer,actions,settings};
})();
