import { effectivePermissions } from '../../commons/constants/permissions';
import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import type { AccountState } from '@prisma/client';
import { LEGAL_VERSION } from '../../commons/constants/legal';
import { FEATURE_LABELS, GRACE_DAYS, TABILO_WHATSAPP, type PlanFeature, type PlanKey } from '../../commons/constants/plans';
import { randomUUID } from 'node:crypto';
import { APP_ENV, AppEnv } from '../../commons/config/env';
import type { AccessTokenPayload } from '../../commons/guards/access.guard';
import { PrismaService } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import { PlanCatalogService } from '../../commons/services/plan-catalog.service';
import type { AuthUser } from '../../commons/types';
import { hashToken, randomToken } from '../../commons/utils/crypto';
import { conflict, unauthorized, unprocessable } from '../../commons/utils/errors';
import { assertStrongPassword } from '../../commons/utils/password-strength';
import { createEstablishmentDefaults } from '../establishments/defaults';
import { openTrial, trialOrders, type TrialOrders } from '../subscription/trial';
import { ReferralsService } from '../referrals/referrals';
import { ChangePasswordDto, LoginDto, RegisterDto, UpdateProfileDto } from './dto';

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

export interface ClientContext {
  ip?: string;
  userAgent?: string;
}

export interface IssuedTokens {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  refreshExpiresAt: Date;
}

export interface MeView {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  mustChangePassword: boolean;
  tenant: { id: string; name: string };
  /** Spec 034 et 035 : abonnement du compte. */
  account: {
    plan: PlanKey;
    planName: string;
    state: AccountState;
    /** Spec 069 : le compte vit de pass d'événement. */
    eventMode: boolean;
    /** Spec 070, R7 : `null` sans limite d'essai. */
    trialOrders: TrialOrders | null;
    paidUntil: string;
    graceUntil: string;
    features: PlanFeature[];
    /** Spec 051, R1 : la plus petite formule qui comprend chaque module, pour les cadenas. */
    featurePlans: Partial<Record<PlanFeature, string>>;
    contact: string;
    termsVersion: string | null;
    legalVersion: string;
  };
  memberships: {
    establishment: { id: string; name: string; timezone: string; logoImageId: string | null };
    role: { key: string; name: string };
    permissions: string[];
  }[];
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

@Injectable()
export class AuthService {
  /** Empreinte factice : même coût de calcul quand le compte n'existe pas (pas d'oracle temporel). */
  private readonly dummyHash = hashPassword(randomToken());

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly catalog: PlanCatalogService,
    private readonly referrals: ReferralsService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  async register(dto: RegisterDto, client: ClientContext): Promise<IssuedTokens> {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email }, select: { id: true } });
    if (existing) throw conflict('EMAIL_TAKEN', 'Un compte existe déjà avec cette adresse e-mail.');
    const ownerRole = await this.prisma.role.findFirst({ where: { tenantId: null, key: 'owner' } });
    if (!ownerRole) throw new Error('Rôle système owner absent');
    assertStrongPassword(dto.password, [dto.email, dto.organizationName, dto.establishmentName]);
    const passwordHash = await hashPassword(dto.password);

    const user = await this.prisma.$transaction(async (tx) => {
      // Spec 056, R1 : essai de 3 jours ; spec 053, R12 : dans la formule d'essai du moment, verrouillée le temps de l'inscription.
      const [trialPlan] = await tx.$queryRaw<{ key: string }[]>`SELECT key FROM "PlanDefinition" WHERE "isTrial" FOR SHARE`;
      const tenant = await tx.tenant.create({
        data: {
          name: dto.organizationName, plan: trialPlan.key, ...(await openTrial(tx, dto.phone)),
          // Spec 041, R2 : version acceptée à l'inscription.
          termsVersion: LEGAL_VERSION, termsAcceptedAt: new Date(),
        },
      });
      const establishment = await tx.establishment.create({
        data: { tenantId: tenant.id, name: dto.establishmentName, timezone: dto.timezone ?? 'Africa/Abidjan' },
      });
      const created = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email: dto.email,
          passwordHash,
          firstName: dto.firstName,
          lastName: dto.lastName,
          phone: dto.phone,
        },
      });
      await tx.membership.create({
        data: { tenantId: tenant.id, userId: created.id, establishmentId: establishment.id, roleId: ownerRole.id },
      });
      const scoped = { tenantId: tenant.id, establishmentId: establishment.id };
      await createEstablishmentDefaults(tx, scoped);
      if (dto.referralCode) {
        await this.referrals.attachAtSignup(tx, {
          tenantId: tenant.id, phone: dto.phone, email: dto.email, code: dto.referralCode, source: dto.referralSource ?? 'typed_code',
        });
      }
      await this.audit.record(
        { action: 'tenant.registered', ...scoped, actorId: created.id, entityType: 'Tenant', entityId: tenant.id, ip: client.ip },
        tx,
      );
      return created;
    });
    return this.issueTokens({ id: user.id, tenantId: user.tenantId }, randomUUID(), client);
  }

  async login(dto: LoginDto, client: ClientContext): Promise<IssuedTokens> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      include: { tenant: { select: { status: true } } },
    });
    const invalid = () => unauthorized('INVALID_CREDENTIALS', 'E-mail ou mot de passe incorrect.');
    if (!user) {
      await argon2.verify(await this.dummyHash, dto.password);
      throw invalid();
    }
    // Une tentative est réservée avant le hachage : des requêtes simultanées ne dépassent pas les 5 essais.
    const [attempt] = await this.prisma.$queryRaw<{ failedLoginCount: number }[]>`
      UPDATE "User" SET "failedLoginCount" = "failedLoginCount" + 1
      WHERE id = ${user.id}::uuid AND ("lockedUntil" IS NULL OR "lockedUntil" <= now()) AND "failedLoginCount" < ${MAX_FAILED_LOGINS}
      RETURNING "failedLoginCount"`;
    if (!attempt) {
      // Même durée qu'une vérification réelle : un compte verrouillé ne se distingue pas au chronomètre.
      await argon2.verify(await this.dummyHash, dto.password);
      await this.audit.recordSafely({ action: 'security.login_locked', tenantId: user.tenantId, actorId: user.id, ip: client.ip });
      throw unauthorized('ACCOUNT_LOCKED', `Trop de tentatives. Réessayez dans ${LOCK_MINUTES} minutes.`);
    }
    const valid = await argon2.verify(user.passwordHash, dto.password);
    if (!valid) {
      const lock = attempt.failedLoginCount >= MAX_FAILED_LOGINS;
      if (lock) {
        await this.prisma.user.update({
          where: { id: user.id },
          data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) },
        });
      }
      await this.audit.recordSafely({
        action: lock ? 'security.account_locked' : 'security.login_failed',
        tenantId: user.tenantId,
        actorId: user.id,
        ip: client.ip,
      });
      throw invalid();
    }
    if (user.status !== 'active' || user.tenant.status !== 'active') {
      throw unauthorized('ACCOUNT_DISABLED', 'Ce compte est désactivé.');
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
    await this.audit.recordSafely({ action: 'auth.login', tenantId: user.tenantId, actorId: user.id, ip: client.ip });
    return this.issueTokens({ id: user.id, tenantId: user.tenantId }, randomUUID(), client);
  }

  /**
   * Rotation du refresh token. Chaque jeton ne sert qu'une fois ; présenter un jeton déjà
   * consommé signale un vol : toute la famille de sessions est révoquée.
   */
  async refresh(refreshToken: string | undefined, client: ClientContext): Promise<IssuedTokens> {
    const invalid = () => unauthorized('SESSION_INVALID', 'Session expirée. Reconnectez-vous.');
    if (!refreshToken) throw invalid();
    const session = await this.prisma.refreshSession.findUnique({
      where: { tokenHash: hashToken(refreshToken) },
      include: { user: { select: { id: true, tenantId: true, status: true, tenant: { select: { status: true } } } } },
    });
    if (!session) throw invalid();
    if (session.revokedAt) {
      await this.prisma.refreshSession.updateMany({
        where: { familyId: session.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit.recordSafely({
        action: 'security.refresh_token_reuse',
        tenantId: session.user.tenantId,
        actorId: session.userId,
        ip: client.ip,
      });
      throw invalid();
    }
    if (session.expiresAt <= new Date() || session.user.status !== 'active' || session.user.tenant.status !== 'active') {
      throw invalid();
    }
    // Révocation conditionnelle : deux rafraîchissements simultanés ne passent pas tous les deux.
    const revoked = await this.prisma.refreshSession.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count !== 1) throw invalid();
    return this.issueTokens({ id: session.user.id, tenantId: session.user.tenantId }, session.familyId, client);
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    const session = await this.prisma.refreshSession.findUnique({
      where: { tokenHash: hashToken(refreshToken) },
      select: { familyId: true },
    });
    if (!session) return;
    await this.prisma.refreshSession.updateMany({
      where: { familyId: session.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async me(user: AuthUser): Promise<MeView> {
    const row = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      include: {
        tenant: { select: { id: true, name: true, plan: true, accountState: true, eventMode: true, manuallySuspended: true, paidUntil: true, termsVersion: true } },
        memberships: {
          where: { establishment: { archivedAt: null } },
          include: {
            // Spec 031, R8 : le logo s'affiche dans le sélecteur d'établissement.
            establishment: { select: { id: true, name: true, timezone: true, logoImageId: true } },
            role: { select: { key: true, name: true, permissions: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    const plan = await this.catalog.get(row.tenant.plan);
    const ordered = await this.catalog.ordered();
    const featurePlans: Partial<Record<PlanFeature, string>> = {};
    for (const feature of Object.keys(FEATURE_LABELS) as PlanFeature[]) {
      const holder = ordered.find((candidate) => candidate.features.includes(feature));
      if (holder) featurePlans[feature] = holder.name;
    }
    return {
      id: row.id,
      email: row.email,
      firstName: row.firstName,
      lastName: row.lastName,
      phone: row.phone,
      mustChangePassword: row.mustChangePassword,
      tenant: { id: row.tenant.id, name: row.tenant.name },
      // Spec 034 et 035 : formule, état et échéance, pour les cadenas et les bandeaux.
      account: {
        plan: row.tenant.plan,
        planName: row.tenant.eventMode ? 'Pass Événement' : plan.name,
        state: row.tenant.accountState,
        eventMode: row.tenant.eventMode && !row.tenant.manuallySuspended,
        trialOrders: await trialOrders(this.prisma, row.tenant.id),
        paidUntil: row.tenant.paidUntil.toISOString(),
        graceUntil: new Date(row.tenant.paidUntil.getTime() + GRACE_DAYS * 86_400_000).toISOString(),
        features: row.tenant.eventMode ? [] : plan.features,
        featurePlans,
        contact: TABILO_WHATSAPP,
        // Spec 041, R2 : une nouvelle version s'affiche au propriétaire, qui l'accepte pour continuer.
        termsVersion: row.tenant.termsVersion,
        legalVersion: LEGAL_VERSION,
      },
      memberships: row.memberships.map((m) => ({
        establishment: m.establishment,
        role: { key: m.role.key, name: m.role.name },
        // Spec 010 : permissions effectives, pour les menus et les pages.
        permissions: effectivePermissions(m.role.permissions, m.revokedPermissions),
      })),
    };
  }

  /** Spec 036, R5 : un lien valable 24 heures, une seule fois ; toutes les sessions du propriétaire tombent. */
  async resetPassword(dto: { token: string; password: string }, client: ClientContext): Promise<void> {
    const row = await this.prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(dto.token) } });
    if (!row || row.usedAt || row.expiresAt <= new Date()) {
      throw unprocessable('RESET_LINK_INVALID', 'Ce lien n’est plus valable. Demandez-en un nouveau à TABILO.');
    }
    const owner = await this.prisma.user.findUniqueOrThrow({ where: { id: row.userId }, select: { email: true, tenant: { select: { name: true } } } });
    assertStrongPassword(dto.password, [owner.email, owner.tenant.name]);
    const passwordHash = await hashPassword(dto.password);
    const user = await this.prisma.$transaction(async (tx) => {
      const used = await tx.passwordResetToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
      if (used.count !== 1) throw unprocessable('RESET_LINK_INVALID', 'Ce lien n’est plus valable. Demandez-en un nouveau à TABILO.');
      const updated = await tx.user.update({
        where: { id: row.userId },
        data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null, tokensRevokedAt: new Date() },
        select: { id: true, tenantId: true },
      });
      await tx.refreshSession.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
      return updated;
    });
    await this.audit.recordSafely({ action: 'auth.password_reset', tenantId: user.tenantId, actorId: user.id, ip: client.ip });
  }

  async updateProfile(user: AuthUser, dto: UpdateProfileDto): Promise<MeView> {
    await this.prisma.user.update({ where: { id: user.id }, data: { phone: dto.phone } });
    return this.me(user);
  }

  /** Changer son mot de passe révoque toutes les sessions, puis en ouvre une nouvelle. */
  async changePassword(user: AuthUser, dto: ChangePasswordDto, client: ClientContext): Promise<IssuedTokens> {
    const row = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, include: { tenant: { select: { name: true } } } });
    if (!(await argon2.verify(row.passwordHash, dto.currentPassword))) {
      throw unprocessable('WRONG_PASSWORD', 'Le mot de passe actuel est incorrect.');
    }
    if (dto.currentPassword === dto.newPassword) {
      throw unprocessable('SAME_PASSWORD', "Le nouveau mot de passe doit être différent de l'ancien.");
    }
    assertStrongPassword(dto.newPassword, [row.email, row.tenant.name]);
    const passwordHash = await hashPassword(dto.newPassword);
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false, tokensRevokedAt: new Date() } }),
      this.prisma.refreshSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await this.audit.recordSafely({ action: 'auth.password_changed', tenantId: user.tenantId, actorId: user.id, ip: client.ip });
    return this.issueTokens(user, randomUUID(), client);
  }

  private async issueTokens(user: AuthUser, familyId: string, client: ClientContext): Promise<IssuedTokens> {
    const payload: AccessTokenPayload = { sub: user.id, tid: user.tenantId };
    const accessToken = await this.jwt.signAsync(payload);
    const refreshToken = randomToken(48);
    const refreshExpiresAt = new Date(Date.now() + this.env.refreshTtlDays * 86_400_000);
    await this.prisma.refreshSession.create({
      data: {
        userId: user.id,
        familyId,
        tokenHash: hashToken(refreshToken),
        expiresAt: refreshExpiresAt,
        ip: client.ip,
        userAgent: client.userAgent?.slice(0, 255),
      },
    });
    return { accessToken, expiresIn: this.env.jwtAccessTtlSeconds, refreshToken, refreshExpiresAt };
  }
}
