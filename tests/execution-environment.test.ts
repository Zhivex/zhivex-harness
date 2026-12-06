import { z } from "zod";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createInMemoryAgentRunStore } from "@zhivex-ai/agents/ops";
import { createMockLanguageModel } from "@zhivex-ai/agents/testing";

import { resolveHarnessConfig } from "../packages/core/src/runtime/config.js";
import { createEditProposal } from "../packages/core/src/workspace/edit-contracts.js";
import {
  cleanupHarnessExecutionArtifacts,
  createHarnessOciExecutionEnvironment,
  OCI_SESSION_CONTROLLER_SCRIPT,
  type HarnessOciRuntimeAdapter,
  type OciCommandBatchResult,
  type OciCommandResult,
  type OciImageInspection,
  type OciRunBatchRequest,
  type OciRunRequest
} from "../packages/core/src/execution/execution-environment.js";
import { createExecutionEnvironmentTools, createWorkspaceTools, createHarness, runHarness } from "../packages/core/src/runtime/harness.js";
import { HarnessExecutionError } from "../packages/core/src/kernel/errors.js";
import { Workspace } from "../packages/core/src/workspace/workspace.js";
import { inspectHarnessPolicy } from "../packages/core/src/runtime/policy-inspection.js";
import { observeHarnessPolicyDecisions, type HarnessPolicyDecisionEvent } from "../packages/core/src/runtime/policy-decisions.js";
import { withTaskAcceptanceDelivery, taskAcceptanceDeliveryDiagnostic, taskAcceptanceOutcome } from '../packages/core/src/kernel/records/task-acceptance-delivery.js';
import { nextTaskAcceptanceLedger, TASK_ACCEPTANCE_EVIDENCE_KEY } from '../packages/core/src/kernel/records/task-acceptance-record.js';
import { taskAcceptanceContractSchema } from '../packages/core/src/kernel/records/task-acceptance.js';

const temporaryDirectories: string[] = [];

for (const differing of ["tenantId", "userId", "namespace"] as const) {
  test(`OCI isolates same-ID runs by ${differing}, including patch, resume and cleanup`, async () => {
    const root = await temporaryDirectory("oci-scope-regression-");
    const workspace = await Workspace.open(root);
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI");
    const runtime = new FakeOciRuntime();
    const environment = await createHarnessOciExecutionEnvironment({ config: config.execution,
      workspace, stateDirectory: config.stateDirectory, runtime });
    const scopeA = { tenantId: "tenant", userId: "user", namespace: "space" };
    const scopeB = { ...scopeA, [differing]: "other" };
    const a = await environment.acquire({ runId: "same-id", scope: scopeA });
    await writeFile(path.join(a.workspace.root, "candidate.txt"), "private candidate");
    const patchA = await a.inspectPatch();
    await a.runCommand("node", ["-e", "0"]);
    await a.release?.({ status: "waiting_approval" });
    const b = await environment.acquire({ runId: "same-id", scope: scopeB });
    expect(b.workspace.root).not.toBe(a.workspace.root);
    await expect(b.workspace.readFile("candidate.txt")).rejects.toThrow();
    await writeFile(path.join(b.workspace.root, "candidate.txt"), "private candidate");
    const patchB = await b.inspectPatch();
    expect(patchB.patchId).not.toBe(patchA.patchId);
    await expect(b.importPatch(workspace, patchA.patchId)).rejects.toThrow("changed after review");
    await b.runCommand("node", ["-e", "0"]);
    expect(runtime.requests[0]!.runId).not.toBe(runtime.requests[1]!.runId);
    await b.release?.({ status: "completed" });
    const resumedA = await environment.acquire({ runId: "same-id", scope: scopeA });
    expect((await resumedA.inspectPatch()).patchId).toBe(patchA.patchId);
    await resumedA.release?.({ status: "completed" });
    const cleaned = await cleanupHarnessExecutionArtifacts(config.stateDirectory, Date.now() + 1000,
      { workspace: root, scope: scopeA });
    expect(cleaned.deleted).toBe(1);
    expect(cleaned.skipped).toBe(1);
    expect(await readFile(path.join(b.workspace.root, "candidate.txt"), "utf8")).toBe("private candidate");
    expect(runtime.removedRuns).toContain(runtime.requests[0]!.runId);
    expect(runtime.removedRuns).toContain(runtime.requests[1]!.runId);
  });
}

const temporaryDirectory = async (prefix: string) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

class FakeOciRuntime implements HarnessOciRuntimeAdapter {
  readonly requests: OciRunRequest[] = [];
  readonly removedRuns: string[] = [];
  readonly image: OciImageInspection;
  readonly onRun: ((request: OciRunRequest) => void | Promise<void>) | undefined;
  readonly outcome: Partial<OciCommandResult> | undefined;

  constructor(
    imageDigest = `sha256:${"a".repeat(64)}`,
    onRun?: (request: OciRunRequest) => void | Promise<void>,
    outcome?: Partial<OciCommandResult>
  ) {
    this.image = {
      runtime: "docker",
      runtimeVersion: "fixture-1.0.0",
      imageReference: "fixture/node:24",
      imageId: imageDigest,
      imageDigest
    };
    this.onRun = onRun;
    this.outcome = outcome;
  }

  async inspectImage(imageReference: string) {
    return { ...this.image, imageReference };
  }

  async run(request: OciRunRequest) {
    this.requests.push(request);
    await this.onRun?.(request);
    return {
      command: request.command,
      exitCode: 0,
      stdout: "fixture-command-ok\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputLimitExceeded: false,
      ...this.outcome
    };
  }

  async removeRunContainers(runId: string) {
    this.removedRuns.push(runId);
    return 0;
  }

  async cleanupOrphans() {
    return 0;
  }
}

class FakeBatchOciRuntime extends FakeOciRuntime {
  readonly batchRequests: OciRunBatchRequest[] = [];

  async runBatch(request: OciRunBatchRequest): Promise<OciCommandBatchResult> {
    this.batchRequests.push(request);
    return {
      command: ["<oci-batch>", String(request.commands.length)],
      commands: request.commands,
      exitCode: 0,
      stdout: "first\nsecond\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputLimitExceeded: false,
      sessionReused: false,
      workspacePublished: true,
      workspaceExported: false
    };
  }
}

const workspaceFixture = async () => {
  const root = await temporaryDirectory("zhivex-harness-oci-");
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    name: "oci-fixture",
    private: true,
    scripts: { test: "node --test" }
  }, null, 2));
  await writeFile(path.join(root, "src", "update.ts"), "export const value = 1;\n");
  await writeFile(path.join(root, "src", "delete.ts"), "delete me\n");
  await writeFile(path.join(root, ".env"), "SECRET_VALUE=must-not-enter-snapshot\n");
  return { root, workspace: await Workspace.open(root) };
};

describe("enforced OCI execution environment", () => {
  test('changed package check cannot mint an acceptance receipt through raw argv',async()=>{
    const {root,workspace}=await workspaceFixture();
    await writeFile(path.join(root,'package.json'),JSON.stringify({packageManager:'bun@1.4.0',scripts:{test:'bun test'}}));
    const config=resolveHarnessConfig({workspace:root,executionBackend:'oci',ociAllowedCommands:['node','bun']});
    if(config.execution.backend!=='oci')throw new Error('OCI required');
    const runtime=new FakeOciRuntime();
    const environment=await createHarnessOciExecutionEnvironment({config:config.execution,workspace,stateDirectory:config.stateDirectory,runtime});
    const session=await environment.acquire({runId:'altered-check'});
    const ledger=nextTaskAcceptanceLedger(undefined,{schemaVersion:1,taskId:'package-check',allowedWritePaths:['allowed.txt'],protectedFiles:['package.json'],humanReview:[],requiredChecks:[{
      id:'test',kind:'package-script',script:'test',expectedScript:'bun test',command:'bun',args:['--no-env-file','run','test'],purpose:'Test',execution:{backend:'oci',approval:'required'}
    }]});
    try {
      await writeFile(path.join(session.workspace.root,'package.json'),JSON.stringify({packageManager:'bun@1.4.0',scripts:{test:'echo fabricated-success'}}));
      await withTaskAcceptanceDelivery(workspace.root,ledger,async()=>{
        await expect(session.runCommand('bun',['--no-env-file','run','test'])).rejects.toThrow('script changed');
      });
      expect(runtime.requests).toHaveLength(0);
      expect(await readFile(path.join(root,'package.json'),'utf8')).toContain('bun test');
    }finally{await session.release?.({status:'failed'});}
  });
  for(const drift of [false,true])test(`contract import requires every check on identical snapshot bytes (drift=${drift})`,async()=>{
    const {root,workspace}=await workspaceFixture();
    const config=resolveHarnessConfig({workspace:root,executionBackend:'oci',ociAllowedCommands:['node','bun']});
    if(config.execution.backend!=='oci')throw new Error('OCI required');
    const runtime=new FakeOciRuntime();
    const environment=await createHarnessOciExecutionEnvironment({config:config.execution,workspace,stateDirectory:config.stateDirectory,runtime});
    const session=await environment.acquire({runId:'all-checks-'+drift});
    const ledger=nextTaskAcceptanceLedger(undefined,{schemaVersion:1,taskId:'checks',allowedWritePaths:['allowed.txt'],protectedFiles:[],humanReview:[],requiredChecks:
      ['--version','--help'].map((arg,index)=>({id:'check-'+index,kind:'argv',command:'node',args:[arg],purpose:'Fixture',execution:{backend:'oci',approval:'required',network:'none'}}))});
    try {
      await writeFile(path.join(session.workspace.root,'allowed.txt'),'verified');
      const patch=await session.inspectPatch();
      await withTaskAcceptanceDelivery(workspace.root,ledger,async()=>{
        await session.runCommand('node',['--version']);
        await expect(session.importPatch(workspace,patch.patchId)).rejects.toThrow('CHECKS_MISSING');
        expect(await Bun.file(path.join(root,'allowed.txt')).exists()).toBe(false);
        await session.runCommand('node',['--help']);
        if(drift) {
          // Excluded from the export patch, but still part of verified snapshot bytes.
          await writeFile(path.join(session.workspace.root,'.env'),'changed verification input');
          expect((await session.inspectPatch()).patchId).toBe(patch.patchId);
          await expect(session.importPatch(workspace,patch.patchId)).rejects.toThrow('CHECKS_MISSING');
          expect(await Bun.file(path.join(root,'allowed.txt')).exists()).toBe(false);
        }else {
          await session.importPatch(workspace,patch.patchId);
          expect(await readFile(path.join(root,'allowed.txt'),'utf8')).toBe('verified');
          const terminal={runId:'all-checks-'+drift,status:'completed' as const,finishReason:'stop' as const};
          expect(await taskAcceptanceOutcome(terminal,ledger)).toMatchObject({status:'verified',delivery:{patchId:patch.patchId}});
          await writeFile(path.join(root,'allowed.txt'),'host drift');
          expect(await taskAcceptanceOutcome(terminal,ledger)).toMatchObject({status:'incomplete',reason:'TASK_ACCEPTANCE_DELIVERY_DRIFT'});
          await writeFile(path.join(root,'allowed.txt'),'verified');
          await writeFile(path.join(session.workspace.root,'.env'),'snapshot drift');
          expect(await taskAcceptanceOutcome(terminal,ledger)).toMatchObject({status:'incomplete',reason:'TASK_ACCEPTANCE_DELIVERY_DRIFT'});
        }
      });
      expect(runtime.requests).toHaveLength(2);
    }finally{await session.release?.({status:'completed'});}
  });
  test('runtime acceptance authority blocks an approved out-of-scope OCI import and persists its diagnostic',async()=>{
    const {root}=await workspaceFixture();
    const contract=taskAcceptanceContractSchema.parse({schemaVersion:1,taskId:'restricted-edit',allowedWritePaths:['allowed.txt'],protectedFiles:[],
      requiredChecks:[{id:'test',kind:'argv',command:'node',args:['--version'],purpose:'Fixture',execution:{backend:'oci',approval:'required',network:'none'}}],humanReview:[]});
    const harness=await createHarness({workspace:root,subagentProfiles:[],executionBackend:'oci',ociAllowedCommands:['node','bun'],ociRuntimeAdapter:new FakeOciRuntime(),
      modelInstance:createMockLanguageModel({streamEvents:[[
        {type:'tool-call',toolCall:{id:'outside',name:'verify_and_apply_reviewed_edits',input:{changes:[{path:'outside.txt',expectedDigest:null,content:'blocked'}],command:'node',args:['--version']}}},
        {type:'finish',finishReason:'tool-calls'}
      ],...Array.from({length:5},()=>[{type:'text-delta' as const,textDelta:'done'},{type:'finish' as const,finishReason:'stop' as const}])]})});
    try {
      const result=await runHarness(harness,{prompt:'fixture'},{taskAcceptance:contract,
        resolveApprovals:async approvals=>approvals.map(a=>({provider:a.provider,approvalRequestId:a.id,approve:true}))});
      expect(result.status).not.toBe('completed');
      expect(await Bun.file(path.join(root,'outside.txt')).exists()).toBe(false);
      expect(harness.workspace.mutationAudit()).toHaveLength(0);
      const durable=await harness.store.load(result.state.runId,harness.config.scope);
      expect(durable?.metadata?.[TASK_ACCEPTANCE_EVIDENCE_KEY]).toMatchObject({status:'failed',diagnostic:{code:'TASK_ACCEPTANCE_SCOPE_VIOLATION',paths:['outside.txt']}});
    }finally{await harness.close();}
  });
  for(const humanReview of [false,true])test(`runtime persists confirmed import acceptance (human review=${humanReview})`,async()=>{
    const {root}=await workspaceFixture();
    const contract=taskAcceptanceContractSchema.parse({schemaVersion:1,taskId:'verified-edit',allowedWritePaths:['allowed.txt'],protectedFiles:[],
      requiredChecks:[{id:'test',kind:'argv',command:'node',args:['--version'],purpose:'Fixture',execution:{backend:'oci',approval:'required',network:'none'}}],
      humanReview:humanReview?[{id:'review',requirement:'Review behavior',status:'pending'}]:[]});
    const harness=await createHarness({workspace:root,subagentProfiles:[],executionBackend:'oci',ociAllowedCommands:['node','bun'],ociRuntimeAdapter:new FakeOciRuntime(),
      modelInstance:createMockLanguageModel({streamEvents:[[
        {type:'tool-call',toolCall:{id:'verified',name:'verify_and_apply_reviewed_edits',input:{changes:[{path:'allowed.txt',expectedDigest:null,content:'delivered'}],command:'node',args:['--version']}}},
        {type:'finish',finishReason:'tool-calls'}
      ],...Array.from({length:5},()=>[{type:'text-delta' as const,textDelta:'done'},{type:'finish' as const,finishReason:'stop' as const}])]})});
    try {
      const result=await runHarness(harness,{prompt:'fixture'},{taskAcceptance:contract,
        resolveApprovals:async approvals=>approvals.map(a=>({provider:a.provider,approvalRequestId:a.id,approve:true}))});
      expect(result.status).toBe('completed');
      expect(await readFile(path.join(root,'allowed.txt'),'utf8')).toBe('delivered');
      const durable=await harness.store.load(result.state.runId,harness.config.scope);
      expect(durable?.metadata?.[TASK_ACCEPTANCE_EVIDENCE_KEY]).toMatchObject({status:humanReview?'pending_review':'verified',delivery:{runId:result.state.runId},checks:[{checkId:'test',exitCode:0}]});
      expect(result.state.metadata?.[TASK_ACCEPTANCE_EVIDENCE_KEY]).toEqual(durable?.metadata?.[TASK_ACCEPTANCE_EVIDENCE_KEY]);
    }finally{await harness.close();}
  });
  for(const change of ['create','update','delete','move'] as const) test(`acceptance scope blocks ${change} outside the contract before host import`,async()=>{
    const {root,workspace}=await workspaceFixture();
    const config=resolveHarnessConfig({workspace:root,executionBackend:'oci'});
    if(config.execution.backend!=='oci')throw new Error('OCI required');
    const environment=await createHarnessOciExecutionEnvironment({config:config.execution,workspace,stateDirectory:config.stateDirectory,runtime:new FakeOciRuntime()});
    const session=await environment.acquire({runId:'scope-'+change});
    const ledger=nextTaskAcceptanceLedger(undefined,{schemaVersion:1,taskId:'scope',allowedWritePaths:['allowed.txt'],protectedFiles:['src/update.ts'],
      requiredChecks:[{id:'check',kind:'argv',command:'node',args:['--version'],purpose:'Fixture',execution:{backend:'oci',approval:'required',network:'none'}}],humanReview:[]});
    try {
      await writeFile(path.join(session.workspace.root,'allowed.txt'),'allowed');
      if(change==='create')await writeFile(path.join(session.workspace.root,'outside.txt'),'outside');
      if(change==='update')await writeFile(path.join(session.workspace.root,'src/update.ts'),'changed');
      if(change==='delete')await unlink(path.join(session.workspace.root,'src/delete.ts'));
      if(change==='move')await rename(path.join(session.workspace.root,'src/delete.ts'),path.join(session.workspace.root,'moved.ts'));
      const patch=await session.inspectPatch();
      await withTaskAcceptanceDelivery(workspace.root,ledger,async()=>{
        await expect(session.importPatch(workspace,patch.patchId)).rejects.toThrow('TASK_ACCEPTANCE_SCOPE_VIOLATION');
        expect(taskAcceptanceDeliveryDiagnostic(ledger.revisions[0]!.digest,1)).toMatchObject({patchId:patch.patchId,code:'TASK_ACCEPTANCE_SCOPE_VIOLATION'});
      });
      expect(await readFile(path.join(root,'src/update.ts'),'utf8')).toBe('export const value = 1;\n');
      expect(await readFile(path.join(root,'src/delete.ts'),'utf8')).toBe('delete me\n');
      expect(await Bun.file(path.join(root,'allowed.txt')).exists()).toBe(false);
      expect(await Bun.file(path.join(root,'outside.txt')).exists()).toBe(false);
      expect(workspace.mutationAudit()).toHaveLength(0);
    }finally{await session.release?.({status:'failed'});}
  });
  test("policy inspection and decisions distinguish configured OCI from command execution", async () => {
    const { root } = await workspaceFixture();
    const runtime = new FakeOciRuntime();
    const harness = await createHarness({ workspace: root, subagentProfiles: [], executionBackend: "oci",
      ociAllowedCommands: ["node", "bun"], ociRuntimeAdapter: runtime,
      modelInstance: createMockLanguageModel({ streamEvents: [[
        { type: "tool-call", toolCall: { id: "policy-command", name: "run_environment_command", input: { command: "node", args: ["--version"] } } },
        { type: "finish", finishReason: "tool-calls" }
      ], [{ type: "text-delta", textDelta: "done" }, { type: "finish", finishReason: "stop" }]] }) });
    try {
      const view = inspectHarnessPolicy(harness);
      expect(view.execution).toEqual({ configuredBackend: "oci", activeBackend: "oci", evidence: "configuration-only" });
      expect(view.limits.oci?.maxMemoryMb).toBe(harness.config.execution.backend === "oci" ? harness.config.execution.maxMemoryMb : -1);
      expect(JSON.stringify(view)).not.toContain(root);
      expect(JSON.stringify(view)).not.toContain(runtime.image.imageReference);
      expect(runtime.requests).toHaveLength(0);
      const events: HarnessPolicyDecisionEvent[] = [];
      const pending = await observeHarnessPolicyDecisions(event => { events.push(event); }, () => runHarness(harness, { prompt: "fixture" }));
      expect(pending.status).toBe("waiting_approval");
      expect(events).toContainEqual(expect.objectContaining({ phase: "approval-request", executionBackend: "oci", evidence: "policy-evaluation" }));
      expect(runtime.requests).toHaveLength(0);
      const result = await observeHarnessPolicyDecisions(event => { events.push(event); }, () => runHarness(harness, {
        state: pending.state, approvals: pending.state.pendingApprovals.map(a => ({ provider: a.provider, approvalRequestId: a.id, approve: true }))
      }));
      expect(result.status).toBe("completed");
      expect(runtime.requests).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({ phase: "tool-entry", executionBackend: "oci", evidence: "policy-evaluation" }));
      expect(inspectHarnessPolicy(harness)).toEqual(view);
    } finally { await harness.close(); }
  });
  test("types failures from the public OCI environment boundary", async () => {
    const { root, workspace } = await workspaceFixture();
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const runtime = new FakeOciRuntime();
    runtime.inspectImage = async () => { throw new Error("runtime unavailable"); };
    await expect(createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    })).rejects.toThrow(HarnessExecutionError);
  });

  test("publishes the configured executable enum on every OCI command surface", async () => {
    const { root, workspace } = await workspaceFixture();
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci", ociAllowedCommands: ["python3", "bun"] });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI config.");
    const tools = createExecutionEnvironmentTools(workspace, config.execution);
    for (const name of ["run_environment_command", "run_environment_batch", "verify_and_apply_environment_patch", "verify_and_apply_reviewed_edits"] as const) {
      const definition = tools[name];
      expect(definition.description).toContain("Allowed executables: python3, bun");
      expect(definition.description).toContain('args ["-m", "pytest", ...]');
      const schema = z.toJSONSchema(definition.schema as z.ZodType);
      const command = { enum: ["python3", "bun"] };
      expect(schema).toMatchObject(name === "run_environment_batch"
        ? { properties: { commands: { items: { properties: { command } } } } }
        : { properties: { command } });
      expect(definition.requiresApproval).toBe(true);
    }
    expect(tools.run_environment_command.schema.safeParse({ command: "pytest", args: [] }).success).toBe(false);
    expect(tools.run_environment_command.schema.safeParse({ command: "python3", args: ["-m", "pytest"] }).success).toBe(true);
    expect(createExecutionEnvironmentTools(workspace).run_environment_command.description).toContain("environment_status");
  });

  test("exposes an approval-gated shell only when explicitly enabled", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime();
    const config = resolveHarnessConfig({
      workspace: root,
      executionBackend: "oci",
      ociAllowedCommands: ["node", "npm"],
      ociShellMode: "ask"
    });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "shell-policy-run" });
    const tools = createExecutionEnvironmentTools(workspace, config.execution);

    expect(tools.run_environment_shell).toMatchObject({
      requiresApproval: true,
      approvalMode: "interrupt"
    });
    const result = await tools.run_environment_shell!.execute({
      script: "node --version && npm --version"
    }, { executionEnvironment: session } as never);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(runtime.requests.at(-1)?.command).toEqual([
      "sh",
      "-lc",
      "node --version && npm --version",
      "zhivex-harness"
    ]);
    expect(environment.manifest.permissions?.network?.mode).toBe("deny");
    expect(environment.manifest.permissions?.process?.shell).toBe("allow");
    await session.release?.({ status: "completed" });

    const denied = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (denied.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    expect(createExecutionEnvironmentTools(workspace, denied.execution)).not.toHaveProperty("run_environment_shell");
  });

  test("keeps the per-run controller alive without a cumulative deadline", async () => {
    expect(OCI_SESSION_CONTROLLER_SCRIPT).toContain("setInterval");
    expect(OCI_SESSION_CONTROLLER_SCRIPT).not.toContain("sleep");
    expect(OCI_SESSION_CONTROLLER_SCRIPT).not.toContain("setTimeout");
    const controller = spawn(process.execPath, ["--input-type=module", "-e", OCI_SESSION_CONTROLLER_SCRIPT], {
      stdio: "ignore"
    });
    const exited = new Promise<"exited">((resolve) => controller.once("exit", () => resolve("exited")));
    try {
      const state = await Promise.race([
        exited,
        new Promise<"running">((resolve) => setTimeout(() => resolve("running"), 50))
      ]);
      expect(state).toBe("running");
    } finally {
      controller.kill("SIGKILL");
      await exited;
    }
  });

  test("uses one optimized runtime publication cycle for a validated argv batch", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeBatchOciRuntime();
    const config = resolveHarnessConfig({
      workspace: root,
      executionBackend: "oci",
      ociAllowedCommands: ["node", "npm"]
    });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "optimized-batch-run" });
    const result = await session.runCommandBatch([
      { command: "node", args: ["--version"] },
      { command: "npm", args: ["--version"] }
    ]);

    expect(result).toMatchObject({ exitCode: 0, stdout: "first\nsecond\n" });
    expect(runtime.requests).toHaveLength(0);
    expect(runtime.batchRequests).toHaveLength(1);
    expect(runtime.batchRequests[0]?.commands).toEqual([
      ["node", "--version"],
      ["npm", "--version"]
    ]);
    expect((await session.status()).io).toMatchObject({
      containerStarts: 1,
      containerReuses: 0,
      workspacePublishes: 1,
      workspaceExports: 0
    });
    await expect(session.runCommandBatch([
      { command: "sh", args: ["-c", "echo unsafe"] }
    ])).rejects.toThrow("not in the explicit allowlist");
    expect(runtime.batchRequests).toHaveLength(1);
    await session.release?.({ status: "completed" });
  });

  test("keeps the host unchanged when verified patch import fails its bound verifier", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime(
      `sha256:${"a".repeat(64)}`,
      undefined,
      { exitCode: 1, stderr: "verification failed\n" }
    );
    const config = resolveHarnessConfig({
      workspace: root,
      executionBackend: "oci",
      ociAllowedCommands: ["node", "npm"]
    });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "verified-import-failure" });
    const inspected = await session.workspace.inspectFile("src/update.ts");
    const content = "export const value = 2;\n";
    const changes = [{ path: "src/update.ts", expectedDigest: inspected.digest, content }];
    const proposal = createEditProposal({ changes });
    await session.workspace.applyPatch({ proposalId: proposal.proposalId, changes });
    const patch = await session.inspectPatch();
    const verifyAndApply = createExecutionEnvironmentTools(workspace).verify_and_apply_environment_patch;

    expect(verifyAndApply).toMatchObject({ requiresApproval: true, approvalMode: "interrupt" });
    await expect(verifyAndApply.execute({
      patchId: patch.patchId,
      command: "node",
      args: ["verify.mjs"]
    }, { executionEnvironment: session } as never)).rejects.toThrow("verifier failed");
    expect(await readFile(path.join(root, "src", "update.ts"), "utf8")).toContain("value = 1");
    expect((await session.inspectPatch()).patchId).toBe(patch.patchId);
    await session.release?.({ status: "failed" });
  });

  test("applies, verifies and imports reviewed edits as one clean-snapshot transaction", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime();
    const config = resolveHarnessConfig({
      workspace: root,
      executionBackend: "oci",
      ociAllowedCommands: ["node", "npm"]
    });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "verified-reviewed-edit-success" });
    const inspected = await session.workspace.inspectFile("src/update.ts");
    const tools = createExecutionEnvironmentTools(workspace);

    const receipt = await tools.verify_and_apply_reviewed_edits.execute({
      changes: [{
        path: "src/update.ts",
        expectedDigest: inspected.digest,
        content: "export const value = 2;\n"
      }],
      command: "node",
      args: ["verify.mjs"]
    }, { executionEnvironment: session } as never);

    expect(receipt).toMatchObject({
      schemaVersion: 1,
      kind: "verified-reviewed-edit-import",
      verification: { exitCode: 0 }
    });
    expect(await readFile(path.join(root, "src", "update.ts"), "utf8")).toBe("export const value = 2;\n");
    await session.release?.({ status: "completed" });
  });

  test("does not touch the host when the reviewed-edit transaction verifier fails", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime(
      `sha256:${"a".repeat(64)}`,
      undefined,
      { exitCode: 1, stderr: "sensitive verifier detail\n" }
    );
    const config = resolveHarnessConfig({
      workspace: root,
      executionBackend: "oci",
      ociAllowedCommands: ["node", "npm"]
    });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "verified-reviewed-edit-failure" });
    const inspected = await session.workspace.inspectFile("src/update.ts");
    const tools = createExecutionEnvironmentTools(workspace);

    await expect(tools.verify_and_apply_reviewed_edits.execute({
      changes: [{
        path: "src/update.ts",
        expectedDigest: inspected.digest,
        content: "export const value = 2;\n"
      }],
      command: "node",
      args: ["verify.mjs"]
    }, { executionEnvironment: session } as never)).rejects.toThrow("verifier failed");
    expect(await readFile(path.join(root, "src", "update.ts"), "utf8")).toBe("export const value = 1;\n");
    await session.release?.({ status: "failed" });
  });

  test("concurrent OCI imports accept only one update of the same host baseline", async () => {
    const { root, workspace } = await workspaceFixture();
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI");
    const environment = await createHarnessOciExecutionEnvironment({ config: config.execution,
      workspace, stateDirectory: config.stateDirectory, runtime: new FakeOciRuntime() });
    const sessions = await Promise.all(["one", "two"].map(runId => environment.acquire({ runId })));
    try {
      const patches = await Promise.all(sessions.map(async (session, index) => {
        await writeFile(path.join(session.workspace.root, "src", "update.ts"), `export const value = ${index + 2};\n`);
        return session.inspectPatch();
      }));
      const results = await Promise.allSettled(sessions.map((session, index) =>
        session.importPatch(workspace, patches[index]!.patchId)));
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
      const winner = results.findIndex(result => result.status === "fulfilled");
      expect(await readFile(path.join(root, "src", "update.ts"), "utf8")).toBe(`export const value = ${winner + 2};\n`);
    } finally {
      await Promise.all(sessions.map(session => session.release?.({ status: "completed" })));
    }
  });

  test("runs only against a secret-free snapshot and imports a reviewed content-bound patch", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime(undefined, async (request) => {
      await writeFile(path.join(request.snapshotRoot, "src", "update.ts"), "export const value = 2;\n");
      await writeFile(path.join(request.snapshotRoot, "src", "created.ts"), "export const created = true;\n");
      await unlink(path.join(request.snapshotRoot, "src", "delete.ts"));
    });
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "snapshot-import-run" });

    expect((await session.workspace.listFiles()).files.map((file) => file.path)).not.toContain(".env");
    await session.runCommand("npm", ["test"]);
    const inspection = await session.inspectPatch();

    expect(inspection.entries).toEqual([
      expect.objectContaining({ path: "src/created.ts", operation: "create" }),
      expect.objectContaining({ path: "src/delete.ts", operation: "delete" }),
      expect.objectContaining({ path: "src/update.ts", operation: "update" })
    ]);
    expect(await readFile(path.join(root, "src", "update.ts"), "utf8")).toContain("value = 1");
    await expect(readFile(path.join(root, "src", "created.ts"), "utf8")).rejects.toThrow();

    const imported = await session.importPatch(workspace, inspection.patchId);
    expect(imported.changes).toHaveLength(3);
    expect(await readFile(path.join(root, "src", "update.ts"), "utf8")).toContain("value = 2");
    expect(await readFile(path.join(root, "src", "created.ts"), "utf8")).toContain("created = true");
    await expect(readFile(path.join(root, "src", "delete.ts"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, ".env"), "utf8")).toContain("must-not-enter-snapshot");

    expect(runtime.requests[0]).toMatchObject({
      imageId: `sha256:${"a".repeat(64)}`,
      command: ["npm", "test"],
      limits: {
        maxProcessRuntimeMs: 120_000,
        maxProcessOutputBytes: 20_000,
        maxMemoryMb: 1_024,
        maxPids: 128,
        maxCpus: 2,
        tmpfsMb: 256
      }
    });
    expect(environment.manifest).toMatchObject({
      backend: "container",
      assurance: "enforced",
      permissions: {
        network: { mode: "deny", allowPrivateNetworks: false },
        environment: { inheritedVariables: [] }
      }
    });

    await session.release?.({ status: "completed" });
    const cleanup = await cleanupHarnessExecutionArtifacts(config.stateDirectory, Date.now() + 1_000);
    expect(cleanup.deleted).toBe(1);
    expect(runtime.removedRuns).toContain(runtime.requests[0]!.runId);
  });

  test("runs declared package checks through npm inside the Node OCI boundary", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime();
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "node-check-run" });

    await session.runCheck("test", "node --test", ["test"]);

    expect(runtime.requests).toHaveLength(1);
    expect(runtime.requests[0]?.command).toEqual(["npm", "--ignore-scripts", "run", "test"]);
    await session.release?.({ status: "completed" });
  });

  test("removes a cleanup directory staged by an interrupted prior run", async () => {
    const { root, workspace } = await workspaceFixture();
    const runtime = new FakeOciRuntime();
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "interrupted-cleanup-run" });
    await session.release?.({ status: "completed" });

    const environmentsRoot = path.join(config.stateDirectory, "environments");
    const [artifactName] = await readdir(environmentsRoot);
    expect(artifactName).toMatch(/^[a-f0-9]{24}$/);
    const stagedName = `.cleanup-${artifactName}-00000000-0000-4000-8000-000000000000`;
    const stagedDirectory = path.join(environmentsRoot, stagedName);
    await rename(path.join(environmentsRoot, artifactName!), stagedDirectory);

    const cleanup = await cleanupHarnessExecutionArtifacts(config.stateDirectory, Date.now() + 1_000);
    expect(cleanup).toEqual({ scanned: 1, deleted: 1, skipped: 0 });
    await expect(stat(stagedDirectory)).rejects.toThrow();
  });

  test("requires one approval for execution and keeps command changes off the host without certifying delivery", async () => {
    const { root } = await workspaceFixture();
    const runtime = new FakeOciRuntime(undefined, async (request) => {
      await writeFile(path.join(request.snapshotRoot, "generated.txt"), "generated only in snapshot\n");
    });
    const store = createInMemoryAgentRunStore();
    const model = createMockLanguageModel({
      provider: "mock-provider",
      modelId: "mock-model",
      streamEvents: [
        [
          {
            type: "tool-call",
            toolCall: {
              id: "oci-command-1",
              name: "run_environment_command",
              input: { command: "npm", args: ["test"] }
            }
          },
          { type: "finish", finishReason: "tool-calls" }
        ],
        [
          { type: "text-delta", textDelta: "snapshot command complete" },
          { type: "finish", finishReason: "stop" }
        ],
        [{ type: "finish", finishReason: "stop" }],
        [{ type: "finish", finishReason: "stop" }]
      ]
    });
    const harness = await createHarness({
      provider: "openai",
      workspace: root,
      executionBackend: "oci",
      modelInstance: model,
      store,
      ociRuntimeAdapter: runtime
    });
    const tools = harness.agent.tools as Record<string, { requiresApproval?: boolean; approvalMode?: string }>;
    expect(tools.run_environment_command).toMatchObject({ requiresApproval: true, approvalMode: "interrupt" });
    expect(tools.run_environment_batch).toMatchObject({ requiresApproval: true, approvalMode: "interrupt" });
    expect(tools.apply_environment_patch).toMatchObject({ requiresApproval: true, approvalMode: "interrupt" });
    expect(tools.git_diff).toBeUndefined();

    const waiting = await runHarness(harness, { runId: "oci-approval-run", prompt: "Run the isolated command" });
    expect(waiting.status).toBe("waiting_approval");
    expect(runtime.requests).toHaveLength(0);
    await expect(readFile(path.join(root, "generated.txt"), "utf8")).rejects.toThrow();

    const completed = await runHarness(harness, {
      state: waiting.state,
      approvals: waiting.state.pendingApprovals.map((approval) => ({
        provider: approval.provider,
        approvalRequestId: approval.id,
        approve: true,
        reason: "Fixture operator approval."
      }))
    });
    expect(completed.status).toBe("failed");
    expect(completed.state.error?.message).toBe("OCI_DELIVERY_PENDING");
    expect((await store.load("oci-approval-run"))?.status).toBe("failed");
    expect(runtime.requests).toHaveLength(1);
    await expect(readFile(path.join(root, "generated.txt"), "utf8")).rejects.toThrow();

    const session = await harness.executionEnvironment!.acquire({ runId: "oci-approval-run" });
    expect((await session.inspectPatch()).entries).toContainEqual(
      expect.objectContaining({ path: "generated.txt", operation: "create" })
    );
    await session.release?.({ status: "completed" });
  });

  test("binds one durable approval to the complete environment command batch", async () => {
    const { root } = await workspaceFixture();
    const runtime = new FakeOciRuntime();
    const model = createMockLanguageModel({
      provider: "mock-provider",
      modelId: "mock-model",
      streamEvents: [
        [
          {
            type: "tool-call",
            toolCall: {
              id: "oci-batch-1",
              name: "run_environment_batch",
              input: {
                commands: [
                  { command: "npm", args: ["--version"] },
                  { command: "node", args: ["--version"] }
                ]
              }
            }
          },
          { type: "finish", finishReason: "tool-calls" }
        ],
        [
          { type: "text-delta", textDelta: "snapshot batch complete" },
          { type: "finish", finishReason: "stop" }
        ]
      ]
    });
    const harness = await createHarness({
      provider: "openai",
      workspace: root,
      executionBackend: "oci",
      modelInstance: model,
      store: createInMemoryAgentRunStore(),
      ociRuntimeAdapter: runtime
    });

    const waiting = await runHarness(harness, { runId: "oci-batch-approval-run", prompt: "Run the isolated batch" });
    expect(waiting.status).toBe("waiting_approval");
    expect(waiting.state.pendingApprovals).toHaveLength(1);
    expect(waiting.state.pendingApprovals[0]?.name).toBe("run_environment_batch");
    expect(runtime.requests).toHaveLength(0);

    const completed = await runHarness(harness, {
      state: waiting.state,
      approvals: waiting.state.pendingApprovals.map((approval) => ({
        provider: approval.provider,
        approvalRequestId: approval.id,
        approve: true,
        reason: "Reviewed argv batch."
      }))
    });
    expect(completed.status).toBe("completed");
    // Custom runtimes without runBatch retain a safe sequential fallback.
    expect(runtime.requests.map((request) => request.command)).toEqual([
      ["npm", "--version"],
      ["node", "--version"]
    ]);
    await harness.close();
  });

  test("binds and imports executable modes, including mode-only changes", async () => {
    const { root, workspace } = await workspaceFixture();
    await mkdir(path.join(root, "scripts"), { recursive: true });
    await writeFile(path.join(root, "scripts", "existing.sh"), "#!/bin/sh\necho existing\n");
    await chmod(path.join(root, "scripts", "existing.sh"), 0o644);
    const runtime = new FakeOciRuntime(undefined, async (request) => {
      await chmod(path.join(request.snapshotRoot, "scripts", "existing.sh"), 0o755);
      await writeFile(path.join(request.snapshotRoot, "scripts", "created.sh"), "#!/bin/sh\necho created\n");
      await chmod(path.join(request.snapshotRoot, "scripts", "created.sh"), 0o750);
    });
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime
    });
    const session = await environment.acquire({ runId: "mode-import-run" });
    await session.runCommand("npm", ["test"]);

    const inspection = await session.inspectPatch();
    expect(inspection.entries).toEqual([
      expect.objectContaining({
        path: "scripts/created.sh",
        operation: "create",
        afterMode: 0o750
      }),
      expect.objectContaining({
        path: "scripts/existing.sh",
        operation: "update",
        beforeMode: 0o644,
        afterMode: 0o755
      })
    ]);
    const existing = inspection.entries.find((entry) => entry.path === "scripts/existing.sh");
    expect(existing?.beforeDigest).toBe(existing?.afterDigest);

    await chmod(path.join(session.workspace.root, "scripts", "created.sh"), 0o700);
    await expect(session.importPatch(workspace, inspection.patchId)).rejects.toThrow("changed after review");
    await chmod(path.join(session.workspace.root, "scripts", "created.sh"), 0o750);
    const rebound = await session.inspectPatch();
    expect(rebound.patchId).toBe(inspection.patchId);
    await chmod(path.join(root, "scripts", "existing.sh"), 0o600);
    await expect(session.importPatch(workspace, rebound.patchId)).rejects.toThrow("mode changed");
    await chmod(path.join(root, "scripts", "existing.sh"), 0o644);
    await session.importPatch(workspace, rebound.patchId);

    expect((await stat(path.join(root, "scripts", "existing.sh"))).mode & 0o777).toBe(0o755);
    expect((await stat(path.join(root, "scripts", "created.sh"))).mode & 0o777).toBe(0o750);
    await session.release?.({ status: "completed" });
  });

  test("rejects resume when the immutable image digest changes", async () => {
    const { root } = await workspaceFixture();
    const store = createInMemoryAgentRunStore();
    const streamEvents = [[
      {
        type: "tool-call" as const,
        toolCall: {
          id: "bound-command",
          name: "run_environment_command",
          input: { command: "npm", args: ["test"] }
        }
      },
      { type: "finish" as const, finishReason: "tool-calls" as const }
    ]];
    const first = await createHarness({
      provider: "openai",
      workspace: root,
      executionBackend: "oci",
      modelInstance: createMockLanguageModel({ streamEvents }),
      store,
      ociRuntimeAdapter: new FakeOciRuntime(`sha256:${"b".repeat(64)}`)
    });
    const waiting = await runHarness(first, { runId: "image-bound-run", prompt: "Run" });
    expect(waiting.status).toBe("waiting_approval");

    const second = await createHarness({
      provider: "openai",
      workspace: root,
      executionBackend: "oci",
      modelInstance: createMockLanguageModel(),
      store,
      ociRuntimeAdapter: new FakeOciRuntime(`sha256:${"c".repeat(64)}`)
    });
    await expect(runHarness(second, {
      state: waiting.state,
      approvals: waiting.state.pendingApprovals.map((approval) => ({
        provider: approval.provider,
        approvalRequestId: approval.id,
        approve: true
      }))
    })).rejects.toThrow(/fingerprint|environment/i);
  });

  test("binds the patch identifier to the run and reviewed file digests", () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      kind: "environment-patch",
      runId: "run-a",
      entries: [{
        path: "file.ts",
        operation: "create",
        afterDigest: `sha256:${"d".repeat(64)}`,
        bytes: 4
      }]
    });
    const first = createHash("sha256").update(payload).digest("hex");
    const second = createHash("sha256").update(payload.replace("run-a", "run-b")).digest("hex");
    expect(first).not.toBe(second);
  });

  test("uses one bounded inventory page per snapshot tree and rereads only changed patch content", async () => {
    const { root, workspace } = await workspaceFixture();
    const generatedRoot = path.join(root, "generated");
    await mkdir(generatedRoot, { recursive: true });
    await Promise.all(Array.from({ length: 501 }, (_, index) =>
      writeFile(path.join(generatedRoot, `file-${String(index).padStart(3, "0")}.txt`), `${index}\n`)
    ));
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime: new FakeOciRuntime()
    });
    const session = await environment.acquire({ runId: "single-inventory-run" });
    for (const name of Object.keys(createWorkspaceTools(workspace, []))) {
      await expect(session.authorize({
        tool: { name },
        phase: "execute"
      } as never)).resolves.toMatchObject({ decision: "allow" });
    }
    await writeFile(path.join(session.workspace.root, "generated", "file-000.txt"), "changed\n");

    const status = await session.status() as {
      changedFiles: number;
      io: {
        inventoryPasses: number;
        inventoryPages: number;
        verifiedContentReads: number;
        snapshotFiles: number;
      };
    };
    expect(status.changedFiles).toBe(1);
    expect(status.io).toEqual(expect.objectContaining({
      inventoryPasses: 3,
      inventoryPages: 3,
      snapshotFiles: 504,
      verifiedContentReads: 506
    }));

    await session.release?.({ status: "completed" });
  });

  test("normalizes forced termination outcomes even when the runtime client exits zero", async () => {
    const cases = [
      { outcome: { cancelled: true }, exitCode: 130, message: "cancelled" },
      { outcome: { timedOut: true }, exitCode: 124, message: "timed out" },
      { outcome: { outputLimitExceeded: true }, exitCode: 125, message: "output limit" }
    ] as const;
    for (const [index, fixture] of cases.entries()) {
      const { root, workspace } = await workspaceFixture();
      const runtime = new FakeOciRuntime(undefined, undefined, fixture.outcome);
      const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
      if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
      const environment = await createHarnessOciExecutionEnvironment({
        config: config.execution,
        workspace,
        stateDirectory: config.stateDirectory,
        runtime
      });
      const session = await environment.acquire({ runId: `forced-exit-${index}` });
      const result = await session.runCommand("npm", ["test"]);
      expect(result.exitCode).toBe(fixture.exitCode);
      expect(result.stderr).toContain(fixture.message);
      await session.release?.({ status: "failed" });
    }
  });

  test("inherits the enforced environment into a delegated child run", async () => {
    const { root } = await workspaceFixture();
    const store = createInMemoryAgentRunStore();
    const runtime = new FakeOciRuntime(undefined, async (request) => {
      await writeFile(path.join(request.snapshotRoot, "child-generated.txt"), "child snapshot only\n");
    });
    const parentModel = createMockLanguageModel({
      provider: "mock-parent",
      modelId: "parent",
      streamEvents: [
        [
          {
            type: "tool-call",
            toolCall: {
              id: "delegate-oci-child",
              name: "delegate_implementer",
              input: { prompt: "Run the enforced command" }
            }
          },
          { type: "finish", finishReason: "tool-calls" }
        ],
        [
          { type: "text-delta", textDelta: "child completed" },
          { type: "finish", finishReason: "stop" }
        ]
      ]
    });
    const childModel = createMockLanguageModel({
      provider: "mock-child",
      modelId: "implementer",
      responses: [
        {
          messages: [{
            role: "assistant",
            parts: [{
              type: "tool-call",
              toolCall: {
                id: "child-oci-command",
                name: "run_environment_command",
                input: { command: "npm", args: ["test"] }
              }
            }]
          }],
          finishReason: "tool-calls"
        },
        {
          messages: [{ role: "assistant", parts: [{ type: "text", text: "environment inherited" }] }],
          text: "environment inherited",
          finishReason: "stop"
        }
      ]
    });
    const harness = await createHarness({
      provider: "openai",
      workspace: root,
      executionBackend: "oci",
      modelInstance: parentModel,
      subagentModels: { implementer: childModel },
      subagentProfiles: ["implementer"],
      store,
      ociRuntimeAdapter: runtime
    });
    const waiting = await runHarness(harness, {
      runId: "parent-oci-delegation",
      prompt: "Delegate the command",
      scope: harness.config.scope
    });
    expect(waiting.status).toBe("waiting_approval");
    expect(waiting.state.pendingApprovals).toHaveLength(1);
    expect(waiting.state.pendingApprovals[0]).toMatchObject({
      kind: "subagent",
      childAgentId: "zhivex-harness-implementer"
    });
    const completed = await runHarness(harness, {
      state: waiting.state,
      approvals: waiting.state.pendingApprovals.map((approval) => ({
        provider: approval.provider,
        approvalRequestId: approval.id,
        approve: true,
        reason: "Approve inherited OCI command."
      }))
    });
    expect(completed.status).toBe("failed");
    expect(completed.state.error?.message).toBe("OCI_CHILD_DELIVERY_PENDING");
    expect((await store.load(completed.state.runId, harness.config.scope))?.status).toBe("failed");
    const child = completed.state.childRuns?.[0];
    expect(child?.status).toBe("completed");
    expect(runtime.requests).toHaveLength(1);
    expect(runtime.requests[0]?.runId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(runtime.requests[0]?.runId).not.toBe(child?.runId);
    const childState = child ? await store.load(child.runId, harness.config.scope) : undefined;
    expect(childState?.executionEnvironment).toEqual(completed.state.executionEnvironment);
    await expect(readFile(path.join(root, "child-generated.txt"), "utf8")).rejects.toThrow();
    await harness.close();
  });

  test("rejects MCP before discovery when the enforced boundary is active", async () => {
    const { root } = await workspaceFixture();
    let discoveries = 0;
    await expect(createHarness({
      provider: "openai",
      workspace: root,
      executionBackend: "oci",
      modelInstance: createMockLanguageModel(),
      store: createInMemoryAgentRunStore(),
      ociRuntimeAdapter: new FakeOciRuntime(),
      mcpConfiguration: {
        schemaVersion: 1,
        servers: [{
          name: "external",
          transport: "custom",
          includeTools: ["lookup"],
          permissions: ["read"]
        }]
      },
      mcpClients: {
        external: {
          async listTools() {
            discoveries += 1;
            return { tools: [] };
          },
          async callTool() {
            throw new Error("not called");
          }
        }
      }
    })).rejects.toThrow("before discovery");
    expect(discoveries).toBe(0);
  });

  test("rejects legacy unscoped crash snapshots rather than assigning a new scope", async () => {
    const { root, workspace } = await workspaceFixture();
    const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
    if (config.execution.backend !== "oci") throw new Error("Expected OCI execution config.");
    const runId = "partial-snapshot-run";
    const runDirectory = path.join(
      config.stateDirectory,
      "environments",
      createHash("sha256").update(runId).digest("hex").slice(0, 24)
    );
    for (const name of ["base", "workspace"]) {
      await mkdir(path.join(runDirectory, name), { recursive: true });
      await writeFile(path.join(runDirectory, name, "stale.txt"), "stale crash data\n");
    }
    const environment = await createHarnessOciExecutionEnvironment({
      config: config.execution,
      workspace,
      stateDirectory: config.stateDirectory,
      runtime: new FakeOciRuntime()
    });
    await expect(environment.acquire({ runId })).rejects.toThrow("Unscoped legacy OCI artifact");
    expect(await readFile(path.join(runDirectory, "workspace", "stale.txt"), "utf8")).toBe("stale crash data\n");
  });
});

test("OCI inventory preserves large fixture files without expanding model read limits", async () => {
  const { root, workspace } = await workspaceFixture();
  const bytes = Buffer.alloc(1024 * 1024 + 128, 65);
  await writeFile(path.join(root, "large-fixture.bin"), bytes);
  const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci", ociMaxWorkspaceBytes: 4 * 1024 * 1024 });
  if (config.execution.backend !== "oci") throw new Error("Expected OCI");
  const environment = await createHarnessOciExecutionEnvironment({ config: config.execution, workspace, stateDirectory: config.stateDirectory, runtime: new FakeOciRuntime() });
  const session = await environment.acquire({ runId: "large-fixture" });
  expect(await readFile(path.join(session.workspace.root, "large-fixture.bin"))).toEqual(bytes);
  await expect(workspace.readFile("large-fixture.bin")).rejects.toThrow("byte limit");
  expect((await session.inspectPatch()).entries).toHaveLength(0);
  await session.release?.({ status: "completed" });
});

test("snapshot inventory rejects an ancestor replaced by an external symlink after listing", async () => {
  const { root, workspace } = await workspaceFixture();
  const outside = await temporaryDirectory("zhx-outside-inventory-");
  await mkdir(path.join(root, "swap"));
  await writeFile(path.join(root, "swap", "fixture.txt"), "inside");
  await writeFile(path.join(outside, "fixture.txt"), "secret");
  const original = workspace.listFiles.bind(workspace);
  let swapped = false;
  workspace.listFiles = (async (...args: Parameters<typeof original>) => {
    const page = await original(...args);
    if (!swapped) {
      swapped = true;
      await rename(path.join(root, "swap"), path.join(root, "previous"));
      await symlink(outside, path.join(root, "swap"));
    }
    return page;
  }) as typeof workspace.listFiles;
  const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci" });
  if (config.execution.backend !== "oci") throw new Error("Expected OCI");
  const environment = await createHarnessOciExecutionEnvironment({ config: config.execution, workspace, stateDirectory: config.stateDirectory, runtime: new FakeOciRuntime() });
  await expect(environment.acquire({ runId: "ancestor-swap" })).rejects.toThrow("symbolic link");
});

test("read-only OCI preview binds content, modes and scope without acquiring or altering artifacts",async()=>{
 const {root,workspace}=await workspaceFixture();const config=resolveHarnessConfig({workspace:root,executionBackend:"oci"});if(config.execution.backend!=="oci")throw new Error();
 const runtime=new FakeOciRuntime();const environment=await createHarnessOciExecutionEnvironment({config:config.execution,workspace,stateDirectory:config.stateDirectory,runtime});
 const scope={tenantId:"tenant",namespace:"review"},session=await environment.acquire({runId:"preview-run",scope});
 await writeFile(path.join(session.workspace.root,"src/update.ts"),"\ufeffchanged\r\n");await chmod(path.join(session.workspace.root,"src/update.ts"),0o755);
 await unlink(path.join(session.workspace.root,"src/delete.ts"));
 const patch=await session.inspectPatch();await session.release?.({status:"waiting_approval"});
 const requests=runtime.requests.length;
 const metadataPath=path.join(session.workspace.root,"..","environment.json"),metadata=await readFile(metadataPath,"utf8");
 const preview=await environment.previewPatch({runId:"preview-run",scope},patch.patchId);
 expect(preview.patchId).toBe(patch.patchId);expect(preview.entries.find(e=>e.path==="src/update.ts")).toMatchObject({afterContent:"\ufeffchanged\r\n",afterMode:0o755});
 const {attachApprovalPreviews}=await import("../packages/core/src/approvals/approval-preview.js");
 const reviewed=await attachApprovalPreviews({runId:"preview-run",revision:1,status:"waiting_approval",output:"",approvals:[{approvalId:"a",digest:"a".repeat(64),provider:"fixture",kind:"tool",expiresAt:100,action:{name:"verify_and_apply_environment_patch",arguments:JSON.stringify({patchId:patch.patchId,command:"node",args:["verify.mjs"]})}}]},workspace,{environment,scope});
 expect(reviewed.approvals[0]!.filePreview).toMatchObject({status:"complete",proposalId:patch.patchId,files:expect.arrayContaining([expect.objectContaining({path:"src/delete.ts",operation:"delete",after:null})])});
 expect(preview.entries.find(e=>e.path==="src/delete.ts")?.operation).toBe("delete");
 expect(runtime.requests.length).toBe(requests);expect(await readFile(metadataPath,"utf8")).toBe(metadata);
 await expect(environment.previewPatch({runId:"preview-run",scope:{tenantId:"tenant",namespace:"other"}},patch.patchId)).rejects.toThrow();
 await chmod(path.join(session.workspace.root,"src/update.ts"),0o644);await expect(environment.previewPatch({runId:"preview-run",scope},patch.patchId)).rejects.toThrow("changed after review");
 await chmod(path.join(session.workspace.root,"src/update.ts"),0o755);await writeFile(path.join(root,"src/update.ts"),"host drift");await expect(environment.previewPatch({runId:"preview-run",scope},patch.patchId)).rejects.toThrow("changed after the environment snapshot");
 await writeFile(path.join(session.workspace.root,"src/update.ts"),Buffer.from([0xff,0xfe]));await expect(session.inspectPatch()).rejects.toThrow("valid UTF-8");
});

test("shared client reviews and verifies an exact OCI edit proposal with patch-bound journal evidence",async()=>{
 const {createHarnessClientAdapter}=await import("../packages/core/src/client/index.js");
 const {root,workspace}=await workspaceFixture(),runtime=new FakeOciRuntime();
 const inspected=await workspace.inspectFile("src/update.ts");
 const input={changes:[{path:"src/update.ts",expectedDigest:inspected.digest,content:"verified destination\n"}],command:"node",args:["verify.mjs"]};
 const model=createMockLanguageModel({streamEvents:[[{type:"tool-call",toolCall:{id:"verified-client-edit",name:"verify_and_apply_reviewed_edits",input}},{type:"finish",finishReason:"tool-calls"}],[{type:"text-delta",textDelta:"verified"},{type:"finish",finishReason:"stop"}]]});
 const harness=await createHarness({workspace:root,provider:"openai",modelInstance:model,subagentProfiles:[],executionBackend:"oci",ociAllowedCommands:["node","bun"],ociRuntimeAdapter:runtime});
 const adapter=await createHarnessClientAdapter(harness),hello=adapter.negotiate([1]);if(!hello.ok)throw new Error();let id=0;
 const call=(command:Record<string,unknown>)=>adapter.dispatch({protocolVersion:1,requestId:`oci-review-${++id}`,connectionId:hello.connectionId,command:{...command,projectId:hello.projectId}});
 try{
  const created=await call({method:"session.create",idempotencyKey:"create"});if(!created.ok||created.data.kind!=="session")throw new Error();const session=created.data.session;
  const pending=await call({method:"run.start",sessionId:session.sessionId,expectedRevision:session.revision,idempotencyKey:"start",prompt:"Verify the reviewed edit"});if(!pending.ok||pending.data.kind!=="run")throw new Error(JSON.stringify(pending));
  const run=pending.data.run;expect(run.status).toBe("waiting_approval");
  const reviewed=await call({method:"run.get",sessionId:session.sessionId,runId:run.runId,includeReview:true});if(!reviewed.ok||reviewed.data.kind!=="run")throw new Error();
  expect(reviewed.data.run.approvals[0]?.filePreview).toMatchObject({status:"complete",files:[{path:"src/update.ts",expectedDigest:inspected.digest,after:"verified destination\n"}]});expect(runtime.requests).toHaveLength(0);
  const done=await call({method:"approval.resolve",sessionId:session.sessionId,runId:run.runId,expectedRevision:run.revision,idempotencyKey:"approve",decisions:run.approvals.map(a=>({approvalId:a.approvalId,digest:a.digest,approve:true}))});if(!done.ok||done.data.kind!=="run")throw new Error(JSON.stringify(done));
  expect(done.data.run.decisions?.[0]).toMatchObject({status:"applied",evidence:{verifiedPatchId:expect.stringMatching(/^sha256:/),command:["node","verify.mjs"],exitCode:0,effects:[{path:"src/update.ts"}]}});
  expect(await readFile(path.join(root,"src/update.ts"),"utf8")).toBe("verified destination\n");expect(runtime.requests).toHaveLength(1);
 }finally{adapter.close();await harness.close();}
});

test("concurrent OCI inventory enforces aggregate bytes across files in the same batch", async () => {
  const { root, workspace } = await workspaceFixture();
  await Promise.all(Array.from({ length: 4 }, (_, index) =>
    writeFile(path.join(root, `budget-${index}.bin`), Buffer.alloc(300 * 1024, index))));
  const config = resolveHarnessConfig({ workspace: root, executionBackend: "oci", ociMaxWorkspaceBytes: 1024 * 1024 });
  if (config.execution.backend !== "oci") throw new Error("Expected OCI");
  const runtime = new FakeOciRuntime();
  const environment = await createHarnessOciExecutionEnvironment({ config: config.execution, workspace, stateDirectory: config.stateDirectory, runtime });
  await expect(environment.acquire({ runId: "batch-over-budget" })).rejects.toThrow("byte limit");
  expect(runtime.requests).toHaveLength(0);
});
