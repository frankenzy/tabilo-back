import { Injectable, Module } from '@nestjs/common';
import type { OrderReceipt, ServiceRequest } from '@prisma/client';
import { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import type { GuestSession, Scope } from '../../commons/types';
import { hashToken, randomToken } from '../../commons/utils/crypto';
import { gone, notFound } from '../../commons/utils/errors';

/** R10 : le lien et l'affichage chez le client durent 60 minutes. */
export const RECEIPT_CLIENT_TTL_MS = 60 * 60_000;

/** R3 et R4 : une ligne du reçu, figée au règlement. */
export interface ReceiptLine {
  name: string;
  quantity: number;
  unitPriceMinor: number;
  totalMinor: number;
  /** Plats d'une formule et options choisies. */
  details: string[];
  offered: boolean;
  /** Prix de la carte quand la ligne a été commandée en promotion. */
  listPriceMinor: number | null;
}

export interface OrderReceiptView {
  id: string;
  number: string;
  createdAt: string;
  timezone: string;
  currency: string;
  amountMinor: number;
  establishment: { name: string; address: string | null; phone: string | null; logoImageId: string | null };
  tableLabel: string;
  servedBy: string | null;
  lines: ReceiptLine[];
  requestIds: string[];
  showTabiloMention: boolean;
}

export function toReceiptView(receipt: OrderReceipt): OrderReceiptView {
  return {
    id: receipt.id,
    number: receipt.number,
    createdAt: receipt.createdAt.toISOString(),
    timezone: receipt.timezone,
    currency: receipt.currency,
    amountMinor: receipt.amountMinor,
    establishment: { name: receipt.establishmentName, address: receipt.address, phone: receipt.phone, logoImageId: receipt.logoImageId },
    tableLabel: receipt.tableLabel,
    servedBy: receipt.servedBy,
    lines: receipt.lines as unknown as ReceiptLine[],
    requestIds: receipt.requestIds,
    showTabiloMention: receipt.showTabiloMention,
  };
}

/** R2 : année du règlement dans le fuseau de l'établissement. */
export function receiptYear(date: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric' }).format(date));
}

export const formatReceiptNumber = (year: number, sequence: number): string => `${year}-${String(sequence).padStart(4, '0')}`;

type Choice = { name?: unknown };
type Option = { name?: unknown };

/** Plats d'une formule (spec 032) et options (spec 038) : texte court sous la ligne. */
function lineDetails(choices: unknown, options: unknown): string[] {
  const names = (value: unknown) =>
    Array.isArray(value) ? (value as (Choice | Option)[]).map((entry) => entry?.name).filter((name): name is string => typeof name === 'string') : [];
  return [...names(choices), ...names(options).map((name) => `+ ${name}`)];
}

@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * R1 : crée les reçus d'un geste de règlement — un par session (les commandes sans session forment un reçu à part).
   * Appelé dans la transaction du règlement : si elle échoue, ni reçu ni numéro ne restent.
   */
  async createForPaid(tx: Tx, paid: ServiceRequest[], actorId: string | null): Promise<OrderReceiptView[]> {
    const groups = new Map<string, ServiceRequest[]>();
    for (const request of paid) {
      const key = request.sessionId ?? 'none';
      groups.set(key, [...(groups.get(key) ?? []), request]);
    }
    const receipts: OrderReceiptView[] = [];
    for (const requests of groups.values()) receipts.push(await this.createOne(tx, requests, actorId));
    return receipts;
  }

  private async createOne(tx: Tx, requests: ServiceRequest[], actorId: string | null): Promise<OrderReceiptView> {
    const [first] = requests;
    const [establishment, table, actor, items] = await Promise.all([
      tx.establishment.findUniqueOrThrow({
        where: { id: first.establishmentId },
        select: { name: true, address: true, phone: true, logoImageId: true, timezone: true, currency: true, tenant: { select: { plan: true } } },
      }),
      tx.diningTable.findUniqueOrThrow({ where: { id: first.tableId }, select: { label: true } }),
      actorId ? tx.user.findUnique({ where: { id: actorId }, select: { firstName: true } }) : null,
      tx.serviceRequestItem.findMany({
        where: { requestId: { in: requests.map((request) => request.id) } },
        include: { offer: { select: { id: true } } },
        orderBy: [{ requestId: 'asc' }, { name: 'asc' }],
      }),
    ]);
    // Ordre des lignes : celui des commandes (la plus ancienne d'abord), puis le nom.
    const order = new Map([...requests].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((request, index) => [request.id, index]));
    items.sort((a, b) => (order.get(a.requestId) ?? 0) - (order.get(b.requestId) ?? 0));
    const lines: ReceiptLine[] = items.map((item) => {
      const offered = item.offer !== null;
      return {
        name: item.name,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        totalMinor: offered ? 0 : item.unitPriceMinor * item.quantity,
        details: lineDetails(item.choices, item.options),
        offered,
        listPriceMinor: item.listPriceMinor,
      };
    });
    const amountMinor = requests.reduce((sum, request) => sum + (request.totalMinor ?? 0), 0);
    const now = new Date();
    const year = receiptYear(now, establishment.timezone);
    // R2 : incrément atomique ; deux règlements simultanés se sérialisent sur la ligne du compteur.
    const [counter] = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO "OrderReceiptCounter" ("tenantId", "establishmentId", "year", "last")
      VALUES (${first.tenantId}::uuid, ${first.establishmentId}::uuid, ${year}, 1)
      ON CONFLICT ("establishmentId", "year") DO UPDATE SET "last" = "OrderReceiptCounter"."last" + 1
      RETURNING "last"`;
    const receipt = await tx.orderReceipt.create({
      data: {
        tenantId: first.tenantId,
        establishmentId: first.establishmentId,
        tableId: first.tableId,
        sessionId: first.sessionId,
        number: formatReceiptNumber(year, counter.last),
        amountMinor,
        currency: establishment.currency,
        lines: lines as unknown as object,
        requestIds: requests.map((request) => request.id),
        establishmentName: establishment.name,
        address: establishment.address,
        phone: establishment.phone,
        logoImageId: establishment.logoImageId,
        timezone: establishment.timezone,
        tableLabel: table.label,
        servedBy: actor?.firstName ?? null,
        // Spec 049, Q6 : pas de mention TABILO en formule Premium.
        showTabiloMention: establishment.tenant.plan !== 'premium',
        createdById: actorId,
        createdAt: now,
      },
    });
    await this.audit.record(
      {
        action: 'receipt.created',
        tenantId: first.tenantId,
        establishmentId: first.establishmentId,
        actorId,
        entityType: 'OrderReceipt',
        entityId: receipt.id,
        metadata: { number: receipt.number, amountMinor, table: table.label },
      },
      tx,
    );
    return toReceiptView(receipt);
  }

  // ------------------------------------------------------------- personnel

  /** R11 et R10 bis : le personnel retrouve un reçu par son numéro, sans limite de durée. */
  async findByNumber(scope: Scope, number: string): Promise<OrderReceiptView> {
    const receipt = await this.prisma.orderReceipt.findFirst({ where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId, number } });
    if (!receipt) throw this.notFound();
    return toReceiptView(receipt);
  }

  /** R11 : le reçu d'une commande réglée. */
  async findByRequest(scope: Scope, requestId: string): Promise<OrderReceiptView> {
    const receipt = await this.prisma.orderReceipt.findFirst({
      where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId, requestIds: { has: requestId } },
      orderBy: { createdAt: 'desc' },
    });
    if (!receipt) throw this.notFound();
    return toReceiptView(receipt);
  }

  /** R10 bis : le personnel partage un reçu par lien — un nouveau lien de 60 minutes. */
  async staffLink(scope: Scope, id: string): Promise<{ token: string; expiresAt: string }> {
    const receipt = await this.prisma.orderReceipt.findFirst({ where: { id, tenantId: scope.tenantId, establishmentId: scope.establishmentId }, select: { id: true } });
    if (!receipt) throw this.notFound();
    return this.issueLink(receipt.id, new Date(Date.now() + RECEIPT_CLIENT_TTL_MS));
  }

  // ---------------------------------------------------------------- client

  /** R5 et R10 : les reçus de la session, créés il y a moins de 60 minutes, du plus récent au plus ancien. */
  async listForGuest(guest: GuestSession): Promise<OrderReceiptView[]> {
    const receipts = await this.prisma.orderReceipt.findMany({
      where: { sessionId: guest.id, establishmentId: guest.establishmentId, createdAt: { gt: new Date(Date.now() - RECEIPT_CLIENT_TTL_MS) } },
      orderBy: { createdAt: 'desc' },
    });
    return receipts.map(toReceiptView);
  }

  /** R7 : lien de repli pour WhatsApp ; il expire avec l'accès du client (création + 60 minutes). */
  async guestLink(guest: GuestSession, id: string): Promise<{ token: string; expiresAt: string }> {
    const receipt = await this.prisma.orderReceipt.findFirst({ where: { id, sessionId: guest.id, establishmentId: guest.establishmentId } });
    if (!receipt) throw this.notFound();
    const expiresAt = new Date(receipt.createdAt.getTime() + RECEIPT_CLIENT_TTL_MS);
    if (expiresAt.getTime() <= Date.now()) throw this.expired();
    return this.issueLink(receipt.id, expiresAt);
  }

  // ---------------------------------------------------------------- public

  /** R10 : lien public ; « introuvable » pour un jeton inconnu, « plus disponible » après expiration. */
  async findByToken(token: string): Promise<OrderReceiptView> {
    const receipt = await this.prisma.orderReceipt.findUnique({ where: { publicTokenHash: hashToken(token) } });
    if (!receipt?.publicExpiresAt) throw this.notFound();
    if (receipt.publicExpiresAt.getTime() <= Date.now()) throw this.expired();
    return toReceiptView(receipt);
  }

  private async issueLink(id: string, expiresAt: Date): Promise<{ token: string; expiresAt: string }> {
    const token = randomToken();
    await this.prisma.orderReceipt.update({ where: { id }, data: { publicTokenHash: hashToken(token), publicExpiresAt: expiresAt } });
    return { token, expiresAt: expiresAt.toISOString() };
  }

  private notFound() {
    return notFound('RECEIPT_NOT_FOUND', 'Reçu introuvable.');
  }

  private expired() {
    return gone('RECEIPT_EXPIRED', "Ce reçu n'est plus disponible. Demandez-le à l'établissement.");
  }
}

/** Spec 049 : le service des reçus, utilisé par les règlements (ServiceRequestsModule). */
@Module({ providers: [ReceiptsService], exports: [ReceiptsService] })
export class ReceiptsCoreModule {}
