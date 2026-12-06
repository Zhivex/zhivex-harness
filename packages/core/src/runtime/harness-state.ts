/**
 * Host-private registries keyed by harness instances, configs or run options.
 * They are module state on purpose: they never appear in public objects, so
 * callers cannot forge them. Keep every such registry in this module.
 */
import { resolveMcpHostSession } from '../integrations/mcp-host-session.js';
import { createSemanticSourceProvenance } from "../context/semantic-compaction.js";
import { type HarnessProjectMemory } from "../persistence/project-memory.js";
import { type HarnessConfig } from "./config.js";
import type { ZhivexHarness, HarnessRunOptions, HarnessTaskRunOptions } from "./harness-contracts.js";

export const preloadReaders = new WeakMap<ZhivexHarness, unknown>();
export const taskInvocationOptions = new WeakMap<HarnessRunOptions, HarnessTaskRunOptions>();
export const semanticSourceProvenance = new WeakMap<HarnessConfig, ReturnType<typeof createSemanticSourceProvenance>>();

export const isolatedSessions = new WeakMap<HarnessConfig, ReturnType<typeof resolveMcpHostSession>>();
export const projectMemories = new WeakMap<HarnessConfig, HarnessProjectMemory>();
