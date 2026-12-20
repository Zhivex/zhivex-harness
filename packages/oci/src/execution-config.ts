import { createAgentExecutionEnvironmentBinding } from "@zhivex-ai/agents/beta";
import type { HarnessConfig } from "../../kernel/src/config-types.js";
import type { HarnessOciExecutionEnvironment } from "./execution-environment.js";

export const HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION = 1 as const;
export const HARNESS_OCI_LABEL = "com.zhivex.harness.execution";
export const HARNESS_OCI_LABEL_VALUE = "v1";
export const HARNESS_OCI_OWNER_PID_LABEL = "com.zhivex.harness.owner-pid";

export const BUILT_IN_TOOL_NAMES = new Set([
  "__harness_result_feedback",
  "read_dependency",
  "read_task",
  "repair_plan",
  "list_files",
  "read_file",
  "read_files",
  "inspect_tabular_data",
  "export_tabular_data",
  "generate_presentation",
  "search_files",
  "search_many",
  "load_skill",
  "propose_edits",
  "apply_patch",
  "apply_reviewed_edits",
  "apply_reviewed_replacement",
  "move_file",
  "quarantine_file",
  "restore_file",
  "run_check",
  "mutation_audit",
  "git_diff",
  "run_environment_command",
  "run_environment_batch",
  "run_environment_shell",
  "inspect_environment_patch",
  "apply_environment_patch",
  "verify_and_apply_environment_patch",
  "verify_and_apply_reviewed_edits",
  "environment_status"
]);

export const MAX_SYNC_ENTRIES = 10_000;
export const executionFingerprintInput = (
  execution: HarnessConfig["execution"],
  environment?: HarnessOciExecutionEnvironment
) => execution.backend === "none"
  ? { backend: "none" as const }
  : {
      ...execution,
      image: environment?.image,
      binding: environment ? createAgentExecutionEnvironmentBinding(environment.manifest) : undefined
    };
