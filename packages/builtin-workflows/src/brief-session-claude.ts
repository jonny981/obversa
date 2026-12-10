import { isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { MissingBuilderSessionError, type BriefExecution, type BriefTurn, type BriefTurnInput } from './brief-session.js';

/** One print-mode CLI process per turn, continuing the signed-in CLI session. */
export function claudeBriefTurn(options: {
  /** Enable only inside a host sandbox that allows writes to the single draft. */
  allowDraftEdits?: boolean;
  executable?: string;
  args?: readonly string[] | ((input: BriefTurnInput) => readonly string[]);
  env?: NodeJS.ProcessEnv;
  userSettingsFile?: string;
  standingInstructionsFile?: string;
} = {}): BriefTurn {
  return async (input, emit, signal) => {
    signal.throwIfAborted();
    if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(input.sessionId)) throw Error('Invalid Claude session ID.');
    const scoped = typeof options.args === 'function' ? options.args(input) : options.args;
    const preferences = options.userSettingsFile ? ['--setting-sources', 'user,project', '--settings', options.userSettingsFile] : [];
    if (options.standingInstructionsFile) preferences.push('--append-system-prompt-file', options.standingInstructionsFile);
    if (input.settings) preferences.push('--model', input.settings.model, '--effort', input.settings.effort);
    const reserved = new Set(preferences.filter((_,i)=>i%2===0));
    const editDraft = input.readOnlyCode && options.allowDraftEdits;
    if (editDraft && (!isAbsolute(input.artifactPath) || /[^a-zA-Z0-9._ /-]/u.test(input.artifactPath))) throw Error('Expected a literal absolute draft path.');
    const tools = editDraft ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob';
    const allowed = editDraft ? 'Read,Grep,Glob,Edit(/' + input.artifactPath + '),Write(/' + input.artifactPath + ')' : tools;
    const scopes = input.readOnlyCode ? [
      '--restricted', '--tools', tools, '--allowedTools', allowed, '--strict-mcp-config', '--permission-mode', 'dontAsk',
      ...(scoped ?? []).flatMap((arg, i, args) => arg === '--add-dir' && args[i+1] && !args[i+1]!.startsWith('-') ? [arg,args[i+1]!] : []),
    ] : scoped ?? [
      ...(options.userSettingsFile ? ['--restricted'] : ['--setting-sources','project']), '--tools', '', '--strict-mcp-config', '--permission-mode', 'dontAsk',
    ];
    if (scopes.some(arg => reserved.has(arg.split('=',1)[0]!))) throw Error('Conversational settings may only be supplied once.');
    const env = Object.fromEntries(['HOME','PATH','USER','LOGNAME','TERM','TMPDIR','LANG','CLAUDE_CONFIG_DIR']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    Object.assign(env, options.env);
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_BASE_URL;
    const child = spawn(options.executable ?? 'claude', [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      input.resume ? '--resume' : '--session-id', input.sessionId,
      ...preferences, ...scopes,
    ], { cwd: input.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    let terminate: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill('SIGTERM');
      terminate ??= setTimeout(() => child.kill('SIGKILL'), 2000);
      terminate.unref();
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const stream = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let sawResult = false, sawInit = false, streamed = false;
    let currentModel:string|undefined;
    let execution:BriefExecution = input.settings ? {requestedModel:input.settings.model,effort:input.settings.effort} : {};
    if (input.settings) emit({type:'execution',execution});
    const answeredBy = (model:unknown) => {
      if (typeof model !== 'string' || !model || model === '<synthetic>' || model === execution.model) return;
      execution = {...execution,model};
      emit({type:'execution',execution});
    };
    let failure: unknown;
    stream.on('line', line => {
      if (!line.trim() || signal.aborted || failure) return;
      try {
        const frame = JSON.parse(line);
        if (frame.parent_tool_use_id != null) return;
        if (frame.session_id && frame.session_id !== input.sessionId) throw Error('Claude returned a different session.');
        if (frame.type === 'system' && frame.subtype === 'init') {
          if (frame.session_id !== input.sessionId) throw Error('Claude returned no confirmed session.');
          sawInit = true;
          emit({ type: 'started' });
          return;
        }
        if (frame.type === 'stream_event') {
          const event = frame.event;
          if (event?.type === 'message_start') {
            currentModel = event.message?.model;
            streamed = false;
          }
          if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
            streamed = true;
            answeredBy(currentModel);
            emit({type:'text',text:event.delta.text});
          }
          if (event?.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
            const tool = event.content_block.name;
            emit({type:'activity',text:tool === 'Read' ? 'Reading the brief or research' : tool === 'Write' || tool === 'Edit' ? 'Editing the brief' : 'Checking the research'});
          }
        }
        if (frame.type === 'assistant') {
          if (frame.error === 'authentication_failed' || (frame.message?.model === '<synthetic>' && frame.message.content?.some((part:{text?:string}) => part.text === 'Not logged in · Please run /login')))
            throw Error('Claude is not signed in.');
          for (const content of frame.message?.content ?? []) {
            if (content.type === 'text' && typeof content.text === 'string' && content.text) {
              answeredBy(frame.message.model);
              if (!streamed) emit({type:'text',text:content.text});
            }
          }
          streamed = false;
          currentModel = undefined;
        }
        if (frame.type === 'result') {
          if (input.resume && !sawInit && frame.session_id === input.sessionId && frame.is_error && frame.num_turns === 0 &&
              frame.errors?.includes('No conversation found with session ID: ' + input.sessionId)) {
            throw new MissingBuilderSessionError('Claude could not find the saved conversation.');
          }
          if (frame.is_error || frame.subtype !== 'success') throw Error('Claude could not finish this turn.');
          sawResult = true;
        }
      } catch (error) { failure = error; stop(); }
    });
    child.stdin.end(input.instructions + (input.artifactPath ? '\n\nDraft file: ' + input.artifactPath : '') + '\n\nOwner message:\n' + input.text);
    try {
      const code = await closed;
      signal.throwIfAborted();
      if (failure) throw failure;
      if (code !== 0 || !sawInit || !sawResult) throw Error('Claude exited before finishing the reply.');
    } finally {
      clearTimeout(terminate);
      signal.removeEventListener('abort', stop);
      stream.close();
    }
  };
}
