import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const levels = ['low','medium','high','xhigh','max'] as const;
export type ConversationEffort = (typeof levels)[number];
export type ConversationKind = 'brief' | 'outcome' | 'plan' | 'management';
export interface ConversationSelection { model: string; effort: ConversationEffort }
export interface ConversationSettingsView extends Partial<ConversationSelection> {
  following: boolean;
  models: readonly {id:string;label:string}[];
  efforts: readonly ConversationEffort[];
}
export type ConversationChoice = { inherit: true } | { model: string; effort: string };
export interface ConversationSettings {
  read(kind:ConversationKind): ConversationSettingsView;
  set(kind:ConversationKind, choice:ConversationChoice): ConversationSettingsView;
}
export interface ConversationSettingsOptions {
  path:string;
  from?:string;
  models?:readonly {id:string;label:string}[];
  efforts?:readonly ConversationEffort[];
}
function modelId(value:unknown): value is string {
  return typeof value === 'string' && /^[a-z\d][a-z\d._-]*(?:\[1m\])?$/i.test(value) && value.length <= 128;
}
function effortLevel(value:unknown): value is ConversationEffort {
  return (levels as readonly unknown[]).includes(value);
}
function saved(path:string):Partial<Record<ConversationKind,ConversationSelection>> {
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch(error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
}

/** Resolve a host-selected settings file and keep overrides for each kind of conversation. */
export function createConversationSettings({path,from,models=[],efforts=levels}:ConversationSettingsOptions):ConversationSettings {
  function read(kind:ConversationKind):ConversationSettingsView {
    let user:ConversationSelection | undefined;
    if (from) {
      const {model,effortLevel:effort} = JSON.parse(readFileSync(from,'utf8'));
      if(!modelId(model)||!effortLevel(effort)) throw Error('The configured conversation settings need a model and effortLevel.');
      user = {model,effort};
    }
    const override = saved(path)[kind];
    if (override && (!modelId(override.model) || !effortLevel(override.effort))) {
      throw Error('The saved conversation override needs a model and effort.');
    }
    const selected = override ?? user;
    const modelChoices = [...models];
    for (const id of [user?.model,selected?.model]) {
      if (id && !modelChoices.some(row=>row.id===id)) modelChoices.unshift({id,label:id});
    }
    return {
      ...selected, following: !override, models: modelChoices,
      efforts: [...new Set([...efforts,...(selected?.effort ? [selected.effort] : [])])],
    };
  }
  return {
    read,
    set(kind,choice) {
      const before = read(kind);
      const all = saved(path);
      if ('inherit' in choice) delete all[kind];
      else {
        if (!modelId(choice.model) || !before.models.some(row=>row.id===choice.model)) throw Error('Choose an available model.');
        if (!effortLevel(choice.effort) || !before.efforts.includes(choice.effort)) throw Error('Choose an available effort level.');
        all[kind] = { model:choice.model, effort:choice.effort };
      }
      mkdirSync(dirname(path),{recursive:true,mode:0o700});
      const temp = path + '.' + randomUUID();
      writeFileSync(temp,JSON.stringify(all)+'\n',{mode:0o600});
      renameSync(temp,path);
      return read(kind);
    },
  };
}
