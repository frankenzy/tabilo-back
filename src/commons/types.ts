import type { FastifyRequest } from 'fastify';
import type { PermissionKey } from './constants/permissions';

export interface AuthUser {
  id: string;
  tenantId: string;
}

/**
 * Périmètre d'une requête du personnel : toujours dérivé du serveur
 * (jeton + adhésion en base), jamais d'un identifiant fourni par le client.
 */
export interface Scope {
  userId: string;
  tenantId: string;
  establishmentId: string;
  roleKey: string;
  permissions: ReadonlySet<PermissionKey>;
  ip?: string;
}

export interface GuestSession {
  id: string;
  tenantId: string;
  establishmentId: string;
  tableId: string;
  /** Spec 027, R2 : repère de la session. */
  markerIndex: number;
  /** Spec 046, R7 : session réglée, admise seulement sur les routes `@AllowSettledSession()`. */
  settled?: boolean;
  /** Spec 069, R8 : pass terminé depuis moins de 2 heures, lecture seule. */
  readOnly?: boolean;
}

export interface AppRequest extends FastifyRequest {
  user?: AuthUser;
  scope?: Scope;
  guest?: GuestSession;
}

export function can(scope: Scope, permission: PermissionKey): boolean {
  return scope.permissions.has(permission);
}
