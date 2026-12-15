import { z } from "zod";
import { connectApplication } from "../client.js";
import type { AssistantTasks } from "../services.js";
import type { AssistantAccess } from "./access.js";
import {readApplicationAgenda, prepareApplicationCalendarCreation} from './agenda.js';
import {applicationAutomation} from './automation.js';
import {readNotes} from './notes.js';
import {readPersonalState} from './personal-state.js';

export function assistantTasks(manager: AssistantAccess): AssistantTasks {
  return {
    agenda: (input, signal) => readApplicationAgenda(manager, input, signal),
    createEvent: input => prepareApplicationCalendarCreation(manager, input),
    automation: input => applicationAutomation(manager, input),
    notes: input => readNotes(manager, input),
    personalState: input => readPersonalState(manager, input),
    async proposeWatch(raw) {
      const input = z.object({projectId: z.string(), watch: z.unknown()}).strict().parse(raw);
      const host = manager.currentHost(); if (!host) throw new Error('ASSISTANT_UNAVAILABLE');
      if ((await connectApplication(host.credentialsPath)).projectId !== input.projectId) throw new Error('APPLICATION_SCOPE_CHANGED');
      if (!host.daily || !host.binding().tools.includes('daily_write_apply_reply_watch')) throw new Error('PROACTIVE_UNAVAILABLE');
      return host.daily.proactive.proposeWatch(input.watch);
    },
    async draftMail(raw) {
      const input = z.object({projectId: z.string(), provider: z.enum(['google', 'microsoft']), draft: z.unknown()}).strict().parse(raw);
      const host = manager.currentHost(); if (!host) throw new Error('ASSISTANT_UNAVAILABLE');
      if ((await connectApplication(host.credentialsPath)).projectId !== input.projectId) throw new Error('APPLICATION_SCOPE_CHANGED');
      const prepare = host.mailDrafts?.[input.provider]; if (!prepare) throw new Error('MAIL_DRAFT_UNAVAILABLE');
      return prepare(input.draft);
    }
  };
}
