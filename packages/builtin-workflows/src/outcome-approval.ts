import { createHash } from 'node:crypto';

/** Compare the outgoing description with the owner's saved SHA-256 receipt for this candidate. */
export function assertApprovedOutcome(
  candidate: { commit: string; tree: string },
  receipt: { commit: string; tree: string; revision: string } | undefined,
  description: string | Uint8Array,
): void {
  if (!receipt) throw Error('Missing outcome approval.');
  if (candidate.commit !== receipt.commit || candidate.tree !== receipt.tree)
    throw Error('The description belongs to a different reviewed change.');
  if (receipt.revision !== createHash('sha256').update(description).digest('hex'))
    throw Error('The description changed after review. Agree to the displayed revision before landing.');
}
