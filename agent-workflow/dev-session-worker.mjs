// Credential-owning Pi process. Never discovers resources from a writable checkout.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { sandboxExecute } from './linux-sandbox.mjs';
import { DEVELOPMENT_RUNTIME, observedRuntime, runtimeMatches } from './dev-runtime.mjs';
import { failureTelemetry } from './failure-telemetry.mjs';
import { runProgressTelemetry } from './run-progress.mjs';
import { RunJournal, loadCheckpoint, reconcileSession } from './run-recovery.mjs';

export function trustedLoader(sdk, prompt) {
  const extensions = { extensions: [], errors: [], runtime: sdk.createExtensionRuntime() };
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [prompt], getAppendSystemPromptSources: () => [],
    extendResources: () => { throw new Error('Resource activation requires an operator'); },
    reload: async () => {},
  };
}

export function errorClass(message = '') {
  const m = String(message);
  if (/not[_ ]eligible/i.test(m)) return 'account not eligible';
  if (/usage[_ ]limit|rate limit|429|too many requests|quota/i.test(m)) return 'usage limit reached';
  if (/unauthori[sz]ed|401|login|auth/i.test(m)) return 'model authentication failed';
  if (/Pinned model unavailable/.test(m)) return 'model unavailable on this runner';
  if (/abort/i.test(m)) return 'aborted';
  return 'model turn failed';
}
const FACTORIES = { read: 'createReadTool', grep: 'createGrepTool', find: 'createFindTool', ls: 'createLsTool',
  write: 'createWriteTool', edit: 'createEditTool', bash: 'createBashTool' };
const READ_ONLY = ['read', 'grep', 'find', 'ls'];
// Development sessions get every tool; one-shot runs get exactly the reviewed agent's tools (read-only unless config.writable).
export function sessionTools(config) {
  if (config.mode !== 'run') return Object.keys(FACTORIES);
  const tools = config.tools ?? [], allowed = config.writable ? Object.keys(FACTORIES) : READ_ONLY;
  if (!Array.isArray(tools) || tools.some(t => !allowed.includes(t))) throw new Error(config.writable ? 'Unknown run tool' : 'Run tools must be read-only');
  return [...new Set(tools)];
}
export function runPreface(config, runtime) {
  const where = config.writable
    ? `Your tools run in an isolated Linux sandbox with no network over a writable clone of ${config.manifest.project} at commit ${config.manifest.commit}; changes are exported afterwards as a review branch.`
    : `Your tools run in an isolated read-only Linux sandbox over a fresh clone of ${config.manifest.project} at commit ${config.manifest.commit}; there is no shell and you cannot change files.`;
  return `Trusted harness runtime (not shell discovery): ${JSON.stringify(runtime)}\nYou are the ${config.manifest.agent} agent, started remotely through Agents Hub on dok. ${where}`;
}
const sum = (a, b) => (Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0);

export async function executeSession(config, task) {
  const run = config.mode === 'run', expected = run ? config.runtime : DEVELOPMENT_RUNTIME;
  if (!run && !runtimeMatches(config.manifest.runtime)) throw new Error('Runtime requires a new approved manifest');
  const sdk = await import(config.policy.sdk);
  const piVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(config.policy.sdk), '../package.json'), 'utf8')).version;
  let runtime;
  const names = sessionTools(config);
  const customTools = names.map(name => {
    const definition = sdk[FACTORIES[name]](config.policy.workspace);
    return { name, label: name, description: definition.description, parameters: definition.parameters,
      execute: (_id, args, signal) => sandboxExecute(config.policy, name, args, { signal }) };
  });
  customTools.push({ name: 'session_runtime', label: 'Session runtime',
    description: run ? 'Read trusted Pi session identity, actual provider/model/thinking and executor. This does not launch another agent.'
      : 'Read trusted Pi session identity, actual provider/model/thinking and executor. Pi and agent launchers are intentionally absent from sandbox PATH; you are already the workflow agent. This does not launch another agent.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: 'text', text: JSON.stringify(runtime) }], details: runtime }) });
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: path.join(os.homedir(), '.pi/agent/auth.json'),
    modelsPath: null, allowModelNetwork: false });
  const model = modelRuntime.getModel(expected.provider, expected.model);
  if (!model) throw new Error('Pinned model unavailable');
  const previous = sdk.SessionManager.findById(config.policy.workspace, config.conversation_id, config.sessions);
  const sessionManager = previous ? sdk.SessionManager.open(previous, config.sessions, config.policy.workspace)
    : sdk.SessionManager.create(config.policy.workspace, config.sessions, { id: config.conversation_id });
  const { session } = await sdk.createAgentSession({ cwd: config.policy.workspace, agentDir: config.agentDir,
    modelRuntime, model, thinkingLevel: expected.thinking, noTools: 'builtin', tools: [...names, 'session_runtime'], customTools,
    resourceLoader: trustedLoader(sdk, config.prompt), sessionManager,
    settingsManager: sdk.SettingsManager.inMemory({ packages: [], extensions: [], skills: [], enableSkillCommands: false }) });
  let output = '', calls = [], failed = false, usage = { input: 0, output: 0, totalTokens: 0, cost: 0 }, models = 0;
  const telemetry = failureTelemetry();
  const unsubscribe = session.subscribe(event => {
    telemetry.observe(event);
    if (event.type === 'tool_execution_start') calls.push(event.toolName);
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      models++;
      const u = event.message.usage ?? {};
      usage = { input: sum(usage.input, u.input), output: sum(usage.output, u.output),
        totalTokens: sum(usage.totalTokens, u.totalTokens), cost: sum(usage.cost, u.cost?.total) };
      if (['error', 'aborted'].includes(event.message.stopReason)) failed = event.message.errorMessage || true;
      output = (event.message.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n').slice(0, 64000);
    }
  });
  const abort = () => { void session.abort(); };
  process.once('SIGTERM', abort);
  try {
    // Continuations can restore old settings. Apply the operator-approved setting and
    // inspect SDK getters before inference or any tool execution.
    await session.setModel(model);
    session.setThinkingLevel(expected.thinking);
    runtime = { ...observedRuntime(session, piVersion, expected), host: config.manifest.host,
      implementation_revision: config.manifest.implementation_revision, policy_digest: config.manifest.policy_digest };
    telemetry.runtime(runtime);
    process.send?.({ type: 'runtime', runtime });
    const preface = run
      ? runPreface(config, runtime)
      : `Trusted harness runtime (not shell discovery): ${JSON.stringify(runtime)}\nYou are already the Pi workflow agent. The shell is an isolated Linux tool sandbox; host launchers and credentials are intentionally hidden. Use session_runtime to read this identity.`;
    await session.prompt(`${preface}\n\n${task}`);
    if (failed) throw Object.assign(new Error('Model turn failed'), { detail: typeof failed === 'string' ? failed : undefined });
    observedRuntime(session, piVersion, expected);
    if (run) return { output, tool_calls: calls.slice(0, 500), conversation_id: config.conversation_id, runtime, usage, model_calls: models };
    const git = await sandboxExecute(config.policy, 'bash', { command: 'git -c core.hooksPath=/dev/null rev-parse HEAD' });
    const commit = git.content?.find(c => c.type === 'text')?.text?.trim();
    if (!/^[a-f0-9]{40,64}$/.test(commit ?? '')) throw new Error('Cannot identify task commit');
    return { output, tool_calls: calls.slice(0, 500), conversation_id: config.conversation_id, commit, runtime };
  }
  catch (error) {
    error.partial = { ...telemetry.partial(error.detail ?? error.message), tool_calls: calls, usage, model_calls: models };
    throw error;
  }
  finally { unsubscribe(); process.removeListener('SIGTERM', abort); session.dispose(); }
}

// ---------- one-shot runs ----------
export async function executeRun(config, task) {
  const sdk = await import(config.policy.sdk);
  const piVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(config.policy.sdk), '../package.json'), 'utf8')).version;
  const names = sessionTools(config);
  const restored = config.recover_from ? loadCheckpoint(config.recover_from) : null;
  const journal = config.checkpoint_file ? new RunJournal(config.checkpoint_file, { remainingMs: config.remaining_ms,
    previous: restored ?? undefined }) : null;
  let currentManager;
  if (restored?.result && !restored.result.error && restored.result.runtime?.model === config.runtime.model
    && restored.result.runtime?.thinking === config.runtime.thinking && restored.result.runtime?.provider === config.runtime.provider) {
    journal.update({ result: restored.result });
    process.send?.({ type: 'runtime', runtime: restored.result.runtime });
    return restored.result; // model already finished; only export/publication remains
  }
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: path.join(os.homedir(), '.pi/agent/auth.json'),
    modelsPath: null, allowModelNetwork: false });
  const { provider } = config.runtime;
  if (provider === 'openai' && !modelRuntime.hasConfiguredAuth(provider)) throw new Error('No logged-in account for this model');
  const model = modelRuntime.getModel(provider, config.runtime.model);
  if (!model) throw new Error('Pinned model unavailable');
  let output = '', calls = [], usage = { input: 0, output: 0, totalTokens: 0, cost: 0 }, models = 0, runtime;
  const telemetry = failureTelemetry();
  let checkpointAt = 0;
  const progress = runProgressTelemetry();
  try {
    const customTools = names.map(name => {
      const definition = sdk[FACTORIES[name]](config.policy.workspace);
      return { name, label: name, description: definition.description, parameters: definition.parameters,
        execute: (id, args, signal) => journal
          ? journal.tool(id, name, args, () => sandboxExecute(config.policy, name, args, { signal }), currentManager, () => execFileSync('/usr/bin/sync', ['-f', config.policy.workspace], { timeout: 30000, stdio: 'ignore' }))
          : sandboxExecute(config.policy, name, args, { signal }) };
    });
    customTools.push({ name: 'session_runtime', label: 'Session runtime',
      description: 'Read trusted Pi session identity, actual provider/model/thinking and executor. This does not launch another agent.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ content: [{ type: 'text', text: JSON.stringify(runtime) }], details: runtime }) });
    // Every run is a fresh session unless it continues an earlier one.
    const sessions = path.join(config.sessions, provider), sessionId = config.conversation_id + '-' + provider;
    fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
    const earlier = config.recover_from ? journal.value.session_file ?? sdk.SessionManager.findById(config.policy.workspace, sessionId, sessions)
      : config.resume ? sdk.SessionManager.findById(config.policy.workspace, sessionId, sessions) : null;
    if (config.recover_from && ((earlier && !fs.existsSync(earlier)) || (!earlier && Object.keys(journal.value.tools).length))) throw new Error('Recovery session unavailable');
    const sessionManager = earlier ? sdk.SessionManager.open(earlier, sessions, config.policy.workspace)
      : sdk.SessionManager.create(config.policy.workspace, sessions, { id: sessionId });
    currentManager = sessionManager;
    if (config.recover_from) await reconcileSession(sessionManager, journal, customTools, { approved: config.recovery_approved === true });
    const { session } = await sdk.createAgentSession({ cwd: config.policy.workspace, agentDir: config.agentDir,
      modelRuntime, model, thinkingLevel: config.runtime.thinking, noTools: 'builtin', tools: [...names, 'session_runtime'], customTools,
      resourceLoader: trustedLoader(sdk, config.prompt), sessionManager,
      settingsManager: sdk.SettingsManager.inMemory({ packages: [], extensions: [], skills: [], enableSkillCommands: false }) });
    let failed = null;
    const journalTimer = journal ? setInterval(() => {
      try { journal.session(sessionManager); if (journal.value.remaining_ms <= 0) { failed = 'Run execution budget exhausted'; void session.abort(); } }
      catch { failed = 'Recovery persistence failed'; void session.abort(); }
    }, 1000) : null;
    const unsubscribe = session.subscribe(event => {
      telemetry.observe(event);
      progress.observe(event);
      if (event.type === 'tool_execution_start') calls.push(event.toolName);
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        models++;
        const u = event.message.usage ?? {};
        usage = { input: sum(usage.input, u.input), output: sum(usage.output, u.output),
          totalTokens: sum(usage.totalTokens, u.totalTokens), cost: sum(usage.cost, u.cost?.total) };
        if (['error', 'aborted'].includes(event.message.stopReason)) failed = event.message.errorMessage || 'error';
        output = (event.message.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n').slice(0, 64000);
      }
      // Retain a bounded checkpoint in the supervisor for a process exit with no final JSON.
      if (runtime && process.connected && (Date.now() - checkpointAt >= 1000 || ['message_end', 'tool_execution_start', 'tool_execution_end'].includes(event.type))) {
        checkpointAt = Date.now();
        if (journal) {
          try { journal.session(sessionManager); journal.update({ partial: telemetry.partial(), runtime }); }
          catch { failed = 'Recovery persistence failed'; void session.abort(); }
        }
        process.send({ type: 'checkpoint', partial: telemetry.partial(), progress: { ...progress.snapshot(),
          tool_calls: calls.length, model_calls: models, tokens: usage.totalTokens, cost_usd: usage.cost } }, () => {});
      }
    });
    const abort = () => { void session.abort(); };
    process.once('SIGTERM', abort);
    try {
      await session.setModel(model);
      session.setThinkingLevel(config.runtime.thinking);
      runtime = { ...observedRuntime(session, piVersion, config.runtime), host: config.manifest.host,
        implementation_revision: config.manifest.implementation_revision, policy_digest: config.manifest.policy_digest };
      telemetry.runtime(runtime);
      process.send?.({ type: 'runtime', runtime });
      if (journal) journal.update({ runtime });
      const messages = config.recover_from ? sessionManager.buildSessionContext().messages : [];
      const last = messages.at(-1);
      if (last?.role === 'assistant' && last.stopReason === 'stop' && !(last.content ?? []).some(c => c.type === 'toolCall')) {
        output = (last.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
      } else {
        await session.prompt(config.recover_from && messages.length
          ? 'Continue the interrupted task from the saved conversation and current files. Completed tool results are recorded. Do not repeat completed work. Finish the original task within its existing scope.'
          : `${runPreface(config, runtime)}\n\n${task}`);
      }
      if (!failed) {
        observedRuntime(session, piVersion, config.runtime);
        const result = { output, tool_calls: calls.slice(0, 500), conversation_id: config.conversation_id, runtime, usage, model_calls: models };
        if (journal) journal.finish(result, sessionManager);
        return result;
      }
      throw Object.assign(new Error('Model turn failed'), { detail: failed });
    } catch (error) {
      if (journal) { try { journal.session(sessionManager); journal.update({ partial: telemetry.partial(), runtime }); } catch { /* Preserve the last durable checkpoint. */ } }
      error.partial = { ...telemetry.partial(error.detail ?? error.message), tool_calls: calls, usage, model_calls: models };
      throw error;
    } finally { clearInterval(journalTimer); unsubscribe(); process.removeListener('SIGTERM', abort); session.dispose(); }
  } catch (error) {
    error.partial ??= { ...telemetry.partial(error.detail ?? error.message), tool_calls: calls, usage, model_calls: models };
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  let task = '';
  for await (const chunk of process.stdin) {
    task += chunk;
    if (task.length > 16000) throw new Error('Task too large');
  }
  try { process.stdout.write(JSON.stringify(await (config.mode === 'run' ? executeRun : executeSession)(config, task))); }
  catch (error) {
    // Runs report a bounded error class (e.g. usage limit) and partial usage; never stacks or host paths.
    process.stdout.write(JSON.stringify({ error: errorClass(error.detail ?? error.message),
      ...(error.partial ?? failureTelemetry().partial(error.detail ?? error.message)) }));
    process.stderr.write('Pi task failed; inspect private host state.\n'); process.exitCode = 1;
  }
}
