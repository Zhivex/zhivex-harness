import { parseHarnessModelRoute } from "../providers/routing.js";
import { validateCliCommandOptions, type CliCommandOptionContractKey } from "./cli-options.js";
import {
  CLI_RUNS_COMMANDS,
  CLI_SESSIONS_COMMANDS,
  CLI_CHANGES_COMMANDS,
  CLI_STATE_COMMANDS,
  type RunsCommand,
  type SessionsCommand,
  type ChangesCommand,
  type StateCommand,
  type CliOptions,
  CliUsageError
} from "./argument-contracts.js";

const RUNS_COMMANDS = new Set<RunsCommand>(CLI_RUNS_COMMANDS);

const SESSIONS_COMMANDS = new Set<SessionsCommand>(CLI_SESSIONS_COMMANDS);

const CHANGES_COMMANDS = new Set<ChangesCommand>(CLI_CHANGES_COMMANDS);

const STATE_COMMANDS = new Set<StateCommand>(CLI_STATE_COMMANDS);

export function validateCommand(options: CliOptions, positional: string[], optionCounts: Map<string, number>): CliOptions {
  if (options.json && options.jsonl) {
    throw new CliUsageError("You cannot combine --json and --jsonl.");
  }
  if (options.sessionId && options.continueSession) {
    throw new CliUsageError("You cannot combine --session and --continue.");
  }
  if (options.jsonl && options.command !== "run" && options.command !== "resume") {
    throw new CliUsageError("--jsonl is supported by run and resume.");
  }
  if (options.command !== "changes" && (options.patchPath || options.preconditionsPath || options.verificationTime)) {
    throw new CliUsageError("--patch, --preconditions, and --now are supported only by changes.");
  }

  if (options.command === 'automations') {
    const action = positional.shift();
    if (action === 'status' && positional.length === 0) {
      if (options.yes) throw new CliUsageError('automations status does not accept --yes.');
    } else if (action === 'apply' && positional.length === 1 && positional[0] === '-') {
      if (!options.yes) throw new CliUsageError('automations apply requires --yes and reviewed configuration JSON on stdin.');
    } else throw new CliUsageError('automations requires status or apply - --yes.');
    if (options.applicationArea || options.serviceFile) throw new CliUsageError('automations uses the active Assistant in the application coordinator.');
    options.automationCommand = action;
  } else if (options.command === 'personal') {
    const action = positional.shift();
    if (!['tasks', 'reminders', 'notes', 'search-notes', 'note'].includes(action ?? '')) throw new CliUsageError('personal requires tasks, reminders, notes, search-notes or note.');
    if (options.applicationArea || options.serviceFile) throw new CliUsageError('personal uses the active Assistant in the application coordinator.');
    if (action === 'note') {
      if (positional.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(positional[0]!)) throw new CliUsageError('personal note requires a note UUID.');
      options.personalNoteId = positional.shift()!;
    } else {
      if (action === 'search-notes') {
        const query = positional.shift()?.trim();
        if (!query || query.length > 200) throw new CliUsageError('personal search-notes requires a query of 1 to 200 characters.');
        options.personalQuery = query;
      }
      if (positional.length > (action === 'reminders' ? 0 : 1)) throw new CliUsageError('Unexpected personal command arguments.');
      const offset = positional[0] ?? '0';
      if (!/^(0|[1-9][0-9]*)$/.test(offset) || Number(offset) > 10000) throw new CliUsageError('Offset must be an integer between 0 and 10000.');
      options.personalOffset = Number(offset);
    }
    options.personalCommand = action as NonNullable<CliOptions['personalCommand']>;
  } else if (['agents', 'connections', 'projects'].includes(options.command)) {
    const commands: Record<string, Record<string, number>> = {agents: {list: 0, create: 1, tools: 1, start: 0, select: 1, rename: 2, model: 2, discard: 0, delete: 1}, connections: {list: 0, configure: 1, use: 1}, projects: {list: 0, context: 0, open: 2, select: 1, connection: 2}};
    const action = positional.shift() ?? '';
    if (!(action in commands[options.command]!) || positional.length !== commands[options.command]![action]) throw new CliUsageError(`Invalid ${options.command} action or arguments. See zhx help ${options.command}.`);
    if (options.command === 'agents' && action === 'tools' && positional[0] !== '-') throw new CliUsageError('agents tools requires - to read module JSON from stdin.');
    if (options.command === 'connections' && action === 'configure' && positional[0] !== '-') throw new CliUsageError('connections configure requires - to read provider JSON from stdin.');
    if (['discard', 'delete'].includes(action) && !options.yes) throw new CliUsageError(`${options.command} ${action} requires --yes.`);
    if (options.applicationArea || options.serviceFile) throw new CliUsageError('Management commands use the application coordinator, not --area or --service.');
    options.managementAction = action; options.managementArgs = [...positional];
  } else if (options.command === 'application') {
    const action = positional.shift();
    if (!['status', 'start', 'stop'].includes(action ?? '') || positional.length) throw new CliUsageError('application requires status, start, or stop.');
    options.applicationCommand = action as 'status' | 'start' | 'stop';
    if (action === 'stop' && !options.yes) throw new CliUsageError('application stop requires --yes to stop tasks and background services for all connected clients.');
  } else if (options.command === "resume") {
    const runId = positional.shift();
    if (runId) {
      options.runId = runId;
    }
    if (positional.length > 0) {
      throw new CliUsageError("resume accepts exactly one runId.");
    }
  } else if (options.command === "runs") {
    const runsCommand = positional.shift() as RunsCommand | undefined;
    if (!runsCommand || !RUNS_COMMANDS.has(runsCommand)) {
      throw new CliUsageError("runs requires one of: list, inspect, cancel, cleanup, export, report.");
    }
    options.runsCommand = runsCommand;
    if (runsCommand === "inspect" || runsCommand === "cancel" || runsCommand === "export" || runsCommand === "report") {
      const runId = positional.shift();
      if (!runId) {
        throw new CliUsageError(`runs ${runsCommand} requires a runId.`);
      }
      options.runId = runId;
    }
    if (runsCommand === "report" && positional.length) options.reportEnvelopePath = positional.shift()!;
    if (positional.length > 0) {
      throw new CliUsageError(`runs ${runsCommand} received unexpected positional arguments.`);
    }
  } else if (options.command === "sessions") {
    const sessionsCommand = positional.shift() as SessionsCommand | undefined;
    if (!sessionsCommand || !SESSIONS_COMMANDS.has(sessionsCommand)) {
      throw new CliUsageError("sessions requires one of: list, inspect, rename, fork, archive.");
    }
    options.sessionsCommand = sessionsCommand;
    if (sessionsCommand !== "list") {
      const sessionId = positional.shift();
      if (!sessionId) throw new CliUsageError(`sessions ${sessionsCommand} requires a sessionId.`);
      options.sessionId = sessionId;
    }
    if (sessionsCommand === "rename") {
      const title = positional.join(" ").trim();
      if (!title) throw new CliUsageError("sessions rename requires a title.");
      options.sessionTitle = title;
      positional.length = 0;
    }
    if (positional.length > 0) {
      throw new CliUsageError(`sessions ${sessionsCommand} received unexpected positional arguments.`);
    }
  } else if (options.command === "checkpoints") {
    const command = positional.shift();
    const counts: Record<string, [number, number]> = { list: [1, 1], capture: [3, 22], inspect: [1, 1], prepare: [1, 1], review: [1, 1], apply: [2, 2], recover: [2, 2], storage: [0, 0], 'prune-review': [1, 100], 'prune-apply': [2, 101] };
    if (!command || !Object.hasOwn(counts, command)) throw new CliUsageError("checkpoints requires list, capture, inspect, prepare, review, apply, recover, storage, prune-review or prune-apply.");
    const [min, max] = counts[command]!;
    if (positional.length < min || positional.length > max) throw new CliUsageError(`Invalid arguments for checkpoints ${command}; use --help.`);
    options.checkpointsCommand = command as NonNullable<CliOptions["checkpointsCommand"]>;
    options.checkpointArguments = positional.splice(0);
  } else if (options.command === "changes") {
    const changesCommand = positional.shift() as ChangesCommand | undefined;
    if (!changesCommand || !CHANGES_COMMANDS.has(changesCommand)) {
      throw new CliUsageError("changes requires one of: create, verify.");
    }
    options.changesCommand = changesCommand;
    const artifactPath = positional.shift();
    if (!artifactPath) {
      throw new CliUsageError(`changes ${changesCommand} requires an input JSON file.`);
    }
    options.artifactPath = artifactPath;
    if (changesCommand === "create" && (options.preconditionsPath || options.verificationTime)) {
      throw new CliUsageError("--preconditions and --now are only supported by changes verify.");
    }
    if (positional.length > 0) {
      throw new CliUsageError(`changes ${changesCommand} received unexpected positional arguments.`);
    }
  } else if (options.command === "memory") {
    const subcommand = positional.shift();
    const counts: Record<string, number> = { remember: 1, list: 0, read: 1, update: 3, forget: 2, suggest: 1, accept: 2, clear: 0, enable: 0, disable: 0, context: 1 };
    if (!subcommand || !Object.hasOwn(counts, subcommand) || positional.length !== counts[subcommand]) throw new CliUsageError("Invalid memory arguments. Use memory --help; quote content as one argument.");
    options.memoryCommand = subcommand;
    options.memoryArguments = positional.splice(0);
  } else if (options.command === "state") {
    const stateCommand = positional.shift() as StateCommand | undefined;
    if (!stateCommand || !STATE_COMMANDS.has(stateCommand)) {
      throw new CliUsageError("state requires one of: status, export, import.");
    }
    options.stateCommand = stateCommand;
    if (stateCommand !== "status") {
      const backupPath = positional.shift();
      if (!backupPath) throw new CliUsageError(`state ${stateCommand} requires a backup JSON path.`);
      options.backupPath = backupPath;
    }
    if (positional.length > 0) {
      throw new CliUsageError(`state ${stateCommand} received unexpected positional arguments.`);
    }
  } else if (options.command === "export-audit" || options.command === "verify-audit") {
    const allowed = new Set(["--workspace", "--state-dir", "--store", "--tenant", "--user", "--namespace", "--json", ...(options.command === "export-audit" ? ["--session"] : [])]);
    for (const name of optionCounts.keys()) {
      if (!allowed.has(name)) throw new CliUsageError(`${name} is not supported by ${options.command}.`);
    }
    if (!options.auditOut) throw new CliUsageError(`${options.command} requires --out <path>.`);
    if (options.command === "export-audit") {
      const taskId = positional.shift();
      if (!taskId) throw new CliUsageError("export-audit requires a task id.");
      options.runId = taskId;
    }
    if (positional.length > 0) throw new CliUsageError(`${options.command} received unexpected positional arguments.`);
    return options;
  } else if (options.command === "run" || options.command === "review") {
    if (positional.includes("-") && positional.length !== 1) {
      throw new CliUsageError("Use - alone to read the task from stdin, or provide a task argument.");
    }
    const prompt = positional.join(" ").trim();
    if (prompt) {
      options.prompt = prompt;
    }
  } else if (positional.length > 0) {
    throw new CliUsageError(`${options.command} does not accept positional arguments.`);
  }

  if (options.auditOut || options.signingKeyFile) {
    throw new CliUsageError("--out and --signing-key-file are supported only by export-audit and verify-audit.");
  }
  if (options.implicitCommand && options.command === "run" && !options.prompt &&
      (options.continueSession || options.sessionId) && !options.json && !options.jsonl) options.command = "chat";

  const applicationMode = Boolean(options.applicationDirectory || options.applicationArea);
  if (applicationMode && options.serviceFile) throw new CliUsageError('Do not combine --service with application discovery.');
  if (options.applicationArea && options.command === 'application') throw new CliUsageError('application lifecycle commands operate on the whole host, not one area.');
  if (applicationMode && !['application', 'agents', 'connections', 'projects', 'personal', 'automations'].includes(options.command) && !['run', 'resume', 'chat', 'policy', 'sessions', 'checkpoints'].includes(options.command)) throw new CliUsageError('This command does not yet support application mode.');
  if (options.command === 'checkpoints' && options.sessionId && !options.serviceFile && !applicationMode) throw new CliUsageError('--session for checkpoints requires --service or application mode.');
  if (options.command === 'checkpoints' && (options.serviceFile || applicationMode)) {
    const retention = ['storage', 'prune-review', 'prune-apply'].includes(options.checkpointsCommand!);
    if (retention && options.sessionId) throw new CliUsageError('Checkpoint retention operates on the selected project scope, not --session.');
    const positionalSession = ['list', 'capture'].includes(options.checkpointsCommand!);
    if (!retention && !positionalSession && !options.sessionId) throw new CliUsageError('Service checkpoint operations require --session <source sessionId>.');
    if (positionalSession && options.sessionId && options.sessionId !== options.checkpointArguments?.[0]) throw new CliUsageError('The positional session and --session must match.');
  }
  if (options.serviceFile || (applicationMode && !['application', 'agents', 'connections', 'projects', 'personal', 'automations'].includes(options.command))) {
    const allowed = new Set(["--application-directory", "--area", "--service", "--session", "--idempotency-key", "--yes", "--json", "--jsonl", "--approve", "--deny", "--search", "--continue"]);
    for (const arg of optionCounts.keys()) if (arg.startsWith("--") && !allowed.has(arg)) throw new CliUsageError(`Service mode does not accept ${arg}; runtime configuration belongs to the service host.`);
  } else if (["run", "resume"].includes(options.command) && optionCounts.has("--session")) {
    throw new CliUsageError("--session for run/resume requires --service.");
  }

  if ((options.autoApproveMode || options.autoApproveAllow) && (options.serviceFile || applicationMode || !["chat", "run", "review", "resume"].includes(options.command))) throw new CliUsageError("Automatic edit policy belongs to direct terminal runs, not shared-host authority.");
  const commandKey = options.command === "checkpoints" ? `checkpoints:${options.checkpointsCommand}` : options.command === "runs"
    ? `runs:${options.runsCommand}`
    : options.command === "sessions"
      ? `sessions:${options.sessionsCommand}`
      : options.command === "changes"
        ? `changes:${options.changesCommand}`
        : options.command === "memory"
          ? `memory:${options.memoryCommand}`
        : options.command === "state"
          ? `state:${options.stateCommand}`
        : options.command;
  try {
    validateCliCommandOptions(commandKey as CliCommandOptionContractKey, optionCounts);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  if (options.command === "review") {
    const invalidRoute = options.routes
      ?.map((route) => parseHarnessModelRoute(route))
      .find((route) => route.profile !== "explorer" && route.profile !== "reviewer");
    if (invalidRoute) {
      throw new CliUsageError(
        `review cannot route the unused ${invalidRoute.profile} profile; use explorer or reviewer.`
      );
    }
  }

  return options;
}
