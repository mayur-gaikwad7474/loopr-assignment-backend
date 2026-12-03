import { ConnectionModel } from '../models/connection.model';
import { SessionModel } from '../models/session.model';
import { WorkspaceModel } from '../models/workspace.model';
import type { ConfigError, Connection, Session, Workspace } from '../types';
import { parseConfig, type ConfigResult } from '../validators/exportConfig.validator';
import { isRegisteredDestinationType } from './destinations/destinationRegistry.service';

/** The string entries of a list in the raw input, with their index, ignoring anything malformed. */
function stringEntries(value: unknown): Array<[number, string]> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v, i): Array<[number, string]> => (typeof v === 'string' && v.length > 0 ? [[i, v]] : []));
}

interface RawConfig {
  source?: { workspaceIds?: unknown; sessionIds?: unknown };
  destination?: { connectionId?: unknown };
}

/**
 * The checks that need the database. Every query is scoped by the tenant from
 * the request, so naming another tenant's workspace, session or connection
 * looks exactly like naming one that does not exist: the message never
 * reveals that it exists elsewhere.
 *
 * Runs on the raw input, so these errors are reported together with any shape
 * errors, and a customer can fix everything in one go.
 */
async function databaseErrors(tenantId: string, input: unknown): Promise<ConfigError[]> {
  const raw = (input && typeof input === 'object' ? input : {}) as RawConfig;
  const errors: ConfigError[] = [];

  const workspaceIds = stringEntries(raw.source?.workspaceIds);
  const sessionIds = stringEntries(raw.source?.sessionIds);
  const connectionId = typeof raw.destination?.connectionId === 'string' ? raw.destination.connectionId : null;

  const [workspaces, sessions, connection] = await Promise.all([
    workspaceIds.length === 0
      ? []
      : WorkspaceModel.find({ tenantId, _id: { $in: workspaceIds.map(([, id]) => id) } }).select({ _id: 1 }).lean<Pick<Workspace, '_id'>[]>(),
    sessionIds.length === 0
      ? []
      : SessionModel.find({ tenantId, _id: { $in: sessionIds.map(([, id]) => id) } })
        .select({ _id: 1, workspaceId: 1 })
        .lean<Pick<Session, '_id' | 'workspaceId'>[]>(),
    connectionId === null ? null : ConnectionModel.findOne({ tenantId, _id: connectionId }).lean<Connection>(),
  ]);

  const knownWorkspaces = new Set(workspaces.map((w) => w._id));
  for (const [i, id] of workspaceIds) {
    if (!knownWorkspaces.has(id)) {
      errors.push({ path: `source.workspaceIds.${i}`, message: `workspace ${JSON.stringify(id)} does not exist for this tenant` });
    }
  }

  const sessionWorkspace = new Map(sessions.map((s) => [s._id, s.workspaceId]));
  const listedWorkspaces = new Set(workspaceIds.map(([, id]) => id));
  for (const [i, id] of sessionIds) {
    const workspaceId = sessionWorkspace.get(id);
    if (workspaceId === undefined) {
      errors.push({ path: `source.sessionIds.${i}`, message: `session ${JSON.stringify(id)} does not exist for this tenant` });
    } else if (!listedWorkspaces.has(workspaceId)) {
      // Not an appendix F rule: such a session can never match, so the export would silently select nothing.
      errors.push({
        path: `source.sessionIds.${i}`,
        message: `session ${JSON.stringify(id)} is in workspace ${JSON.stringify(workspaceId)}, which is not in source.workspaceIds`,
      });
    }
  }

  if (connectionId !== null) {
    if (!connection) {
      errors.push({ path: 'destination.connectionId', message: `connection ${JSON.stringify(connectionId)} does not exist for this tenant` });
    } else if (!isRegisteredDestinationType(connection.type)) {
      errors.push({
        path: 'destination.connectionId',
        message: `connection ${JSON.stringify(connectionId)} has type ${JSON.stringify(connection.type)}, which is not supported`,
      });
    }
  }

  return errors;
}

/**
 * Validates a customer's export config for one tenant: its shape (appendix F,
 * via parseConfig) and every reference it makes into the database. Returns
 * every error at once, or the config with defaults filled in. Never throws for
 * a bad config.
 *
 * The tenant is a parameter, taken from the request, and never from the
 * config: a config has no field that could name another tenant.
 */
export async function validateConfig(tenantId: string, input: unknown): Promise<ConfigResult> {
  const [shape, fromDatabase] = await Promise.all([Promise.resolve(parseConfig(input)), databaseErrors(tenantId, input)]);
  const errors = [...(shape.ok ? [] : shape.errors), ...fromDatabase];
  if (!shape.ok || errors.length > 0) return { ok: false, errors };
  return shape;
}
