import { spawn } from "node:child_process";
import type { CommandResult } from "../../workspace/src/workspace.js";

const commandDisplay = (command: readonly string[]) => command.map((value) =>
  /^[A-Za-z0-9_./:=+-]+$/.test(value) ? value : JSON.stringify(value)
).join(" ");

export const elapsedMilliseconds = (startedAt: bigint) =>
  Number(process.hrtime.bigint() - startedAt) / 1_000_000;

export interface OciPhaseLatencies {
  hostSynchronizationMs?: number;
  sessionCreationMs?: number;
  commandAndAttestationMs: number;
  workspaceExportMs?: number;
  totalMs: number;
}

export interface OciCommandResult extends CommandResult {
  cancelled: boolean;
  outputLimitExceeded: boolean;
  /** True when the command reused an already-seeded run container. */
  sessionReused?: boolean;
  /** True only after the command workspace was validated and durably published. */
  workspacePublished?: boolean;
  /** True when publication required copying a changed workspace back to the host snapshot. */
  workspaceExported?: boolean;
  /** Lower-level OCI phase timings for diagnostics and benchmark attribution. */
  phaseLatencies?: OciPhaseLatencies;
}

export const spawnBounded = async (
  command: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes: number;
    abortSignal?: AbortSignal;
    onStop?: (reason: "timeout" | "cancelled" | "output-limit") => void;
    input?: string;
  }
): Promise<OciCommandResult> => {
  const child = spawn(command[0] as string, command.slice(1), {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env ?? {},
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
  });
  if (options.input !== undefined) {
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  }
  let timedOut = false;
  let cancelled = false;
  let outputLimitExceeded = false;
  let stopped = false;
  let retainedOutputBytes = 0;
  let totalOutputBytes = 0;
  const stop = (reason: "timeout" | "cancelled" | "output-limit") => {
    if (!stopped) {
      stopped = true;
      options.onStop?.(reason);
      child.kill("SIGKILL");
    }
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    stop("timeout");
  }, options.timeoutMs);
  const onAbort = () => {
    cancelled = true;
    stop("cancelled");
  };
  if (options.abortSignal?.aborted) {
    onAbort();
  } else {
    options.abortSignal?.addEventListener("abort", onAbort, { once: true });
  }

  const consume = async (stream: NodeJS.ReadableStream) => {
    const chunks: Uint8Array[] = [];
    let omittedBytes = 0;
    for await (const value of stream) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalOutputBytes += chunk.byteLength;
      if (retainedOutputBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - retainedOutputBytes;
        const kept = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
        chunks.push(kept);
        retainedOutputBytes += kept.byteLength;
        omittedBytes += chunk.byteLength - kept.byteLength;
      } else {
        omittedBytes += chunk.byteLength;
      }
      if (totalOutputBytes > options.maxOutputBytes) {
        outputLimitExceeded = true;
        stop("output-limit");
      }
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks));
    return omittedBytes > 0
      ? `${text}\n… output limit exceeded (${omittedBytes} bytes omitted)`
      : text;
  };

  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode) => resolve(exitCode ?? 137));
  });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      consume(child.stdout as NodeJS.ReadableStream),
      consume(child.stderr as NodeJS.ReadableStream),
      exited
    ]);
    return {
      command,
      exitCode,
      stdout,
      stderr,
      timedOut,
      cancelled,
      outputLimitExceeded
    };
  } finally {
    clearTimeout(timeout);
    options.abortSignal?.removeEventListener("abort", onAbort);
  }
};

export interface OciImageInspection {
  runtime: "docker" | "podman";
  runtimeVersion: string;
  imageReference: string;
  imageId: string;
  imageDigest: string;
}

export interface OciRunRequest {
  runId: string;
  snapshotRoot: string;
  dependencyRoot?: string;
  command: string[];
  imageId: string;
  limits: {
    maxProcessRuntimeMs: number;
    maxProcessOutputBytes: number;
    maxMemoryMb: number;
    maxPids: number;
    maxCpus: number;
    maxWorkspaceBytes: number;
    maxFileWriteBytes: number;
    tmpfsMb: number;
  };
  abortSignal?: AbortSignal;
}

export interface OciRunBatchRequest extends Omit<OciRunRequest, "command"> {
  commands: string[][];
}

export interface OciCommandBatchResult extends OciCommandResult {
  commands: string[][];
}

export interface HarnessOciRuntimeAdapter {
  inspectImage(image: string): Promise<OciImageInspection>;
  run(request: OciRunRequest): Promise<OciCommandResult>;
  /** Optional optimized path that performs one process/seal/publication cycle for the batch. */
  runBatch?(request: OciRunBatchRequest): Promise<OciCommandBatchResult>;
  removeRunContainers(runId: string): Promise<number>;
  cleanupOrphans(): Promise<number>;
}

export const describeOciCommand = (command: string, args: readonly string[]) =>
  commandDisplay([command, ...args]);
