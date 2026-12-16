export interface ApprovalReviewFile { path: string; expectedDigest: string | null; before?: string; after?: string; view: "literal-replacement" | "replacement-contents" | "operation" | "full-file"; afterDigest?: string | null; beforeMode?: number; afterMode?: number; operation?: "create" | "update" | "delete" | "restore" }
export interface ApprovalReviewItem {
    approvalId: string; digest: string; expiresAt: number; name: string; payloadDigest: string;
    payload: string; files: ApprovalReviewFile[]; commands: string[]; consequence: string;
    calendarCreation?: {calendarId: string; accountId: string; after: {summary: string; start: string; end: string}; attendees: string[]; sendUpdates: 'all'};
    calendarChange?: {calendarId: string; accountId: string; before: {summary: string; start: string; end: string}; after: {summary: string; start: string; end: string}; attendees: string[]; sendUpdates: 'all'};
    complete: boolean; restriction?: "REDACTED" | "TOO_LARGE" | "INVALID_PAYLOAD" | "BASE_UNAVAILABLE";
}
export interface ApprovalReview { schemaVersion: 1; runId: string; revision: number; status: string; items: ApprovalReviewItem[] }
