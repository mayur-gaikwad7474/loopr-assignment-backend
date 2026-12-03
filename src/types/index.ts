export type Result = 'pass' | 'fail';
export type ImageKind = 'raw' | 'annotated';

export type ImageRef =
  | { scheme: 'v1'; path: string }
  | { scheme: 'v2'; key: string; sha256: string; sizeBytes: number };

export interface ImageEntry { imageId: string; kind: ImageKind; ext: string; ref: ImageRef }

export interface Tenant { _id: string; name: string }
export interface Workspace { _id: string; tenantId: string; name: string }
export interface Session { _id: string; tenantId: string; workspaceId: string; name: string; startedAt: Date }

export interface InspectionRecord {
  _id: string; tenantId: string; workspaceId: string; sessionId: string;
  seq: number; inspectedAt: Date; result: Result; defectType: string | null;
  serialNumber: string; metadata: Record<string, unknown>; images: ImageEntry[];
}

export interface Connection {
  _id: string; tenantId: string; type: 'local-folder';
  settings: { root: string }; secretRef: string;
}

export interface ExportConfig {
  name: string;
  source: { workspaceIds: string[]; sessionIds?: string[]; inspectedFrom?: string; inspectedTo?: string };
  select: { results?: Result[]; imageKinds?: ImageKind[]; defectTypes?: string[] };
  layout: { keyTemplate: string };
  destination: { connectionId: string; prefix: string };
  onMissingImage: 'skip' | 'fail';
  retry: { maxAttempts: number; baseDelayMs: number };
  concurrency: number;
}

export type RunStatus =
  'planning' | 'delivering' | 'paused' | 'succeeded' | 'completed_with_errors' | 'failed';
export type ItemStatus = 'pending' | 'delivered' | 'skipped' | 'failed';

export interface ExportDefinition {
  _id: string; tenantId: string; name: string; version: number;
  config: ExportConfig; createdAt: Date;
}

export interface ExportRun {
  _id: string; tenantId: string; definitionName: string; definitionVersion: number;
  config: ExportConfig; status: RunStatus;
  boundary: { maxSeq: number };
  planCursor: { lastSeq: number; done: boolean };
  lease: { owner: string; expiresAt: Date } | null;
  pauseReason: string | null; lastError: string | null;
  createdAt: Date; finishedAt: Date | null;
}

export interface ExportItem {
  _id: string; tenantId: string; runId: string;
  recordId: string; sessionId: string; imageId: string;
  ref: ImageRef; destKey: string; status: ItemStatus; attempts: number;
  sha256: string | null; sizeBytes: number | null; reused: boolean;
  reason: string | null; lastError: string | null; deliveredAt: Date | null;
}

export interface RunProgress {
  runId: string; status: RunStatus; stalled: boolean;
  definitionName: string; definitionVersion: number;
  boundary: { maxSeq: number };
  counts: { planned: number; pending: number; delivered: number;
            skipped: number; failed: number; reused: number };
  pauseReason: string | null; lastError: string | null;
  createdAt: Date; finishedAt: Date | null;
}

export interface ConfigError { path: string; message: string }
