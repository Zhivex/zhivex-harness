/**
 * Calendar proposal contracts shared by the application coordinator and the
 * Assistant calendar module. Pure schemas: no I/O and no Assistant imports.
 */
import {z} from 'zod';

export const instant = z.string().datetime({offset: true});
export const eventFields = {
  summary: z.string().trim().min(1).max(1000), start: instant, end: instant,
  attendees: z.array(z.string().email().max(320).transform(value => value.toLowerCase())).max(100).transform(values => [...new Set(values)].sort()),
};
export const createEventInputSchema = z.strictObject({requestId: z.string().uuid(), ...eventFields}).refine(value => Date.parse(value.end) > Date.parse(value.start), 'End must follow start');
export const createEventProposalSchema = z.strictObject({
  schemaVersion: z.literal(1), kind: z.literal('create'), operationId: z.string().uuid(), eventId: z.string().regex(/^[0-9a-f]{32}$/),
  connectionId: z.string(), accountId: z.string(), calendarId: z.string(),
  ...eventFields, sendUpdates: z.literal('all'), createdAt: z.number(), expiresAt: z.number(),
}).refine(value => Date.parse(value.end) > Date.parse(value.start), 'End must follow start');

export const eventId = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
export const changeSchema = z.strictObject({ summary: z.string().max(1000), start: instant, end: instant })
  .refine(value => Date.parse(value.start) < Date.parse(value.end), 'End must follow start');
export const proposalSchema = z.strictObject({ schemaVersion: z.literal(1), operationId: z.string().uuid(),
  connectionId: z.string(), accountId: z.string(), calendarId: z.string(), eventId,
  etag: z.string(), before: z.strictObject({ summary: z.string(), start: instant, end: instant, timeZone: z.string().nullable() }),
  after: changeSchema, notifiedAttendees: z.array(z.string()), sendUpdates: z.literal('all'),
  metadataChange: z.literal('Record private zhivexOperation marker'), createdAt: z.number(), expiresAt: z.number() });
export type CalendarProposal = z.infer<typeof proposalSchema>;
