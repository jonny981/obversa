import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ticketRepository } from '@obversa/builtin-workflows';

export function localTicketTarget(bareRepository: string, branch: string) {
  const repository = realpathSync(bareRepository);
  const ref = 'refs/heads/' + branch;
  return ticketRepository(repository, ref, pathToFileURL(repository).href + '#' + encodeURIComponent(ref));
}
