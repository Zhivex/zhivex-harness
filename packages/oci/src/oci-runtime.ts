import { observeOciPhase } from "../../execution/src/oci-observability.js";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { FileDigest } from "../../workspace/src/edit-contracts.js";
import { HARNESS_OCI_LABEL, HARNESS_OCI_LABEL_VALUE, HARNESS_OCI_OWNER_PID_LABEL } from "./execution-config.js";
import { digest, runHash, privateDirectory } from "./execution-artifacts.js";
import {
  elapsedMilliseconds,
  type OciCommandResult,
  spawnBounded,
  type OciImageInspection,
  type OciRunRequest,
  type OciRunBatchRequest,
  type OciCommandBatchResult,
  type HarnessOciRuntimeAdapter
} from "./oci-process.js";
import {
  type ValidatedSnapshot,
  validateSynchronizedSnapshot,
  snapshotMetadataFingerprint,
  replaceSnapshot
} from "./oci-sync.js";

const parseRuntimeVersion = (stdout: string, runtime: string) => {
  const version = stdout.trim();
  if (!version) throw new Error(`${runtime} did not report a server version.`);
  return version;
};

const validContainerIds = (stdout: string) => stdout
  .split(/\r?\n/)
  .map((value) => value.trim())
  .filter((value) => /^[a-f0-9]{12,64}$/.test(value));

const validVolumeNames = (stdout: string) => stdout
  .split(/\r?\n/)
  .map((value) => value.trim())
  .filter((value) => /^zhivex-harness-[A-Za-z0-9_.-]+$/.test(value));

const hostProcessIsAlive = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

interface PersistentOciSession {
  key: string;
  requestFingerprint: FileDigest;
  name: string;
  volumeName: string;
  snapshotSeal: FileDigest;
  hostFingerprint: FileDigest;
}

const OCI_BACKGROUND_PROCESS_MARKER = "ZHIVEX_HARNESS_BACKGROUND_PROCESS";
const OCI_COMMAND_TIMEOUT_MARKER = "ZHIVEX_HARNESS_COMMAND_TIMEOUT";
const OCI_ATTESTATION_TIMEOUT_MS = 60_000;
const OCI_ATTESTATION_PROTOCOL_BYTES = 160;
const OCI_ATTESTATION_PATTERN = /\nZHIVEX_HARNESS_ATTESTATION:(sha256:[a-f0-9]{64})\n$/;

const OCI_COMMAND_RUNNER_SCRIPT = [
  "import { createHash } from 'node:crypto';",
  "import { spawn } from 'node:child_process';",
  "import { readFileSync } from 'node:fs';",
  "import { lstat, readFile, readdir, readlink, rm } from 'node:fs/promises';",
  "import path from 'node:path';",
  "const request=JSON.parse(readFileSync(0,'utf8'));",
  "if(!Array.isArray(request.commands)||request.commands.length===0||!request.commands.every((command)=>Array.isArray(command)&&command.length>0&&command.every((value)=>typeof value==='string')))throw new Error('invalid OCI command batch');",
  "if(!Number.isSafeInteger(request.maxProcessRuntimeMs)||request.maxProcessRuntimeMs<1)throw new Error('invalid OCI command timeout');",
  "const deadline=Date.now()+request.maxProcessRuntimeMs;",
  "const run=async(command,timeoutMs)=>await new Promise((resolve,reject)=>{",
  "const child=spawn(command[0],command.slice(1),{stdio:['ignore','inherit','inherit'],detached:true});",
  "let settled=false;let timedOut=false;",
  "const finish=(value,error)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(value);};",
  "const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL');}catch{}},timeoutMs);",
  "child.once('error',(error)=>finish(undefined,error));",
  "child.once('exit',(code)=>finish({exitCode:timedOut?124:(code??137),timedOut}));",
  "});",
  "for(const command of request.commands){const remaining=deadline-Date.now();if(remaining<=0){console.error('ZHIVEX_HARNESS_COMMAND_TIMEOUT');process.exit(124);}const result=await run(command,remaining);if(result.timedOut){console.error('ZHIVEX_HARNESS_COMMAND_TIMEOUT');process.exit(124);}if(result.exitCode!==0)process.exit(result.exitCode);}",
  "const unexpectedProcesses=async()=>(await readdir('/proc')).filter((name)=>/^\\d+$/.test(name)).map(Number).filter((pid)=>pid!==1&&pid!==process.pid);",
  "if((await unexpectedProcesses()).length>0){console.error('ZHIVEX_HARNESS_BACKGROUND_PROCESS');process.exit(126);}",
  "const root='/workspace';",
  "const seal=createHash('sha256');",
  "const modules=path.join(root,'node_modules');",
  "try{",
  "if(request.hasDependencies===true){const entry=await lstat(modules);if(!entry.isSymbolicLink()||(await readlink(modules))!=='/dependencies')throw new Error('read-only dependency mount was replaced');}else{await rm(modules,{recursive:true,force:true});}",
  "const digest=(value)=>`sha256:${createHash('sha256').update(value).digest('hex')}`;",
  "const same=(before,after)=>before.dev===after.dev&&before.ino===after.ino&&before.size===after.size&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs&&(before.mode&0o777)===(after.mode&0o777);",
  "const visit=async(directory,base='')=>{",
  "for(const name of (await readdir(directory)).sort()){",
  "const relative=base?`${base}/${name}`:name;",
  "if(relative==='node_modules')continue;",
  "const absolute=path.join(directory,name);",
  "const entry=await lstat(absolute);",
  "if(entry.isSymbolicLink())throw new Error(`symbolic link: ${relative}`);",
  "if(entry.isDirectory()){seal.update(`directory\\0${relative}\\0${entry.mode&0o777}\\0`);await visit(absolute,relative);continue;}",
  "if(!entry.isFile()||entry.nlink!==1)throw new Error(`special or linked file: ${relative}`);",
  "const contents=await readFile(absolute);",
  "const after=await lstat(absolute);",
  "if(!same(entry,after))throw new Error(`changed while sealing: ${relative}`);",
  "seal.update(`file\\0${relative}\\0${entry.mode&0o777}\\0${entry.size}\\0${digest(contents)}\\0`);",
  "}",
  "};",
  "await visit(root);",
  "if((await unexpectedProcesses()).length>0){console.error('ZHIVEX_HARNESS_BACKGROUND_PROCESS');process.exit(126);}",
  "for(const name of await readdir('/tmp'))await rm(path.join('/tmp',name),{recursive:true,force:true});",
  "process.stdout.write(`\\nZHIVEX_HARNESS_ATTESTATION:sha256:${seal.digest('hex')}\\n`);",
  "}catch(error){console.error(`ZHIVEX_HARNESS_ATTESTATION_FAILURE:${error instanceof Error?error.message:String(error)}`);process.exit(127);}"
].join("");

// The controller owns the container lifetime; only session release or a failure path
// may stop it. A finite sleep would eventually expire across cumulative unpaused time.
export const OCI_SESSION_CONTROLLER_SCRIPT = "setInterval(()=>{},2147483647);";

export class CliOciRuntimeAdapter implements HarnessOciRuntimeAdapter {
  readonly runtime: "docker" | "podman";
  private readonly hostEnvironment: Record<string, string>;
  private readonly sessions = new Map<string, PersistentOciSession>();
  private readonly runQueues = new Map<string, Promise<void>>();

  constructor(runtime: "docker" | "podman") {
    this.runtime = runtime;
    this.hostEnvironment = Object.fromEntries(
      ["DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "HOME", "PATH", "XDG_RUNTIME_DIR"]
        .flatMap((name) => process.env[name] ? [[name, process.env[name] as string]] : [])
    );
  }

  private async cli(args: string[], timeoutMs = 30_000, maxOutputBytes = 1024 * 1024) {
    const result = await spawnBounded([this.runtime, ...args], {
      env: this.hostEnvironment,
      timeoutMs,
      maxOutputBytes
    });
    if (result.exitCode !== 0 || result.timedOut || result.outputLimitExceeded) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(`${this.runtime} ${args[0] ?? "command"} failed${detail ? `: ${detail}` : "."}`);
    }
    return result;
  }

  async inspectImage(image: string): Promise<OciImageInspection> {
    return observeOciPhase("oci_inspect", () => this.inspectImageUnobserved(image));
  }

  private async inspectImageUnobserved(image: string): Promise<OciImageInspection> {
    const version = await this.cli(["version", "--format", "{{.Server.Version}}"]);
    const inspected = await this.cli(["image", "inspect", image, "--format", "{{json .}}"]);
    const document = JSON.parse(inspected.stdout) as { Id?: unknown; RepoDigests?: unknown };
    if (typeof document.Id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(document.Id)) {
      throw new Error(`${this.runtime} returned an invalid immutable image id for ${image}.`);
    }
    const repoDigest = Array.isArray(document.RepoDigests)
      ? document.RepoDigests.find((value): value is string => typeof value === "string" && /@sha256:[a-f0-9]{64}$/.test(value))
      : undefined;
    return {
      runtime: this.runtime,
      runtimeVersion: parseRuntimeVersion(version.stdout, this.runtime),
      imageReference: image,
      imageId: document.Id,
      imageDigest: repoDigest?.slice(repoDigest.indexOf("@") + 1) ?? document.Id
    };
  }

  private async forceRemove(name: string) {
    await spawnBounded([this.runtime, "rm", "-f", name], {
      env: this.hostEnvironment,
      timeoutMs: 30_000,
      maxOutputBytes: 20_000
    }).catch(() => undefined);
  }

  private async removeVolume(name: string) {
    const result = await spawnBounded([this.runtime, "volume", "rm", name], {
      env: this.hostEnvironment,
      timeoutMs: 30_000,
      maxOutputBytes: 20_000
    });
    if (result.exitCode !== 0 && !/no such volume|not found/i.test(`${result.stderr}\n${result.stdout}`)) {
      throw new Error(`${this.runtime} could not remove OCI workspace volume ${name}: ${result.stderr.trim()}`);
    }
  }

  private requestFingerprint(request: OciRunRequest | OciRunBatchRequest) {
    return digest(JSON.stringify({
      runId: request.runId,
      snapshotRoot: request.snapshotRoot,
      dependencyRoot: request.dependencyRoot ?? null,
      imageId: request.imageId,
      limits: request.limits
    }));
  }

  private async withRunLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const key = runHash(runId);
    const previous = this.runQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate, () => gate);
    this.runQueues.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.runQueues.get(key) === tail) this.runQueues.delete(key);
    }
  }

  private async destroySession(...args: Parameters<CliOciRuntimeAdapter["destroySessionUnobserved"]>) {
    return observeOciPhase("oci_cleanup", () => this.destroySessionUnobserved(...args));
  }

  private async destroySessionUnobserved(session: PersistentOciSession) {
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    await this.forceRemove(session.name);
    await this.removeVolume(session.volumeName);
  }

  private async createSession(...args: Parameters<CliOciRuntimeAdapter["createSessionUnobserved"]>) {
    return observeOciPhase("oci_create", () => this.createSessionUnobserved(...args));
  }

  private async createSessionUnobserved(
    request: OciRunRequest | OciRunBatchRequest,
    requestFingerprint: FileDigest,
    snapshotSeal: FileDigest,
    hostFingerprint: FileDigest
  ): Promise<PersistentOciSession> {
    const resourceName = `zhivex-harness-${runHash(request.runId)}-${randomUUID().slice(0, 8)}`;
    const name = `${resourceName}-job`;
    const volumeName = `${resourceName}-workspace`;
    const uid = process.getuid?.() ?? 65532;
    const gid = process.getgid?.() ?? 65532;
    const volumeArgs = [
      "volume",
      "create",
      "--driver",
      "local",
      "--opt",
      "type=tmpfs",
      "--opt",
      "device=tmpfs",
      "--opt",
      `o=size=${request.limits.maxWorkspaceBytes},uid=${uid},gid=${gid},mode=0700,noexec,nosuid,nodev`,
      "--label",
      `${HARNESS_OCI_LABEL}=${HARNESS_OCI_LABEL_VALUE}`,
      "--label",
      `com.zhivex.harness.run=${runHash(request.runId)}`,
      "--label",
      `${HARNESS_OCI_OWNER_PID_LABEL}=${process.pid}`,
      volumeName
    ];
    const args = [
      "create",
      "--name",
      name,
      "--label",
      `${HARNESS_OCI_LABEL}=${HARNESS_OCI_LABEL_VALUE}`,
      "--label",
      `com.zhivex.harness.run=${runHash(request.runId)}`,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      String(request.limits.maxPids),
      "--memory",
      `${request.limits.maxMemoryMb}m`,
      "--cpus",
      String(request.limits.maxCpus),
      "--tmpfs",
      `/tmp:rw,noexec,nosuid,nodev,size=${request.limits.tmpfsMb}m`,
      "--volume",
      `${volumeName}:/workspace`,
      "--user",
      `${uid}:${gid}`,
      "--env",
      "HOME=/tmp",
      "--env",
      "TMPDIR=/tmp",
      "--env",
      "NPM_CONFIG_CACHE=/tmp/npm-cache",
      "--env",
      "CI=1",
      ...(request.dependencyRoot
        ? ["--volume", `${request.dependencyRoot}:/dependencies:ro`]
        : []),
      "--workdir",
      "/workspace",
      "--entrypoint",
      "node",
      request.imageId,
      "--input-type=module",
      "-e",
      OCI_SESSION_CONTROLLER_SCRIPT
    ];
    let volumeCreated = false;
    try {
      await this.cli(volumeArgs);
      volumeCreated = true;
      await this.cli(args);
      await this.cli(["start", name]);
      await this.cli([
        "cp",
        "-a",
        `${request.snapshotRoot}${path.sep}.`,
        `${name}:/workspace`
      ], 60_000);
      if (request.dependencyRoot) {
        await this.cli([
          "exec",
          "--workdir",
          "/workspace",
          "--user",
          `${uid}:${gid}`,
          name,
          "node",
          "--input-type=module",
          "-e",
          "import { symlink } from 'node:fs/promises'; await symlink('/dependencies', '/workspace/node_modules', 'dir')"
        ]);
      }
      const session: PersistentOciSession = {
        key: runHash(request.runId),
        requestFingerprint,
        name,
        volumeName,
        snapshotSeal,
        hostFingerprint
      };
      this.sessions.set(session.key, session);
      return session;
    } catch (error) {
      await this.forceRemove(name);
      if (volumeCreated) await this.removeVolume(volumeName).catch(() => undefined);
      throw error;
    }
  }

  private async runInSession(...args: Parameters<CliOciRuntimeAdapter["runInSessionUnobserved"]>) {
    return observeOciPhase("oci_execute", () => this.runInSessionUnobserved(...args));
  }

  private async runInSessionUnobserved(
    request: OciRunBatchRequest,
    session: PersistentOciSession,
    sessionReused: boolean
  ): Promise<OciCommandBatchResult> {
    const totalStartedAt = process.hrtime.bigint();
    const uid = process.getuid?.() ?? 65532;
    const gid = process.getgid?.() ?? 65532;
    let forcedRemoval: Promise<void> | undefined;
    const forceRemove = () => {
      forcedRemoval ??= this.forceRemove(session.name);
    };
    const commandStartedAt = process.hrtime.bigint();
    const result = await spawnBounded([
      this.runtime,
      "exec",
      "-i",
      "--workdir",
      "/workspace",
      "--user",
      `${uid}:${gid}`,
      session.name,
      "node",
      "--input-type=module",
      "-e",
      OCI_COMMAND_RUNNER_SCRIPT
    ], {
      env: this.hostEnvironment,
      timeoutMs: request.limits.maxProcessRuntimeMs + OCI_ATTESTATION_TIMEOUT_MS,
      maxOutputBytes: request.limits.maxProcessOutputBytes + OCI_ATTESTATION_PROTOCOL_BYTES,
      input: JSON.stringify({
        commands: request.commands,
        maxProcessRuntimeMs: request.limits.maxProcessRuntimeMs,
        hasDependencies: Boolean(request.dependencyRoot)
      }),
      ...(request.abortSignal ? { abortSignal: request.abortSignal } : {}),
      onStop: forceRemove
    });
    const commandAndAttestationMs = elapsedMilliseconds(commandStartedAt);
    const attestationMatch = result.exitCode === 0
      ? result.stdout.match(OCI_ATTESTATION_PATTERN)
      : null;
    const commandResult = attestationMatch
      ? { ...result, stdout: result.stdout.slice(0, -attestationMatch[0].length) }
      : result;
    if (
      Buffer.byteLength(commandResult.stdout) + Buffer.byteLength(commandResult.stderr) >
      request.limits.maxProcessOutputBytes
    ) {
      commandResult.outputLimitExceeded = true;
    }
    const command = request.commands.length === 1
      ? request.commands[0] as string[]
      : ["<oci-batch>", String(request.commands.length)];
    const backgroundProcess = commandResult.exitCode === 126 && commandResult.stderr.includes(OCI_BACKGROUND_PROCESS_MARKER);
    const commandTimedOut = commandResult.exitCode === 124 && commandResult.stderr.includes(OCI_COMMAND_TIMEOUT_MARKER);
    const attestationFailure = commandResult.exitCode === 127
      ? commandResult.stderr.match(/ZHIVEX_HARNESS_ATTESTATION_FAILURE:([^\r\n]*)/)
      : null;
    if (
      commandResult.exitCode !== 0 ||
      commandResult.timedOut ||
      commandResult.cancelled ||
      commandResult.outputLimitExceeded
    ) {
      forceRemove();
      await forcedRemoval;
      await this.destroySession(session);
      if (attestationFailure) {
        throw new Error(`OCI workspace attestation failed: ${attestationFailure[1] ?? "unknown failure"}.`);
      }
      return {
        ...commandResult,
        command,
        commands: request.commands,
        ...(commandTimedOut ? { timedOut: true, exitCode: 124 } : {}),
        ...(backgroundProcess ? {
          exitCode: 126,
          stderr: [
            commandResult.stderr.replace(OCI_BACKGROUND_PROCESS_MARKER, "").trim(),
            "OCI command left background processes running; its workspace changes were discarded."
          ].filter(Boolean).join("\n")
        } : {}),
        sessionReused,
        workspacePublished: false,
        workspaceExported: false,
        phaseLatencies: {
          commandAndAttestationMs,
          totalMs: elapsedMilliseconds(totalStartedAt)
        }
      };
    }

    try {
      if (!attestationMatch) {
        throw new Error("OCI command attestation returned an invalid workspace seal.");
      }
      const workspaceSeal = attestationMatch[1] as FileDigest;
      if (workspaceSeal === session.snapshotSeal) {
        return {
          ...commandResult,
          command,
          commands: request.commands,
          sessionReused,
          workspacePublished: true,
          workspaceExported: false,
          phaseLatencies: {
            commandAndAttestationMs,
            totalMs: elapsedMilliseconds(totalStartedAt)
          }
        };
      }
      const workspaceExportStartedAt = process.hrtime.bigint();
      const stagedRoot = path.join(path.dirname(request.snapshotRoot), `.workspace-sync-${randomUUID()}`);
      try {
        await privateDirectory(stagedRoot);
        await observeOciPhase("oci_export", () => this.cli(["cp", `${session.name}:/workspace/.`, stagedRoot], 60_000));
        const validated = await validateSynchronizedSnapshot(
          stagedRoot,
          request.snapshotRoot,
          request.limits.maxWorkspaceBytes,
          request.limits.maxFileWriteBytes
        );
        await replaceSnapshot(request.snapshotRoot, stagedRoot);
        session.snapshotSeal = validated.seal;
        session.hostFingerprint = validated.metadataFingerprint;
      } finally {
        await rm(stagedRoot, { recursive: true, force: true });
      }
      return {
        ...commandResult,
        command,
        commands: request.commands,
        sessionReused,
        workspacePublished: true,
        workspaceExported: true,
        phaseLatencies: {
          commandAndAttestationMs,
          workspaceExportMs: elapsedMilliseconds(workspaceExportStartedAt),
          totalMs: elapsedMilliseconds(totalStartedAt)
        }
      };
    } catch (error) {
      await this.destroySession(session);
      throw error;
    }
  }

  private async runBatchLocked(request: OciRunBatchRequest): Promise<OciCommandBatchResult> {
    if (
      request.commands.length === 0 ||
      request.commands.some((command) => command.length === 0)
    ) {
      throw new Error("OCI command batch must contain at least one non-empty argv command.");
    }
    const totalStartedAt = process.hrtime.bigint();
    const key = runHash(request.runId);
    const requestFingerprint = this.requestFingerprint(request);
    let session = this.sessions.get(key);
    let sessionReused = Boolean(session);
    let validated: ValidatedSnapshot | undefined;
    let hostSynchronizationMs: number | undefined;
    let sessionCreationMs: number | undefined;
    if (session) {
      const synchronizationStartedAt = process.hrtime.bigint();
      const hostFingerprint = await snapshotMetadataFingerprint(
        request.snapshotRoot,
        request.limits.maxWorkspaceBytes
      );
      if (
        session.requestFingerprint !== requestFingerprint ||
        session.hostFingerprint !== hostFingerprint
      ) {
        await this.destroySession(session);
        session = undefined;
        sessionReused = false;
      }
      hostSynchronizationMs = elapsedMilliseconds(synchronizationStartedAt);
    }
    if (!session) {
      const creationStartedAt = process.hrtime.bigint();
      validated = await validateSynchronizedSnapshot(
        request.snapshotRoot,
        request.snapshotRoot,
        request.limits.maxWorkspaceBytes,
        request.limits.maxFileWriteBytes
      );
      session = await this.createSession(
        request,
        requestFingerprint,
        validated.seal,
        validated.metadataFingerprint
      );
      sessionCreationMs = elapsedMilliseconds(creationStartedAt);
    }
    try {
      const result = await this.runInSession(request, session, sessionReused);
      return {
        ...result,
        phaseLatencies: {
          ...result.phaseLatencies!,
          ...(hostSynchronizationMs !== undefined ? { hostSynchronizationMs } : {}),
          ...(sessionCreationMs !== undefined ? { sessionCreationMs } : {}),
          totalMs: elapsedMilliseconds(totalStartedAt)
        }
      };
    } catch (error) {
      if (this.sessions.get(key) === session) await this.destroySession(session).catch(() => undefined);
      throw error;
    }
  }

  async run(request: OciRunRequest): Promise<OciCommandResult> {
    const { command, ...shared } = request;
    const result = await this.runBatch({ ...shared, commands: [command] });
    return { ...result, command };
  }

  async runBatch(request: OciRunBatchRequest): Promise<OciCommandBatchResult> {
    return this.withRunLock(request.runId, () => this.runBatchLocked(request));
  }

  private async removeByFilters(filters: string[]) {
    const listed = await spawnBounded([this.runtime, "ps", "-aq", ...filters.flatMap((filter) => ["--filter", filter])], {
      env: this.hostEnvironment,
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024
    });
    if (listed.exitCode !== 0) return 0;
    const ids = validContainerIds(listed.stdout);
    if (ids.length === 0) return 0;
    const removed = await spawnBounded([this.runtime, "rm", "-f", ...ids], {
      env: this.hostEnvironment,
      timeoutMs: 60_000,
      maxOutputBytes: 1024 * 1024
    });
    if (removed.exitCode !== 0) {
      throw new Error(`${this.runtime} could not remove harness containers: ${removed.stderr.trim()}`);
    }
    return ids.length;
  }

  private async removeVolumesByFilters(filters: string[]) {
    const listed = await spawnBounded([
      this.runtime,
      "volume",
      "ls",
      "-q",
      ...filters.flatMap((filter) => ["--filter", filter])
    ], {
      env: this.hostEnvironment,
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024
    });
    if (listed.exitCode !== 0) return 0;
    let removed = 0;
    for (const name of validVolumeNames(listed.stdout)) {
      try {
        await this.removeVolume(name);
        removed += 1;
      } catch {
        // An in-use labeled volume belongs to a still-active command and is not an orphan.
      }
    }
    return removed;
  }

  private async removeRunningOrphans() {
    const listed = await spawnBounded([
      this.runtime,
      "ps",
      "-q",
      "--filter",
      `label=${HARNESS_OCI_LABEL}=${HARNESS_OCI_LABEL_VALUE}`,
      "--filter",
      "status=running"
    ], {
      env: this.hostEnvironment,
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024
    });
    if (listed.exitCode !== 0) return 0;
    let removed = 0;
    for (const id of validContainerIds(listed.stdout)) {
      const inspected = await this.cli([
        "inspect",
        id,
        "--format",
        "{{json .Config.Labels}}"
      ], 30_000, 20_000);
      const labels = JSON.parse(inspected.stdout) as Record<string, unknown>;
      const ownerPid = Number(labels[HARNESS_OCI_OWNER_PID_LABEL]);
      if (hostProcessIsAlive(ownerPid)) continue;
      await this.forceRemove(id);
      removed += 1;
    }
    return removed;
  }

  async removeRunContainers(runId: string) {
    const key = runHash(runId);
    const session = this.sessions.get(key);
    let cachedResources = 0;
    if (session) {
      await this.destroySession(session);
      cachedResources = 2;
    }
    const filters = [
      `label=${HARNESS_OCI_LABEL}=${HARNESS_OCI_LABEL_VALUE}`,
      `label=com.zhivex.harness.run=${key}`
    ];
    const containers = await this.removeByFilters(filters);
    const volumes = await this.removeVolumesByFilters(filters);
    return cachedResources + containers + volumes;
  }

  async cleanupOrphans() {
    let removed = 0;
    for (const session of [...this.sessions.values()]) {
      await this.destroySession(session);
      removed += 2;
    }
    this.sessions.clear();
    for (const status of ["created", "exited", "dead", "paused"]) {
      removed += await this.removeByFilters([
        `label=${HARNESS_OCI_LABEL}=${HARNESS_OCI_LABEL_VALUE}`,
        `status=${status}`
      ]);
    }
    removed += await this.removeRunningOrphans();
    removed += await this.removeVolumesByFilters([
      `label=${HARNESS_OCI_LABEL}=${HARNESS_OCI_LABEL_VALUE}`
    ]);
    return removed;
  }
}
