import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createConversationSettings } from '../src/conversation-settings.js';
import { createBriefSessions } from '../src/brief-session.js';
import { createManagementSession } from '../src/management-session.js';

it('follows the configured settings file and saves overrides per conversation kind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'conversation-settings-'));
  const from = join(directory, 'personal.json');
  try {
    await writeFile(from, JSON.stringify({ model: 'claude-fable-5-2[1m]', effortLevel: 'xhigh', unrelated: 'private' }));
    const path = join(directory, 'overrides.json');
    const options = { path, from, models:[{id:'sonnet',label:'Sonnet'}] };
    const settings = createConversationSettings(options);
    const brief = (await createBriefSessions({ directory:join(directory,'sessions'), settings, load:async()=>({
      title:'Test',cwd:directory,artifactPath:join(directory,'brief.md'),initialArtifact:'Draft',instructions:'Brief role',questions:[],
    }), turn:async (input,emit)=>{
      emit({type:'execution',execution:{requestedModel:input.settings!.model,effort:input.settings!.effort,model:'served'}});
      emit({type:'text',text:'Done.'});
    }, finish:async()=>{} })('a'))!;
    const management = createManagementSession({directory:join(directory,'management'),settings,
      read:async()=>({sources:[]}),instructions:'Management role',turn:async()=>{}});
    expect((await brief.snapshot()).settings).toMatchObject({model:'claude-fable-5-2[1m]',effort:'xhigh',following:true});
    await brief.setSettings!({model:'sonnet',effort:'medium'});
    expect((await management.snapshot()).settings).toMatchObject({model:'claude-fable-5-2[1m]',effort:'xhigh',following:true});
    expect(createConversationSettings(options).read('brief')).toMatchObject({model:'sonnet',effort:'medium',following:false});
    await expect(brief.setSettings!({ model:'unknown', effort:'medium' })).rejects.toThrow(/model/);
    await brief.turn({requestId:'one',text:'Question'});
    await expect.poll(async()=>(await brief.snapshot()).status).toBe('idle');
    expect((await brief.snapshot()).messages.at(-1)?.execution).toEqual({
      requestedModel:'sonnet',effort:'medium',model:'served',
    });
    await writeFile(from, JSON.stringify({model:'opus',effortLevel:'low',unrelated:'private'}));
    await brief.setSettings!({inherit:true});
    expect((await brief.snapshot()).settings).toMatchObject({model:'opus',effort:'low',following:true});
    expect((await management.snapshot()).settings).toMatchObject({model:'opus',effort:'low',following:true});
    expect(await readFile(path,'utf8')).not.toContain('private');
  } finally { await rm(directory,{recursive:true,force:true}); }
});
