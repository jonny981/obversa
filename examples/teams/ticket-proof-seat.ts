import { assistantResult, engineSelection, type AgentRequest, type Engine } from '@obversa/api';

/** An offline seat whose requests the ticket proofs can inspect. */
export function proofSeat(name: string, respond: (request: AgentRequest, call: number) => string | Promise<string>) {
  const identity = { adapter: 'fixture', provider: name, modelFamily: name, model: name, tools: ['read', 'edit'] };
  const selection = engineSelection(identity);
  const calls: AgentRequest[] = [];
  const engine: Engine = {
    name,
    async run(request) {
      calls.push(request);
      return assistantResult({ text: await respond(request, calls.length), usage: { kind: 'reported', inputTokens: 5, outputTokens: 2 }, requested: selection });
    },
  };
  return { engine, identity, calls };
}

export function verificationReply(
  verdict: 'send_back' | 'note_for_later' | 'refuted',
  location: string,
  reason: string,
): string {
  const evidence = location + ': ' + reason;
  const answer = (value: boolean | 'small' | 'medium') => ({ answer: value, evidence });
  return JSON.stringify({
    true_in_code: answer(verdict !== 'refuted'),
    genuine_not_speculative: answer(verdict !== 'refuted'),
    needed_for_brief: answer(verdict === 'send_back'),
    introduced_here: answer(true),
    tangential: answer(verdict === 'note_for_later'),
    strong_case_here: answer(false),
    effort: answer('small'),
    benefit: answer(verdict === 'send_back' ? 'medium' : 'small'),
    ship_without: answer(verdict !== 'send_back'),
    verdict,
    reason,
  });
}
