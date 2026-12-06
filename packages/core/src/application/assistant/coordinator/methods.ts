/** Coordinator methods served by the managed Assistant. */
import {z} from 'zod';
import {connectApplication} from '../../client.js';
import type {CoordinatorMethod} from '../../contracts.js';
import type {ManagedApplication, ManagedApplicationMethod} from '../../shared/managed-application.js';
import type {startManagedAssistant} from '../managed/setup.js';
import {readApplicationAgenda, prepareApplicationCalendarCreation} from './agenda.js';
import {applicationAutomation} from './automation.js';
import {readNotes} from './notes.js';
import {readPersonalState} from './personal-state.js';

/** The concrete managed Assistant, with its Assistant-specific host capabilities. */
export type AssistantApplication = Awaited<ReturnType<typeof startManagedAssistant>>;

export function createAssistantCoordinatorMethods(manager: AssistantApplication): Partial<Record<CoordinatorMethod, ManagedApplicationMethod>> {
  return {
    'reply-watch-proposal': async (raw) => {
      const input = z.object({projectId: z.string(), watch: z.unknown()}).strict().parse(raw);
      const host = manager.currentHost(); if (!host) throw new Error('ASSISTANT_UNAVAILABLE');
      if ((await connectApplication(host.credentialsPath)).projectId !== input.projectId) throw new Error('APPLICATION_SCOPE_CHANGED');
      if (!host.daily || !host.binding().tools.includes('daily_write_apply_reply_watch')) throw new Error('PROACTIVE_UNAVAILABLE');
      return host.daily.proactive.proposeWatch(input.watch);
    },
    'mail-draft-proposal': async (raw) => {
      const input = z.object({projectId: z.string(), provider: z.enum(['google', 'microsoft']), draft: z.unknown()}).strict().parse(raw);
      const host = manager.currentHost(); if (!host) throw new Error('ASSISTANT_UNAVAILABLE');
      if ((await connectApplication(host.credentialsPath)).projectId !== input.projectId) throw new Error('APPLICATION_SCOPE_CHANGED');
      const prepare = host.mailDrafts?.[input.provider]; if (!prepare) throw new Error('MAIL_DRAFT_UNAVAILABLE');
      return prepare(input.draft);
    },
    'calendar-create-proposal': (raw) => prepareApplicationCalendarCreation(manager, raw),
    agenda: (raw, signal) => readApplicationAgenda(manager, raw, signal),
    automation: (raw) => applicationAutomation(manager, raw),
    notes: (raw) => readNotes(manager, raw),
    'personal-state': (raw) => readPersonalState(manager, raw),
  };
}

/** Adapts the managed Assistant to the coordinator's injected product contract. */
export const managedAssistantApplication = (manager: AssistantApplication): ManagedApplication =>
  Object.assign(manager, {methods: createAssistantCoordinatorMethods(manager)});
