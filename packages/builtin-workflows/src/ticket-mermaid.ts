type DecisionNode = {
  readonly kind: 'decision';
  readonly name: string;
  readonly engine: string;
  readonly questions: unknown;
  readonly rule?: string;
  readonly on?: { readonly property: string; readonly branches: Readonly<Record<string, string>> };
};

type TicketDiagram = {
  readonly brief?: unknown;
  readonly order?: readonly string[];
  readonly review?: { readonly agree: { readonly name: string } };
  readonly body: { readonly nodes: Readonly<Record<string, unknown>> };
};

function decisionNode(node: unknown): node is DecisionNode {
  return typeof node === 'object' && node !== null && 'kind' in node && node.kind === 'decision';
}

const label = (text: string) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('|', '&#124;').replaceAll('\n', ' ');

/** Render the named branch edges and the actual checks in a ticket declaration. */
export function renderTicketMermaid(declaration: TicketDiagram): string {
  const nodes = declaration.body.nodes;
  const decisions = Object.entries(nodes).filter((entry): entry is [string, DecisionNode] => decisionNode(entry[1]));
  const build = Object.values(nodes).find(node => node && typeof node === 'object' && 'review' in node) as {
    body: { label: string };
    until: readonly ({ command: string; args: readonly string[]; script?: string } | { reason: string })[];
    review: { reviewers: readonly { name: string }[]; synthesise?: unknown; verify?: unknown };
    commit?: boolean; stop?: unknown;
  } | undefined;
  if (!build) throw new TypeError('The ticket graph needs a build loop');
  const { reviewers, synthesise, verify } = build.review;
  const ready = decisions.find(([name]) => name === 'ready');
  const route = decisions.find(([name]) => name === 'route');
  const progress = decisions.find(([name]) => name === 'progress');
  const approve = Object.entries(nodes).find(([, value]) => (value as { job?: { kind?: string } })?.job?.kind === 'human-gate')?.[0] ?? 'approve';
  const ship = Object.entries(nodes).find(([, value]) => (value as { job?: { kind?: string } })?.job?.kind === 'pull-request')?.[0] ?? 'ship';
  const first = ready ? 'ready' : 'build';
  const done = build.commit ? 'checkpoint' : approve;
  const targets: Record<string, string> = { build: 'build', defer: 'defer', progress: progress ? 'progress' : 'continue_rule', done, repeat: 'build', pause: 'repair_pause' };
  const stop = Boolean(build.stop && !route && !progress);
  const lines = [
    'flowchart TD',
    '    intake["Ticket intake"] --> ' + first,
    '    build["' + label(build.body.label) + '"] --> checks',
    '    checks["' + build.until.map(check => label('command' in check
      ? [check.command, ...check.args, check.script].filter(Boolean).join(' ') : check.reason)).join('<br/>') + '"]',
    '    checks -->|fail| build',
    '    checks -->|pass| review',
    '    review["' + ['Panel (' + reviewers.map(role => label(role.name)).join(', ') + ')', ...(synthesise ? ['synthesise'] : []), ...(verify ? ['verify'] : [])].join(' → ') + '"]',
    '    review --> ' + (stop ? 'stop_rule' : route ? 'route' : 'review_rule'),
  ];
  if (stop) lines.push('    stop_rule{"After verification"}', '    stop_rule -->|done| ' + done, '    stop_rule -->|repair| build', '    stop_rule -->|stalled| repair_pause');
  if (!stop && !route) lines.push('    review_rule{"Verified findings need work?"}',
    '    review_rule -->|send back| ' + (progress ? 'progress' : 'continue_rule'),
    '    review_rule -->|seek approval| ' + done);
  if (!stop && !progress) lines.push('    continue_rule{"Repair stop rule"}',
    '    continue_rule -->|continue| build', '    continue_rule -->|stalled| repair_pause');
  for (const [id, stage] of [ready, route, progress].filter(entry => entry !== undefined)) {
    const questions = stage.questions as Record<string, { mode?: string; type?: string }>;
    const mode = stage.on ? questions[stage.on.property]?.mode ?? 'enforce' : 'enforce';
    const rule = mode === 'observe' && stage.rule ? ' • ' + stage.rule : '';
    lines.push('    ' + id + '{"' + label(stage.name + (stage.on ? ' • on ' + stage.on.property : '') + ' • ' + mode + rule) + '"}');
    for (const [value, target] of Object.entries(stage.on?.branches ?? {})) {
      if (!Object.hasOwn(targets, target)) throw new TypeError('Unknown ticket branch destination ' + target);
      lines.push('    ' + id + ' -->|' + label(value) + '| ' + targets[target]);
    }
    if (Object.values(questions).some(question => question.mode !== 'observe')) {
      lines.push('    ' + id + ' -->|below bar| ' + id + '_person["Person sets a typed value"]',
        '    ' + id + '_person -->|typed answer| ' + id);
    }
  }
  if (ready) lines.push('    defer["Defer ticket"]');
  lines.push('    repair_pause["Person checks whether to keep repairing"]',
    '    repair_pause -->|continue| build', '    repair_pause -->|stop| stopped');
  if (build.commit) lines.push('    checkpoint["Save reviewed commit"] --> ' + approve);
  lines.push('    ' + approve + '{"Person approves landing?"}', '    ' + approve + ' -->|approve| ' + ship,
    '    ' + approve + ' -->|send back| build', '    ' + approve + ' -->|stop| stopped', '    ' + ship + '["Land after required checks"]', '    stopped["Stop ticket"]');
  if (declaration.brief || declaration.order || declaration.review) {
    lines.push('    project["Read project"] --> intake', '    intake -->|all issues finished| complete["Project complete"]');
    if (declaration.order) lines.push('    project -.-> order["Unblocked, then priority, then most unblocked"]');
    if (declaration.brief) lines.push('    intake -.-> brief["Project brief for builder, reviewers and owner"]');
    if (declaration.review) lines.push('    ' + ship + ' --> plan_review["Review remaining work"]',
      '    plan_review -->|keep plan| intake', '    plan_review -->|proposed changes| agree_plan["' + label(declaration.review.agree.name) + '"]',
      '    agree_plan -->|agreed changes| apply_plan["Update tracker"]', '    agree_plan -->|reject all| intake',
      '    apply_plan --> intake');
    else lines.push('    ' + ship + ' --> intake');
  }
  return lines.join('\n');
}
