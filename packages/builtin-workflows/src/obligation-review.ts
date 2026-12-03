import type { JobContext } from '@obversa/runtime';

type Search = {path:string; literal:string};
type Part = {
  id:string; description:string;
  /** The part applies when this literal occurs in the specified checked file or directory. */
  when?:Search;
  /** Each entry must occur in the supporting evidence. */
  names?:readonly string[];
};
export type ObligationProofPart = Part & (
  | {kind:'source'|'test'; paths:readonly string[]}
  | {kind:'report'}
  | ({kind:'absence'} & Search)
);

interface Obligation { id: string; text: string; parts?: readonly ObligationProofPart[] }
type Evidence = Readonly<Record<string, readonly string[]>>;
interface ReviewSource { ticket: string; brief: string; projectRules: string }
export interface CheckReceipt { command: string; status: 'pass' | 'fail'; output: string }
/** A host receipt for the exact Git tree opened in the browser. */
export type BrowserProof =
  | {
      readonly tree: string;
      /** Verified means the observed flow met the brief. A defect sends an observed mismatch to the builder. */
      readonly status: 'verified' | 'defect';
      readonly observations: readonly string[];
      /** Paths to screenshots saved with the ticket. */
      readonly screenshots: readonly string[];
    }
  | {
      readonly tree: string;
      /** The host could not complete the check. The owner receives the reason and any partial evidence. */
      readonly status: 'unavailable';
      readonly reason: string;
      readonly observations?: readonly string[];
      readonly screenshots?: readonly string[];
    };

export interface ObligationReview {
  readonly expectedCriteria?: number;
  readonly reportCorrectionPrompt?:string;
  checkBuilderReport?(report:string, obligations:readonly Obligation[]):readonly {id:string;reason:string}[];
  doneList(input: ReviewSource, ctx: JobContext): Promise<readonly Obligation[]>;
  assess(input: ReviewSource & {
    builderReport: string; firstBuilderReport: string;
    tree: string; firstTree: string; diff: string; phase: 'discovery' | 'repair';
    obligations: readonly Obligation[]; findings: readonly string[]; open: Evidence; evidence: Evidence;
    checks: readonly CheckReceipt[]; firstChecks: readonly CheckReceipt[];
  }, ctx: JobContext): Promise<{
    examined?:readonly string[];
    defects: readonly { id: string; evidence: string }[];
    notes: readonly string[];
    evidence?: Evidence;
    missingEvidence?: readonly {id:string;evidence:string}[];
  }>;
}

export interface ObligationLedger {
  firstTree: string;
  lastGreenTree?: string;
  firstChecks: CheckReceipt[];
  firstBuilderReport: string;
  obligations: Obligation[];
  attempts: Record<string, number>;
  open: Record<string, string[]>;
  evidence: Record<string, string[]>;
  browserProof?: BrowserProof;
  currentEvidence?: Record<string,string[]>;
  notes: string[];
  rounds: number;
  discoveryPasses?: number;
  scheduled?:string[];
  missing: Record<string,string[]>;
}

export function checkedDoneList(rows: readonly Obligation[], expected?:number): Obligation[] {
  if (!Array.isArray(rows) || !rows.length || rows.some(row => !row || !/^[a-z0-9][a-z0-9_.:-]*$/i.test(row.id)
    || row.id.startsWith('check:') || Object.hasOwn(Object.prototype,row.id) || typeof row.text !== 'string' || !row.text.trim())
    || new Set(rows.map(row => row.id)).size !== rows.length) throw Error('The done list needs unique obligation IDs and non-empty descriptions.');
  if(expected!==undefined){
    const criteria = rows.filter(o=>/^AC-\d+$/i.test(o.id));
    if(!Number.isSafeInteger(expected) || expected<1 || criteria.length!==expected ||
       !Array.from({length:expected},(_,i)=>'AC-'+(i+1)).every(id=>criteria.some(o=>o.id===id))) {
      throw Error('The prepared done list must contain exactly AC-1 through AC-'+expected+' from the agreed brief.');
    }
  }
  return rows.map(({id,text,parts}) => parts === undefined ? {id,text} : {id,text,parts:structuredClone(parts)});
}

export function collectAssessment(ledger: ObligationLedger, answer: Awaited<ReturnType<ObligationReview['assess']>>, discovery: boolean) {
  const ids = new Set(ledger.obligations.map(o=>o.id));
  const before = new Set(Object.keys(ledger.open));
  const open = discovery ? structuredClone(ledger.open) : {} as Record<string,string[]>;
  const add = (list:string[], value:string) => { if (!list.includes(value)) list.push(value); };
  for (const note of answer.notes) {
    if (typeof note !== 'string' || !note.trim()) throw Error('Each owner note must be text.');
    add(ledger.notes,note);
  }
  for (const {id,evidence} of answer.defects) {
    if (typeof evidence !== 'string' || !evidence.trim()) throw Error('A defect needs evidence.');
    if (!ids.has(id)) { add(ledger.notes,evidence); continue; }
    if (!discovery && !before.has(id) && !ledger.missing[id] && !ledger.attempts[id] && !ledger.evidence[id]?.length && !id.startsWith('check:')) {
      add(ledger.notes,'Unverified regression: '+evidence);
      continue;
    }
    add(open[id] ??= [], evidence);
  }
  if (discovery) for (const [id, receipts] of Object.entries(answer.evidence ?? {})) {
    if (!ids.has(id)) continue;
    for (const receipt of receipts) {
      if(typeof receipt!=='string' || !receipt.trim()) throw Error('Invalid obligation evidence.');
      add(ledger.evidence[id] ??= [],receipt);
    }
  }
  const missing: Record<string,string[]> = {};
  for(const {id,evidence} of answer.missingEvidence ?? []) {
    if(!ids.has(id) || typeof evidence !== 'string' || !evidence.trim()) throw Error('Missing evidence must name a frozen obligation and its outstanding proof.');
    if (!discovery && answer.examined && !answer.examined.includes(id) && !before.has(id) && !ledger.missing[id]) continue;
    add(missing[id] ??= [],evidence);
  }
  for(const o of ledger.obligations) {
    if(o.id.startsWith('check:') || open[o.id] || missing[o.id]) continue;
    // An omitted row during a repair supplies no new information about a cleared obligation.
    if (!discovery && !before.has(o.id) && !ledger.missing[o.id] && !answer.examined?.includes(o.id) && !answer.evidence?.[o.id]) continue;
    const proof = discovery ? ledger.evidence[o.id] : answer.evidence?.[o.id];
    if(!Array.isArray(proof) || !proof.some(p=>typeof p==='string' && p.trim())) missing[o.id] = ['No proof supplied for '+o.text,...ledger.open[o.id] ?? []];
  }
  const current=ledger.currentEvidence ??= structuredClone(ledger.evidence);
  for(const [id,proof] of Object.entries(answer.evidence ?? {})){
    if(ids.has(id) && proof.length && proof.every(receipt=>typeof receipt==='string' && receipt.trim())) current[id]=[...proof];
  }
  for(const id of [...Object.keys(open),...Object.keys(missing)]) delete current[id];
  ledger.missing = missing;
  ledger.open = open;
  return Object.keys(open).some(id => !before.has(id));
}
