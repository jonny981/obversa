import type { IncomingMessage, ServerResponse } from 'node:http';
import { conversationChoice, sessionInput, streamSession } from './brief-session-http.js';
import type { ManagementSession } from './management-session.js';

export async function serveManagement(req:IncomingMessage,res:ServerResponse,find:()=>Promise<ManagementSession>) {
  const path=new URL(req.url!,'http://localhost').pathname;
  const route=/^\/api\/management(?:\/(events|settings|turn|continue|edit|retry|interrupt|decision|raise-budget)|\/records\/([\w.~%-]+))?$/.exec(path);
  if(!route){res.writeHead(404).end();return;}
  const action=route[1], record=route[2];
  const input=await sessionInput(req,res,!action || action==='events');
  if(!input)return;
  const session=await find();
  if(action==='events')return streamSession(res,session);
  let result;
  if(record){
    result=await session.record(decodeURIComponent(record));
    if(!result){res.writeHead(404).end('This record is unavailable.');return;}
  }else if(!action)result=await session.snapshot();
  else if(action==='settings' && session.setSettings){
    const choice=conversationChoice(input);
    if(!choice){res.writeHead(400).end('Choose model and effort or follow the configured settings.');return;}
    result=await session.setSettings(choice);
  }
  else if(action==='turn' && typeof input.text==='string' && typeof input.requestId==='string')result=await session.turn({text:input.text,requestId:input.requestId});
  else if(action==='continue' && typeof input.requestId==='string')result=await session.continue({requestId:input.requestId});
  else if(action==='edit' && session.edit && typeof input.messageId==='string' && typeof input.requestId==='string' && typeof input.text==='string')
    result=await session.edit({messageId:input.messageId,requestId:input.requestId,text:input.text});
  else if(action==='retry' && session.retry && typeof input.messageId==='string' && typeof input.requestId==='string')
    result=await session.retry({messageId:input.messageId,requestId:input.requestId});
  else if(action==='interrupt')result=await session.interrupt();
  else if(action==='raise-budget' && typeof input.id==='string' && typeof input.revision==='string')result=await session.raiseBudget({id:input.id,revision:input.revision});
  else if(action==='decision' && typeof input.id==='string' && typeof input.revision==='string' && typeof input.accept==='boolean')result=await session.decide({id:input.id,revision:input.revision,accept:input.accept});
  else {res.writeHead(400).end('Invalid management session request.');return;}
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
}
