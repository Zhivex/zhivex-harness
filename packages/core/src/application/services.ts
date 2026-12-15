import type { LanguageModel } from "@zhivex-ai/agents";
import type { AssistantSetupState, ApplicationRuntimeBinding, CodeProjectState } from "./contracts.js";
import type { CoordinatorSnapshot } from "./coordinator-client.js";

export interface ModelConnection {
  provider: string;
  model: string;
  modelInstance: LanguageModel;
  sensitiveValues: readonly string[];
}

interface RuntimeReference {
  credentialsPath: string;
  binding(): ApplicationRuntimeBinding;
}

export interface ProfileService {
  state(): AssistantSetupState;
  currentHost(): RuntimeReference | undefined;
  action(name: string, input: unknown): Promise<unknown>;
  authorizationUrl(): string | undefined;
}

export interface ProjectService {
  state(): CodeProjectState;
  currentHost(): RuntimeReference | undefined;
  configure(id: string, connectionId: string): Promise<unknown>;
  open(workspace: string, connectionId: string): Promise<unknown>;
  select(id: string): Promise<unknown>;
  restore(): Promise<unknown>;
}

export interface AssistantTasks {
  agenda(input: unknown, signal: AbortSignal): Promise<unknown>;
  createEvent(input: unknown): Promise<unknown>;
  proposeWatch(input: unknown): Promise<unknown>;
  draftMail(input: unknown): Promise<unknown>;
  automation(input: unknown): Promise<unknown>;
  notes(input: unknown): Promise<unknown>;
  personalState(input: unknown): Promise<unknown>;
}

export interface CodeTasks {
  delivery(input: unknown): Promise<unknown>;
  tools(input: unknown, snapshot: () => CoordinatorSnapshot): Promise<unknown>;
}

export interface ApplicationServices {
  profiles: ProfileService;
  projects: ProjectService;
  assistant: AssistantTasks;
  code: CodeTasks;
  shutdownSummary(): Promise<unknown>;
  close(): Promise<void>;
}
