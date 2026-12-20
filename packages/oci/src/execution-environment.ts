import { EnvironmentPatchDriftError } from "./patch-diagnostics.js";
import { taskAcceptanceChecks } from "../../kernel/src/records/task-acceptance-delivery.js";
import { acceptanceSnapshotDigest } from "./acceptance-snapshot.js";
import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  AgentExecutionAuthorizationRequest,
  AgentExecutionEnvironmentAcquireRequest,
  AgentExecutionEnvironmentBinding,
  AgentExecutionEnvironmentManifest,
  AgentExecutionEnvironmentSession,
  ToolExecutionContext
} from "@zhivex-ai/agents";
import { createAgentExecutionEnvironmentBinding } from "@zhivex-ai/agents/beta";
import { HARNESS_EXECUTION_POLICY_VERSION, type HarnessExecutionConfig, type HarnessOciRuntime } from "../../kernel/src/config-types.js";
import type { FileDigest } from "../../workspace/src/edit-contracts.js";
import { readRegularFileNoFollow } from "../../workspace/src/file-security.js";
import { HarnessError, HarnessExecutionError } from "../../kernel/src/errors.js";
import { resolvePackageCheckCommand } from "../../execution/src/package-manager.js";
import type { FileInspector, SnapshotSource } from "./execution-ports.js";
import { Workspace, type CommandResult } from "../../workspace/src/workspace.js";
import { HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION, BUILT_IN_TOOL_NAMES } from "./execution-config.js";
import {
  digest,
  executionScopeKey,
  executionIdentity,
  runHash,
  privateDirectory,
  atomicJson,
  type EnvironmentMetadata,
  deliveryPaths
} from "./execution-artifacts.js";
import type {
  OciPhaseLatencies,
  OciCommandResult,
  HarnessOciRuntimeAdapter
} from "./oci-process.js";
import { CliOciRuntimeAdapter } from "./oci-runtime.js";
import { type HarnessExecutionIoMetrics, copyWorkspaceSnapshot } from "./execution-snapshot.js";
import {
  type HarnessOciExecutionEnvironment,
  type EnvironmentPatchInspection,
  type EnvironmentPatchImportResult,
  patchPayload,
  createEnvironmentPatch,
  inspectHostPrecondition,
  importPatch
} from "./execution-patch.js";

export {
  HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION,
  HARNESS_OCI_LABEL,
  HARNESS_OCI_LABEL_VALUE,
  HARNESS_OCI_OWNER_PID_LABEL,
  executionFingerprintInput
} from "./execution-config.js";
export { type ExecutionArtifactCleanupResult, cleanupHarnessExecutionArtifacts } from "./execution-artifacts.js";
export {
  type OciPhaseLatencies,
  type OciCommandResult,
  type OciImageInspection,
  type OciRunRequest,
  type OciRunBatchRequest,
  type OciCommandBatchResult,
  type HarnessOciRuntimeAdapter,
  describeOciCommand
} from "./oci-process.js";
export { OCI_SESSION_CONTROLLER_SCRIPT, CliOciRuntimeAdapter } from "./oci-runtime.js";
export { type HarnessExecutionIoMetrics, collectSnapshotInventory, readSnapshotFile } from "./execution-snapshot.js";
export { type HarnessOciExecutionEnvironment, type EnvironmentPatchInspection, type EnvironmentPatchImportResult } from "./execution-patch.js";

export interface HarnessEnvironmentStatus {
  schemaVersion: typeof HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION;
  kind: "environment-status";
  runId: string;
  binding: AgentExecutionEnvironmentBinding;
  runtime: HarnessOciRuntime;
  runtimeVersion: string;
  imageReference: string;
  imageDigest: string;
  network: "deny";
  rootFilesystem: "read-only";
  workspace: "ephemeral-snapshot";
  patchId: FileDigest;
  changedFiles: number;
  io: HarnessExecutionIoMetrics;
}

export interface HarnessCommandResult extends CommandResult {
  phaseLatencies?: OciPhaseLatencies;
  sessionReused?: boolean;
  workspacePublished?: boolean;
  workspaceExported?: boolean;
}

export interface HarnessExecutionSession extends AgentExecutionEnvironmentSession {
  readonly kind: "zhivex-oci";
  readonly runId: string;
  readonly workspace: Workspace;
  status(): Promise<HarnessEnvironmentStatus>;
  runCommand(command: string, args: readonly string[], context?: ToolExecutionContext): Promise<HarnessCommandResult>;
  runCommandBatch(
    commands: readonly { command: string; args: readonly string[] }[],
    context?: ToolExecutionContext
  ): Promise<HarnessCommandResult>;
  runShell(script: string, context?: ToolExecutionContext): Promise<HarnessCommandResult>;
  runCheck(check: string, expectedScript: string, allowedChecks: readonly string[], context?: ToolExecutionContext): Promise<HarnessCommandResult>;
  inspectPatch(): Promise<EnvironmentPatchInspection>;
  importPatch(host: Workspace, patchId: FileDigest, assertActive?: () => Promise<void>): Promise<EnvironmentPatchImportResult>;
}

export const harnessExecutionSession = (
  context: ToolExecutionContext | undefined
): HarnessExecutionSession | undefined => {
  const candidate = context?.executionEnvironment as Partial<HarnessExecutionSession> | undefined;
  return candidate?.kind === "zhivex-oci" ? candidate as HarnessExecutionSession : undefined;
};

export interface CreateHarnessOciEnvironmentOptions {
  config: Extract<HarnessExecutionConfig, { backend: "oci" }>;
  workspace: Workspace;
  stateDirectory: string;
  runtime?: HarnessOciRuntimeAdapter;
}

const createHarnessOciExecutionEnvironmentUnsafe = async (
  options: Pick<CreateHarnessOciEnvironmentOptions, "config" | "stateDirectory"> & {
    workspace: SnapshotSource & FileInspector;
  },
  runtime: HarnessOciRuntimeAdapter,
  openWorkspace: (root: string, options?: { auditPath?: string }) => Promise<Workspace>
): Promise<HarnessOciExecutionEnvironment> => {
  const image = await runtime.inspectImage(options.config.image);
  const workspaceIdentity = digest(options.workspace.root);
  const manifest: AgentExecutionEnvironmentManifest = {
    schemaVersion: 1,
    id: `zhivex-harness-${options.config.runtime}-oci`,
    version: `${HARNESS_EXECUTION_POLICY_VERSION}:${image.imageDigest}`,
    backend: "container",
    assurance: "enforced",
    isolation: "per-run",
    workspace: {
      id: workspaceIdentity,
      root: "/workspace",
      cwd: "/workspace",
      access: "read-write",
      followSymlinks: false,
      readablePaths: ["/workspace"],
      writablePaths: ["/workspace", "/tmp"]
    },
    permissions: {
      undeclaredTools: "deny",
      filesystem: "read-write",
      network: { mode: "deny", allowedDomains: [], allowedPorts: [], allowPrivateNetworks: false },
      process: {
        shell: options.config.shellMode === "ask" ? "allow" : "allowlist",
        allowedCommands: [...options.config.allowedCommands]
      },
      environment: { inheritedVariables: [] }
    },
    limits: {
      maxProcessRuntimeMs: options.config.maxProcessRuntimeMs,
      maxProcessOutputBytes: options.config.maxProcessOutputBytes,
      maxConcurrentProcesses: 1,
      maxMemoryMb: options.config.maxMemoryMb,
      maxWorkspaceBytes: options.config.maxWorkspaceBytes,
      maxFileWriteBytes: options.config.maxFileWriteBytes,
      maxNetworkRequests: 0,
      maxNetworkBytes: 0
    },
    metadata: {
      policyVersion: options.config.policyVersion,
      runtime: image.runtime,
      runtimeVersion: image.runtimeVersion,
      imageReference: image.imageReference,
      imageId: image.imageId,
      imageDigest: image.imageDigest,
      maxPids: options.config.maxPids,
      maxCpus: options.config.maxCpus,
      tmpfsMb: options.config.tmpfsMb,
      containerLifecycle: "warm-per-acquired-run",
      failedCommandRecovery: "discard-and-reseed",
      patchImportApproval: true,
      hostMutationMode: "reviewed-environment-patch",
      shellMode: options.config.shellMode
    }
  };
  const binding = createAgentExecutionEnvironmentBinding(manifest);
  const environmentRoot = path.join(options.stateDirectory, "environments");

  const reviewSnapshot = async (request: Pick<AgentExecutionEnvironmentAcquireRequest, "runId" | "scope">,
    allowAbsent = false) => {
    let stateDirectory: string;
    try { stateDirectory = await realpath(options.stateDirectory); }
    catch (error) {
      if (allowAbsent && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const scopeKey = executionScopeKey(request.scope);
    const identity = executionIdentity(options.workspace.root, stateDirectory, request.runId, scopeKey);
    const root = path.join(stateDirectory, "environments");
    const directory = path.join(root, runHash(identity));
    // Only an absent artifact root/run directory means no work has occurred.
    // Missing metadata or snapshot children indicate a partial/corrupt artifact.
    for (const candidate of [root, directory, path.join(directory, "base"), path.join(directory, "workspace")]) {
      let entry: Stats;
      try { entry = await lstat(candidate); }
      catch (error) {
        if (allowAbsent && (candidate === root || candidate === directory) &&
          (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      if (entry.isSymbolicLink() || !entry.isDirectory() || await realpath(candidate) !== candidate) {
        throw new Error("Unsafe execution review directory.");
      }
    }
    const file = await readRegularFileNoFollow(path.join(directory, "environment.json"), {
      label: "Execution metadata", maxBytes: 1024 * 1024
    });
    const metadata = JSON.parse(file.contents.toString("utf8")) as EnvironmentMetadata;
    if (metadata.schemaVersion !== HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION || metadata.runId !== request.runId ||
      metadata.scopeKey !== scopeKey || metadata.stateDirectory !== stateDirectory || metadata.executionIdentity !== identity ||
      metadata.hostWorkspace !== options.workspace.root || metadata.binding.fingerprint !== binding.fingerprint ||
      metadata.binding.workspaceId !== binding.workspaceId) {
      throw Object.assign(new Error("Execution review binding changed."), { diagnosticCode: "OCI_EXECUTION_BINDING_CHANGED" });
    }
    const base = await openWorkspace(path.join(directory, "base"));
    const current = await openWorkspace(path.join(directory, "workspace"));
    const patch = await createEnvironmentPatch(request.runId, base, current, options.config.maxFileWriteBytes,
      options.config.maxWorkspaceBytes, undefined, identity);
    deliveryPaths(metadata.deliveryPaths);
    return { metadata, patch, current };
  };

  return {
    manifest,
    image,
    runtime,
    async pendingDelivery(request) {
      const reviewed = await reviewSnapshot(request, true);
      if (!reviewed) return false;
      const paths = new Set([...reviewed.patch.entries.map(entry => entry.path), ...deliveryPaths(reviewed.metadata.deliveryPaths)]);
      const inspect = async (workspace: FileInspector, filePath: string) => {
        try { return await workspace.inspectFile(filePath); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      };
      for (const filePath of paths) {
        const [current, host] = await Promise.all([
          inspect(reviewed.current, filePath), inspect(options.workspace, filePath)
        ]);
        if (current?.digest !== host?.digest || current?.mode !== host?.mode) return true;
      }
      return false;
    },
    async previewPatch(request, expectedPatchId) {
      const { metadata, patch } = (await reviewSnapshot(request))!;
      if(patch.patchId!==expectedPatchId)throw new EnvironmentPatchDriftError(expectedPatchId, patch.patchId, metadata.lastInspectedPatchId);
      for(const entry of patch.entries)await inspectHostPrecondition(options.workspace,entry.path,entry.beforeDigest,entry.beforeMode);
      return {patchId:patch.patchId,entries:patch.entries};
    },
    async acquire(request: AgentExecutionEnvironmentAcquireRequest) {
      const ioMetrics: HarnessExecutionIoMetrics = {
        inventoryPasses: 0,
        inventoryPages: 0,
        verifiedContentReads: 0,
        verifiedContentBytes: 0,
        snapshotFiles: 0,
        snapshotBytes: 0,
        snapshotCloneFallbacks: 0,
        containerStarts: 0,
        containerReuses: 0,
        workspacePublishes: 0,
        workspaceExports: 0
      };
      await privateDirectory(environmentRoot);
      const stateDirectory = await realpath(options.stateDirectory);
      const scopeKey = executionScopeKey(request.scope);
      const identity = executionIdentity(options.workspace.root, stateDirectory, request.runId, scopeKey);
      const directory = path.join(environmentRoot, runHash(identity));
      await privateDirectory(directory);
      const metadataPath = path.join(directory, "environment.json");
      const baseRoot = path.join(directory, "base");
      const snapshotRoot = path.join(directory, "workspace");
      let metadata: EnvironmentMetadata;
      try {
        const metadataFile = await readRegularFileNoFollow(metadataPath, {
          label: "Execution metadata",
          maxBytes: 1024 * 1024
        });
        metadata = JSON.parse(metadataFile.contents.toString("utf8")) as EnvironmentMetadata;
        if (
          metadata.schemaVersion !== HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION ||
          metadata.runId !== request.runId ||
          metadata.scopeKey !== scopeKey ||
          metadata.stateDirectory !== stateDirectory ||
          metadata.executionIdentity !== identity ||
          metadata.hostWorkspace !== options.workspace.root ||
          metadata.binding.fingerprint !== binding.fingerprint ||
          metadata.binding.workspaceId !== binding.workspaceId
        ) {
          throw Object.assign(new Error("Execution artifact binding changed."), { diagnosticCode: "OCI_EXECUTION_BINDING_CHANGED" });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // Legacy artifacts cannot be assigned to a scope after the fact.
        try {
          await lstat(path.join(environmentRoot, runHash(request.runId)));
          throw new Error("Unscoped legacy OCI artifact requires its original runtime; start a new run.");
        } catch (legacyError) {
          if ((legacyError as NodeJS.ErrnoException).code !== "ENOENT") throw legacyError;
        }
        const snapshot = await copyWorkspaceSnapshot(
          options.workspace,
          baseRoot,
          snapshotRoot,
          options.config.maxWorkspaceBytes,
          ioMetrics
        );
        const now = new Date().toISOString();
        metadata = {
          schemaVersion: HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION,
          runId: request.runId,
          hostWorkspace: options.workspace.root,
          stateDirectory,
          scopeKey,
          executionIdentity: identity,
          binding,
          image,
          createdAt: now,
          acquiredAt: now,
          snapshot
        };
      }
      deliveryPaths(metadata.deliveryPaths);
      metadata.acquiredAt = new Date().toISOString();
      delete metadata.releasedAt;
      delete metadata.status;
      await atomicJson(metadataPath, metadata);
      const workspace = await openWorkspace(snapshotRoot, { auditPath: path.join(directory, "mutation-audit.json") });
      const base = await openWorkspace(baseRoot);
      const dependencyPath = path.join(options.workspace.root, "node_modules");
      let dependencyRoot: string | undefined;
      try {
        const entry = await lstat(dependencyPath);
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          throw new Error("node_modules must be a real directory before it can be mounted read-only.");
        }
        dependencyRoot = await realpath(dependencyPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      const validateCommand = (command: string, args: readonly string[]) => {
        if (!options.config.allowedCommands.includes(command)) {
          throw new Error(`The OCI command "${command}" is not in the explicit allowlist.`);
        }
        if (args.length > 256 || args.some((value) => value.length > 8_192 || value.includes("\0"))) {
          throw new Error("OCI command arguments exceed the bounded argument contract.");
        }
        return [command, ...args] as string[];
      };
      const sharedRunRequest = (context?: ToolExecutionContext) => ({
          runId: identity,
          snapshotRoot,
          ...(dependencyRoot ? { dependencyRoot } : {}),
          imageId: image.imageId,
          limits: {
            maxProcessRuntimeMs: options.config.maxProcessRuntimeMs,
            maxProcessOutputBytes: options.config.maxProcessOutputBytes,
            maxMemoryMb: options.config.maxMemoryMb,
            maxPids: options.config.maxPids,
            maxCpus: options.config.maxCpus,
            maxWorkspaceBytes: options.config.maxWorkspaceBytes,
            maxFileWriteBytes: options.config.maxFileWriteBytes,
            tmpfsMb: options.config.tmpfsMb
          },
          ...(context?.abortSignal ?? request.abortSignal
            ? { abortSignal: context?.abortSignal ?? request.abortSignal }
            : {})
      });
      const normalizeResult = (result: OciCommandResult): HarnessCommandResult => {
        if (result.sessionReused === false) ioMetrics.containerStarts += 1;
        if (result.sessionReused === true) ioMetrics.containerReuses += 1;
        if (result.workspacePublished === true) ioMetrics.workspacePublishes += 1;
        if (result.workspaceExported === true) ioMetrics.workspaceExports += 1;
        const forcedExitCode = result.cancelled
          ? 130
          : result.timedOut
            ? 124
            : result.outputLimitExceeded
              ? 125
              : result.exitCode;
        return {
          command: result.command,
          exitCode: forcedExitCode,
          stdout: result.stdout,
          stderr: [
            result.stderr,
            ...(result.cancelled ? ["OCI command cancelled."] : []),
            ...(result.timedOut ? ["OCI command timed out."] : []),
            ...(result.outputLimitExceeded ? ["OCI command exceeded the output limit."] : [])
          ].filter(Boolean).join("\n"),
          timedOut: result.timedOut,
          ...(result.phaseLatencies ? { phaseLatencies: result.phaseLatencies } : {}),
          ...(result.sessionReused !== undefined ? { sessionReused: result.sessionReused } : {}),
          ...(result.workspacePublished !== undefined ? { workspacePublished: result.workspacePublished } : {}),
          ...(result.workspaceExported !== undefined ? { workspaceExported: result.workspaceExported } : {})
        };
      };
      const runCommand = async (
        command: string,
        args: readonly string[],
        context?: ToolExecutionContext
      ) => {
        const argv=validateCommand(command,args);
        const checks=taskAcceptanceChecks(),matching=checks?.matching(command,args)??[];
        checks?.begin(matching.map(check=>check.id));
        const binding=async()=>({runId:request.runId,executionIdentity:identity,
          patchId:(await createEnvironmentPatch(request.runId,base,workspace,options.config.maxFileWriteBytes,options.config.maxWorkspaceBytes,ioMetrics,identity)).patchId,
          snapshotDigest:await acceptanceSnapshotDigest(workspace.root,options.config.maxWorkspaceBytes)});
        for(const check of matching)if(check.kind==='package-script') {
          const file=await readRegularFileNoFollow(path.join(workspace.root,'package.json'),{label:'Acceptance package manifest',maxBytes:256*1024,requireSingleLink:true});
          const manifestDocument=JSON.parse(file.contents.toString('utf8'));
          const resolved=await resolvePackageCheckCommand(workspace.root,manifestDocument,check.script,check.expectedScript,[check.script]);
          if(JSON.stringify(resolved.command)!==JSON.stringify(argv))throw new Error('TASK_ACCEPTANCE_CHECK_CHANGED');
        }
        const before=matching.length?await binding():undefined;
        const startedAt=Date.now();
        const result=normalizeResult(await runtime.run({...sharedRunRequest(context),command:argv}));
        if(before && checks) {
          const after=await binding();
          for(const check of matching)checks.record(check.id,before,after,result,context?.toolCall?{id:context.toolCall.id,name:context.toolCall.name,startedAt}:undefined);
        }
        return result;
      };
      const runCommandBatch = async (
        commands: readonly { command: string; args: readonly string[] }[],
        context?: ToolExecutionContext
      ): Promise<HarnessCommandResult> => {
        if (commands.length === 0 || commands.length > 32) {
          throw new Error("OCI command batch must contain between 1 and 32 commands.");
        }
        if (commands.reduce((total, item) => total + item.args.length, 0) > 256) {
          throw new Error("OCI command batch exceeds the bounded argument-count contract.");
        }
        const argvCommands = commands.map(({ command, args }) => validateCommand(command, args));
        if (runtime.runBatch && !taskAcceptanceChecks()) {
          return normalizeResult(await runtime.runBatch({
            ...sharedRunRequest(context),
            commands: argvCommands
          }));
        }
        const results: HarnessCommandResult[] = [];
        for (const argv of argvCommands) {
          const result = await runCommand(argv[0] as string, argv.slice(1), context);
          results.push(result);
          if (result.exitCode !== 0) break;
        }
        return {
          command: ["<oci-batch>", String(commands.length)],
          exitCode: results.at(-1)?.exitCode ?? 1,
          stdout: results.map((result) => result.stdout).filter(Boolean).join(""),
          stderr: results.map((result) => result.stderr).filter(Boolean).join("\n"),
          timedOut: results.some((result) => result.timedOut)
        };
      };
      const runShell = async (
        script: string,
        context?: ToolExecutionContext
      ): Promise<HarnessCommandResult> => {
        if (options.config.shellMode !== "ask") {
          throw new Error("OCI shell execution is denied by policy.");
        }
        if (!script || script.length > 16_384 || script.includes("\0")) {
          throw new Error("OCI shell script must contain between 1 and 16384 characters without NUL bytes.");
        }
        return normalizeResult(await runtime.run({
          ...sharedRunRequest(context),
          command: ["sh", "-lc", script, "zhivex-harness"]
        }));
      };
      const session: HarnessExecutionSession = {
        kind: "zhivex-oci",
        runId: request.runId,
        manifest,
        binding,
        workspace,
        async authorize(authorization: AgentExecutionAuthorizationRequest) {
          const name = authorization.tool.name;
          if (!BUILT_IN_TOOL_NAMES.has(name) && !name.startsWith("delegate_")) {
            return { decision: "deny", reason: `Tool "${name}" is undeclared by the enforced OCI policy.` };
          }
          if (name === "run_environment_command") {
            const input = authorization.input as { command?: unknown; args?: unknown };
            if (typeof input.command !== "string" || !options.config.allowedCommands.includes(input.command)) {
              return { decision: "deny", reason: "The requested OCI executable is not allowlisted." };
            }
          }
          if (name === "run_environment_shell") {
            const input = authorization.input as { script?: unknown };
            if (
              options.config.shellMode !== "ask" ||
              typeof input.script !== "string" ||
              input.script.length < 1 ||
              input.script.length > 16_384 ||
              input.script.includes("\0")
            ) {
              return { decision: "deny", reason: "OCI shell execution is denied or the script is invalid." };
            }
          }
          if (name === "verify_and_apply_environment_patch" || name === "verify_and_apply_reviewed_edits") {
            const input = authorization.input as {
              command?: unknown;
              args?: unknown;
              patchId?: unknown;
              changes?: unknown;
            };
            const validBoundInput = name === "verify_and_apply_environment_patch"
              ? typeof input.patchId === "string"
              : Array.isArray(input.changes) && input.changes.length > 0;
            if (
              !validBoundInput ||
              typeof input.command !== "string" ||
              !options.config.allowedCommands.includes(input.command) ||
              !Array.isArray(input.args)
            ) {
              return { decision: "deny", reason: "The verified OCI transaction is invalid or contains a non-allowlisted executable." };
            }
          }
          if (name === "run_environment_batch") {
            const input = authorization.input as { commands?: unknown };
            if (!Array.isArray(input.commands) || input.commands.length < 1 || input.commands.length > 32 ||
              input.commands.some((item) => {
                const candidate = item as { command?: unknown; args?: unknown };
                return typeof candidate.command !== "string" ||
                  !options.config.allowedCommands.includes(candidate.command) ||
                  !Array.isArray(candidate.args);
              })) {
              return { decision: "deny", reason: "The requested OCI command batch is invalid or contains a non-allowlisted executable." };
            }
          }
          return {
            decision: "allow",
            metadata: {
              environmentId: binding.environmentId,
              imageDigest: image.imageDigest,
              network: "deny",
              phase: authorization.phase
            }
          };
        },
        async execute(_authorization, operation) {
          return await operation();
        },
        async status() {
          const patch = await createEnvironmentPatch(
            request.runId,
            base,
            workspace,
            options.config.maxFileWriteBytes,
            options.config.maxWorkspaceBytes,
            ioMetrics,
            identity
          );
          return {
            schemaVersion: HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION,
            kind: "environment-status",
            runId: request.runId,
            binding,
            runtime: image.runtime,
            runtimeVersion: image.runtimeVersion,
            imageReference: image.imageReference,
            imageDigest: image.imageDigest,
            network: "deny",
            rootFilesystem: "read-only",
            workspace: "ephemeral-snapshot",
            patchId: patch.patchId,
            changedFiles: patch.entries.length,
            io: { ...ioMetrics }
          };
        },
        runCommand,
        runCommandBatch,
        runShell,
        async runCheck(check, expectedScript, allowedChecks, context) {
          let manifestDocument: { packageManager?: unknown; scripts?: unknown };
          try {
            const manifestFile = await readRegularFileNoFollow(path.join(snapshotRoot, "package.json"), {
              label: "Snapshot package.json",
              maxBytes: 1024 * 1024
            });
            manifestDocument = JSON.parse(manifestFile.contents.toString("utf8"));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              throw new Error("The environment snapshot does not contain package.json.");
            }
            throw error;
          }
          const resolved = await resolvePackageCheckCommand(
            snapshotRoot,
            manifestDocument,
            check,
            expectedScript,
            allowedChecks
          );
          return runCommand(resolved.command[0], resolved.command.slice(1), context);
        },
        async inspectPatch() {
          const patch = await createEnvironmentPatch(
            request.runId,
            base,
            workspace,
            options.config.maxFileWriteBytes,
            options.config.maxWorkspaceBytes,
            ioMetrics,
            identity
          );
          // Persist before returning the inspection so approval resume can diagnose
          // mismatches. This receipt never substitutes for recomputing patch bytes.
          metadata.lastInspectedPatchId = patch.patchId;
          await atomicJson(metadataPath, metadata);
          const payload = patchPayload(request.runId, patch.entries);
          return {
            ...payload,
            patchId: patch.patchId,
            totalBytes: patch.totalBytes
          };
        },
        async importPatch(host, patchId, assertActive) {
          await assertActive?.();
          const intended = await createEnvironmentPatch(request.runId, base, workspace,
            options.config.maxFileWriteBytes, options.config.maxWorkspaceBytes, ioMetrics, identity);
          if (intended.patchId !== patchId) {
            throw new EnvironmentPatchDriftError(patchId, intended.patchId, metadata.lastInspectedPatchId);
          }
          // Persist before effects: a failed or partially rolled-back import still
          // needs delivery inspection, including edits later reverted to the base.
          metadata.deliveryPaths = deliveryPaths([...new Set([
            ...deliveryPaths(metadata.deliveryPaths), ...intended.entries.map(entry => entry.path)
          ])]);
          await atomicJson(metadataPath, metadata);
          return importPatch(
            request.runId,
            patchId,
            host,
            base,
            workspace,
            options.config.maxFileWriteBytes,
            options.config.maxWorkspaceBytes,
            ioMetrics,
            assertActive,
            identity,
            metadata.lastInspectedPatchId
          );
        },
        async release(result) {
          await runtime.removeRunContainers(identity);
          metadata.releasedAt = new Date().toISOString();
          metadata.status = result.status;
          await atomicJson(metadataPath, metadata);
        }
      };
      return session;
    }
  };
};

const executionBoundaryError = (error: unknown, message: string): never => {
  if (error instanceof HarnessError || (error instanceof Error && error.name === "ToolExecutionSuspendedError")) {
    throw error;
  }
  throw new HarnessExecutionError(error instanceof Error ? error.message : message, {
    cause: error,
    retryable: true
  });
};

const typedExecutionSession = (session: HarnessExecutionSession) => new Proxy(session, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => {
      try {
        return await Reflect.apply(value, target, args);
      } catch (error) {
        return executionBoundaryError(error, "Enforced execution session failed.");
      }
    };
  }
}) as HarnessExecutionSession;

export const createHarnessOciExecutionEnvironment = async (
  options: CreateHarnessOciEnvironmentOptions
): Promise<HarnessOciExecutionEnvironment> => {
  try {
    const environment = await createHarnessOciExecutionEnvironmentUnsafe(
      options,
      options.runtime ?? new CliOciRuntimeAdapter(options.config.runtime),
      (root, settings) => Workspace.open(root, settings)
    );
    return {
      ...environment,
      async pendingDelivery(request) {
        try { return await environment.pendingDelivery!(request); }
        catch (error) { return executionBoundaryError(error, "Execution delivery inspection failed."); }
      },
      async previewPatch(request,patchId) {
        try { return await environment.previewPatch(request,patchId); }
        catch(error) { return executionBoundaryError(error,"Execution patch review failed."); }
      },
      async acquire(request) {
        try {
          return typedExecutionSession(await environment.acquire(request));
        } catch (error) {
          return executionBoundaryError(error, "Enforced execution environment acquisition failed.");
        }
      }
    };
  } catch (error) {
    return executionBoundaryError(error, "Enforced execution environment could not be created.");
  }
};
