import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { isUUID } from 'class-validator';
import { effectivePermissions, PermissionKey } from '../constants/permissions';
import { ALLOW_PENDING_PASSWORD, ALLOW_SUSPENDED, IS_PUBLIC, REQUIRED_PERMISSIONS } from '../decorators';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../services/audit.service';
import { EventAccessService, TENANT_ACCESS } from '../services/event-access.service';
import type { AppRequest } from '../types';
import { forbidden, notFound, unauthorized } from '../utils/errors';

export interface AccessTokenPayload {
  sub: string;
  tid: string;
  iat?: number;
  exp?: number;
}

/** `iat` est en secondes : un jeton émis dans la seconde de la révocation reste valable, sans conséquence. */
export function issuedBeforeRevocation(payload: AccessTokenPayload, tokensRevokedAt: Date | null): boolean {
  return tokensRevokedAt !== null && (payload.iat ?? 0) < Math.floor(tokensRevokedAt.getTime() / 1000);
}

/**
 * Garde global, en trois temps :
 *  1. identification — jeton d'accès valide, compte et tenant actifs ;
 *  2. périmètre — sur /establishments/:establishmentId, l'adhésion est relue en base ;
 *     l'identifiant de l'URL ne vaut jamais autorisation ;
 *  3. permissions — celles du rôle, comparées à @RequirePermissions.
 *
 * Un établissement d'un autre tenant répond 404, comme s'il n'existait pas.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly events: EventAccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const request = context.switchToHttp().getRequest<AppRequest>();
    const payload = await this.verify(request);
    const establishmentId = (request.params as Record<string, string> | undefined)?.establishmentId;

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        tenantId: true,
        status: true,
        mustChangePassword: true,
        tokensRevokedAt: true,
        tenant: { select: { status: true, ...TENANT_ACCESS } },
      },
    });
    if (
      !user ||
      user.status !== 'active' ||
      user.tenant.status !== 'active' ||
      user.tenantId !== payload.tid ||
      issuedBeforeRevocation(payload, user.tokensRevokedAt)
    ) {
      throw unauthorized('SESSION_INVALID', 'Session invalide. Reconnectez-vous.');
    }
    request.user = { id: user.id, tenantId: user.tenantId };
    // Le gérant connaît le mot de passe initial : tant qu'il n'est pas changé, le compte lit mais n'agit pas.
    if (user.mustChangePassword && request.method !== 'GET' && !this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_PASSWORD, targets)) {
      throw forbidden('PASSWORD_CHANGE_REQUIRED', 'Choisissez votre mot de passe avant de continuer.');
    }

    const required = this.reflector.getAllAndOverride<PermissionKey[]>(REQUIRED_PERMISSIONS, targets) ?? [];
    if (establishmentId === undefined) {
      if (required.length > 0) {
        throw new Error('@RequirePermissions exige une route /establishments/:establishmentId');
      }
      return true;
    }

    const membership = isUUID(establishmentId)
      ? await this.prisma.membership.findFirst({
          where: { userId: user.id, establishmentId, tenantId: user.tenantId, establishment: { archivedAt: null } },
          select: { revokedPermissions: true, role: { select: { key: true, permissions: true } } },
        })
      : null;
    if (!membership) {
      throw notFound('ESTABLISHMENT_NOT_FOUND', 'Établissement introuvable.');
    }
    // Spec 035, R6 : compte suspendu — seules la page « Abonnement » et les routes hors établissement restent ouvertes.
    if (!this.reflector.getAllAndOverride<boolean>(ALLOW_SUSPENDED, targets)) {
      await this.assertOpen(user, establishmentId, request.method);
    }
    // Spec 010 : permissions effectives (rôle moins retraits propres à l'employé).
    const permissions = new Set(effectivePermissions(membership.role.permissions, membership.revokedPermissions));
    const missing = required.filter((permission) => !permissions.has(permission));
    if (missing.length > 0) {
      await this.audit.recordSafely({
        action: 'security.permission_denied',
        tenantId: user.tenantId,
        establishmentId,
        actorId: user.id,
        metadata: { missing, route: request.routeOptions?.url ?? null, method: request.method },
        ip: request.ip,
      });
      throw forbidden('PERMISSION_DENIED', "Vous n'avez pas les droits pour cette action.");
    }
    request.scope = {
      userId: user.id,
      tenantId: user.tenantId,
      establishmentId,
      roleKey: membership.role.key,
      permissions,
      ip: request.ip,
    };
    return true;
  }

  private async assertOpen(user: { id: string; tenant: Parameters<EventAccessService['of']>[0] }, establishmentId: string, method: string): Promise<void> {
    const access = await this.events.of(user.tenant, establishmentId);
    if (access === 'normal') return;
    if (access === 'suspended') {
      throw forbidden('ACCOUNT_SUSPENDED', 'Votre abonnement est suspendu. Ouvrez la page « Abonnement » pour le réactiver.');
    }
    if (access.phase === 'paused' && method !== 'GET') {
      throw forbidden('EVENT_PAUSED', 'Votre établissement est en pause. Reprenez un pass pour le rouvrir.');
    }
    const limited = access.phase === 'open' || access.phase === 'closing';
    if (limited && !(await this.events.activeUserIds(establishmentId, access.pass!.maxStaff)).includes(user.id)) {
      throw forbidden('EVENT_STAFF_INACTIVE', 'Vous ne faites pas partie de l’équipe de cet événement. Voyez avec le responsable.');
    }
  }

  private async verify(request: AppRequest): Promise<AccessTokenPayload> {
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) throw unauthorized('AUTH_REQUIRED', 'Authentification requise.');
    try {
      const payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
      if (typeof payload.sub !== 'string' || typeof payload.tid !== 'string') throw new Error('payload');
      return payload;
    } catch {
      throw unauthorized('TOKEN_INVALID', 'Jeton invalide ou expiré.');
    }
  }
}
