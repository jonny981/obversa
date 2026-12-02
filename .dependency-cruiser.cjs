// The package-arrow authority.
// dependency-cruiser proves every static arrow between packages: static import,
// re-export, static dynamic import, require, package-import alias, public
// subpath. Expression imports, reflection, and generated code are out of its
// scope and stated as residuals. Every rule is an error, never a
// warning. The pass/fail fixture matrix lives in scripts/check-arrows.spec.mjs
// and proves each rule fires on the form it names.
//
// Resolution honours each package's `exports` map under ESM conditions, so a
// deep import of another package's internals by name fails to resolve and the
// no-unresolvable rule reports it: the exports map itself is the public-subpath
// gate. Type-only imports are included (tsPreCompilationDeps).

const testPath = ['\\.(test|spec)\\.[^/]+$', '(^|/)tests?/'];

module.exports = {
  options: {
    doNotFollow: { path: '(^|/)node_modules/|^(packages|plugins)/[^/]+/dist/' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
  forbidden: [
    {
      name: 'no-unresolvable',
      comment:
        'every static dependency must resolve; a name that does not resolve is a missing declaration, a deep import past an exports map, or a package-import alias no manifest defines',
      severity: 'error',
      from: { pathNot: '^examples/' },
      to: {
        couldNotResolve: true,
        // The browser page imports ./surface-client.mjs as a URL; the
        // surface serves that module over HTTP at runtime, so it has no
        // file beside the page source. This exact specifier only.
        pathNot: '^\\./surface-client\\.mjs$',
      },
    },
    {
      name: 'no-unresolvable-example',
      comment:
        'examples resolve at run time relative to the workspace package that runs them, so the real package roots are unresolvable from here statically — those exact names and their subpaths only. A misspelt or unknown name is an error like anywhere else',
      severity: 'error',
      from: { path: '^examples/' },
      to: {
        couldNotResolve: true,
        pathNot: '^@obversa/(api|builtin-workflows|core|engine-anthropic-api|engine-claude-agent-sdk|engine-claude-cli|engine-codex-cli|engine-grok-cli|engine-opencode-cli|memory-git|memory-simple|notify-webhook|runner|runtime|memory-markdown|surface|surface-diff)(/|$)',
      },
    },
    {
      name: 'no-circular',
      comment: 'no dependency cycles, within or between packages',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-undeclared-external',
      comment:
        'an external module that ships must be declared in the nearest package manifest; reaching a root tool through parent lookup is an incidental arrow the manifest never claimed. tests are exempt: they never ship, and the shared test runner is a workspace tool the root provides',
      severity: 'error',
      from: { path: '^(packages|plugins|hosts)/', pathNot: testPath },
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'no-dev-dep-from-prod',
      comment: 'production code cannot import a dependency declared only for development',
      severity: 'error',
      from: { path: '^(packages|plugins|hosts)/[^/]+/(src|lib|bin|assets)/' },
      // A peer dependency is also declared for development so its own tests
      // can install it; it is not development-only.
      to: { dependencyTypes: ['npm-dev'], dependencyTypesNot: ['npm-peer'] },
    },
    {
      name: 'no-test-from-prod',
      comment: 'production code cannot import tests',
      severity: 'error',
      from: { path: '^(packages|plugins|hosts)/', pathNot: testPath },
      to: { path: testPath },
    },
    {
      name: 'no-cross-package-test-import',
      comment:
        'a test that reaches into another package must use that package public testing subpath, never its test files; a test importing its own package is unchanged',
      severity: 'error',
      from: { path: '^(?:packages|plugins)/([^/]+)/' },
      to: { path: testPath, pathNot: '^(?:packages|plugins)/$1/' },
    },
    {
      name: 'no-cross-package-internal-path',
      comment:
        'a cross-package import uses the @obversa package name and an exported subpath; a relative, absolute, or aliased path into a sibling package bypasses its public surface',
      severity: 'error',
      from: { path: '^packages/([^/]+)/' },
      to: { path: '^(packages/(?!$1/)|plugins/|hosts/)', dependencyTypes: ['local', 'aliased'] },
    },
    {
      name: 'no-cross-plugin-internal-path',
      comment:
        'a plugin reaches interfaces through their public names and never reaches a package or sibling plugin by path',
      severity: 'error',
      from: { path: '^plugins/([^/]+)/' },
      to: { path: '^(plugins/(?!$1/)|packages/|hosts/)', dependencyTypes: ['local', 'aliased'] },
    },
    {
      name: 'no-host-internal-path',
      comment: 'a host takes packages by their public names, never by path',
      severity: 'error',
      from: { path: '^hosts/' },
      to: { path: '^(packages|plugins)/', dependencyTypes: ['local', 'aliased'] },
    },
    {
      name: 'no-script-internal-path',
      comment: 'scripts and examples consume public exports only',
      severity: 'error',
      from: { path: '^(scripts|examples)/' },
      to: { path: '^(packages|plugins|hosts)/', dependencyTypes: ['local', 'aliased'] },
    },
    {
      name: 'no-package-to-host',
      comment: 'no package reaches a host; a host is a composition root, not a dependency',
      severity: 'error',
      from: { path: '^(packages|plugins)/' },
      to: { path: '^hosts/' },
    },
    // The arrow matrix. Each package names the packages it may reach; every
    // other cross-package arrow is an error whatever form it takes.
    {
      name: 'api-reaches-no-package',
      comment: '@obversa/api is a contract package; it reaches no other package or plugin',
      severity: 'error',
      from: { path: '^packages/api/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/api/' },
    },
    {
      name: 'core-reaches-api-only',
      comment: '@obversa/core uses the API contracts but no runtime or plugin',
      severity: 'error',
      from: { path: '^packages/core/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/(core|api)/' },
    },
    {
      name: 'surface-reaches-no-package',
      comment: '@obversa/surface reaches no @obversa package',
      severity: 'error',
      from: { path: '^packages/surface/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/surface/' },
    },
    {
      name: 'surface-diff-reaches-surface-only',
      comment:
        '@obversa/surface-diff carries the review command, which injects the surface launch port itself. It reaches nothing else',
      severity: 'error',
      from: { path: '^packages/surface-diff/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/(surface-diff|surface)/' },
    },
    {
      name: 'runtime-reaches-interfaces-only',
      comment: 'the runtime reaches API contracts and core execution; never a provider plugin or surface',
      severity: 'error',
      from: { path: '^packages/runtime/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/(runtime|api|core)/' },
    },
    {
      name: 'runner-reaches-runtime-and-engine-only',
      comment: 'the runner supervises through public runtime, API and core entries; it never reaches an adapter',
      severity: 'error',
      from: { path: '^packages/runner/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/(runner|runtime|api|core)/' },
    },
    {
      name: 'builtin-workflows-reaches-runtime-only',
      comment: '@obversa/builtin-workflows composes recipes over the public runtime and API contracts; it reaches no adapter or plugin',
      severity: 'error',
      // The copyable operator file connects adapters in the consumer's project.
      from: { path: '^packages/builtin-workflows/', pathNot: '^packages/builtin-workflows/assets/ticket/operator-bindings\\.ts$' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/(builtin-workflows|runtime|api)/' },
    },
    {
      name: 'ticket-operator-uses-declared-adapters',
      comment: 'The copied ticket operator uses the published Claude, Codex and Jev adapters alongside its runtime and workflow APIs.',
      severity: 'error',
      from: { path: '^packages/builtin-workflows/assets/ticket/operator-bindings\\.ts$' },
      to: {
        path: '^(packages|plugins)/',
        pathNot: '^(packages/(builtin-workflows|runtime|api)/|plugins/engine-((claude|codex)-cli|jev-api)/dist/index\\.js$)',
      },
    },
    {
      name: 'rdc-reaches-no-package',
      comment:
        '@obversa/rdc stands alone: it ranks and selects memory candidates for any host, so it may reach no package or plugin in this repository',
      severity: 'error',
      from: { path: '^packages/rdc/' },
      to: { path: '^(packages|plugins)/', pathNot: '^packages/rdc/' },
    },
    {
      name: 'memory-plugin-reaches-memory-only',
      comment: 'a memory plugin reaches API contracts and core execution only',
      severity: 'error',
      from: { path: '^plugins/(memory-(?:git|simple))/' },
      to: { path: '^(packages|plugins)/', pathNot: '^(plugins/$1/|packages/(api|core)/)' },
    },
    {
      name: 'search-plugin-reaches-api-only',
      comment: 'Markdown search implements an API Memory view and reaches no runtime or sibling plugin',
      severity: 'error',
      from: { path: '^plugins/memory-markdown/src/' },
      to: { path: '^(packages|plugins)/', pathNot: '^(plugins/memory-markdown/|packages/api/)' },
    },
    {
      name: 'agent-sdk-plugin-reaches-interfaces-only',
      comment: 'the Agent SDK plugin reaches API contracts and core execution only',
      severity: 'error',
      from: { path: '^plugins/engine-claude-agent-sdk/' },
      to: { path: '^(packages|plugins)/', pathNot: '^(plugins/engine-claude-agent-sdk/|packages/(api|core)/)' },
    },
    {
      name: 'notify-plugin-reaches-nothing',
      comment: 'the webhook notifier reads run events as plain data and reaches no package in this repository',
      severity: 'error',
      from: { path: '^plugins/notify-webhook/' },
      to: { path: '^(packages|plugins)/', pathNot: '^plugins/notify-webhook/' },
    },
    {
      name: 'engine-plugin-reaches-engine-only',
      comment: 'an engine plugin reaches API contracts and core execution only',
      severity: 'error',
      from: { path: '^plugins/(engine-(?:anthropic-api|claude-cli|codex-cli|devin-cli|grok-cli|jev-api|mastra|openai-agents|openai-decisions|opencode-cli))/' },
      to: { path: '^(packages|plugins)/', pathNot: '^(plugins/$1/|packages/(api|core)/)' },
    },
    {
      name: 'host-reaches-no-package',
      comment:
        'a host keeps placement glue only: no host module imports any @obversa package. A host manifest may still depend on a package to take its bin by public name',
      severity: 'error',
      from: { path: '^hosts/' },
      to: { path: '^(packages|plugins)/' },
    },
  ],
};
