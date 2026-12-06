/**
 * What the application coordinator needs from the product it hosts. The
 * coordinator owns transport and the Code projects lifecycle; the hosted
 * product (today the managed Assistant) owns its directory lease, stores the Code
 * registry, resolves model connections and supplies its own methods.
 */
import type {ApplicationRuntimeBinding, AssistantSetupState, CoordinatorMethod} from '../contracts.js';
import type {createCodeProjects} from '../code/projects.js';

/** What Code projects need from the hosted product; the coordinator owns their lifecycle. */
export type CodeProjectServices = Omit<Parameters<typeof createCodeProjects>[0], 'directory'>;

export interface ManagedRuntimeHost {
  readonly credentialsPath: string;
  binding(): ApplicationRuntimeBinding;
}

export interface ManagedShutdownSummary {
  runtimes: {area: 'assistant' | 'code'; activeRuns: number; pendingReviews: number; available: boolean}[];
  backgroundServices: boolean;
}

/** Handles one coordinator method; the signal aborts when the coordinator closes. */
export type ManagedApplicationMethod = (input: unknown, signal: AbortSignal) => Promise<unknown>;

export interface ManagedApplication {
  state(): AssistantSetupState;
  action(name: string, input: unknown): Promise<unknown>;
  /** Storage and connection resolution for the Code projects the coordinator owns. */
  readonly codeServices: CodeProjectServices;
  authorizationUrl(): string | undefined;
  shutdownSummary(): Promise<ManagedShutdownSummary>;
  currentHost(): ManagedRuntimeHost | undefined;
  close(): Promise<void>;
  /** Product-specific coordinator methods; any method not listed here or built in is unavailable. */
  readonly methods: Partial<Record<CoordinatorMethod, ManagedApplicationMethod>>;
}

/** Starts the hosted product inside the coordinator's private directory. */
export type ManagedApplicationFactory = (directory: string) => Promise<ManagedApplication>;
