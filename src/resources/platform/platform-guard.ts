import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
// Types de `request.cookies` (plugin enregistré dans app.setup.ts).
import type {} from '@fastify/cookie';
import { PrismaService } from '../../commons/prisma/prisma.service';
import { hashToken } from '../../commons/utils/crypto';
import { forbidden, notFound } from '../../commons/utils/errors';

/** Spec 036, R7 : cookie HttpOnly limité aux routes de la plateforme. */
export const PLATFORM_COOKIE = 'tabilo_pf';
/** Spec 052, R5. */
const IDLE_MS = 30 * 60_000;

interface AdminIdentity {
  id: string;
  name: string;
  email: string;
  isOwner: boolean;
}

interface PlatformRequest extends FastifyRequest {
  platformAdmin?: AdminIdentity;
}

/**
 * Spec 036, R2 : n'accepte qu'une session de la console. Sans elle, la route répond 404, comme si elle n'existait pas ;
 * un jeton d'un compte client n'y ouvre rien.
 */
@Injectable()
export class PlatformGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<PlatformRequest>();
    const token = (request.cookies as Record<string, string | undefined> | undefined)?.[PLATFORM_COOKIE];
    const session = token
      ? await this.prisma.platformSession.findUnique({
          where: { tokenHash: hashToken(token) },
          include: { admin: { select: { id: true, name: true, email: true, disabledAt: true, isOwner: true } } },
        })
      : null;
    const now = Date.now();
    const idle = session ? now - session.lastSeenAt.getTime() > IDLE_MS : true;
    if (!session || session.revokedAt || session.expiresAt.getTime() <= now || idle || session.admin.disabledAt) {
      throw notFound('NOT_FOUND', 'Introuvable.');
    }
    // Une écriture par minute au plus : assez précis pour 30 minutes d'inactivité.
    if (now - session.lastSeenAt.getTime() > 60_000) {
      await this.prisma.platformSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
    }
    request.platformAdmin = { id: session.admin.id, name: session.admin.name, email: session.admin.email, isOwner: session.admin.isOwner };
    return true;
  }
}

export function adminOf(request: FastifyRequest): AdminIdentity {
  const admin = (request as PlatformRequest).platformAdmin;
  if (!admin) throw new Error('PlatformGuard absent');
  return admin;
}

/** Spec 059, R16 : validation des versements et réglages, réservés au compte propriétaire de TABILO. */
export function ownerOf(request: FastifyRequest): AdminIdentity {
  const admin = adminOf(request);
  if (!admin.isOwner) throw forbidden('PLATFORM_OWNER_ONLY', 'Réservé au compte propriétaire de TABILO.');
  return admin;
}
