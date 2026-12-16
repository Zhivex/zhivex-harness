import { z } from "zod";
import { connectApplication } from "../client.js";
import type { CodeTasks } from "../services.js";
import type { createCodeProjects } from "./projects.js";

const toolSchema = z.object({action: z.string(), value: z.unknown().optional()}).strict();

export function codeTasks(projects: ReturnType<typeof createCodeProjects>): CodeTasks {
  return {
    async delivery(raw) {
      const input = toolSchema.parse(raw);
      const host = projects.currentHost();
      if (!host) throw new Error("CODE_UNAVAILABLE");
      return host.delivery(input.action, input.value);
    },
    async tools(raw, state) {
      const input = toolSchema.parse(raw);
      switch(input.action) {
        case 'list': return projects.worktrees();
        case 'create': return projects.createWorktree(input.value);
        case 'open': await projects.openWorktree(z.string().uuid().parse(input.value)); return state();
        case 'review-removal': return projects.reviewWorktreeRemoval(z.string().uuid().parse(input.value));
        case 'remove': return projects.removeWorktree(z.string().uuid().parse(input.value));
        case 'context': {
          const inputScope = z.object({projectId: z.string().min(1)}).strict().parse(input.value);
          const host = projects.currentHost(); if (!host) throw new Error('CODE_UNAVAILABLE');
          if ((await connectApplication(host.credentialsPath)).projectId !== inputScope.projectId || projects.currentHost() !== host) throw new Error('APPLICATION_SCOPE_CHANGED');
          return host.context();
        }
        case 'checks': {const host = projects.currentHost(); if (!host) throw new Error('CODE_UNAVAILABLE'); return host.checks();}
        default: throw new Error('CODE_ACTION_INVALID');
      }
    }
  };
}
