import { HttpException, HttpStatus, Injectable, Module } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import type { GuestSession, Scope } from '../../commons/types';
import { hashToken, randomToken } from '../../commons/utils/crypto';
import { notFound } from '../../commons/utils/errors';
import { OutboxService } from '../outbox/outbox.service';
import { formatReceiptNumber, normalizeReceiptNumber, receiptYear } from './receipt-number';

/** Spec 049, R10 : le reçu reste ouvert au client et à son lien pendant 60 minutes. */
export const GUEST_ACCESS_MS = 60 * 60_000;

/** Spec 049, R3 et R4 : une ligne figée au règlement. */
export interface ReceiptLine {
  name: string;
  quantity: number;
  unitPriceMinor: number;
  /** 0 pour une ligne offerte. */
  totalMinor: number;
  /** Plats d'une formule (spec 032) et options (spec 038). */
  details: string[];
  offered: boolean;
  /** Spec 033 : prix de la carte quand la ligne était en promotion. */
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
}

/** Ce que voit le détenteur du lien : pas d'identifiant interne des commandes. */
export type PublicReceiptView = Omit<OrderReceiptView, 'requestIds'>;

const RECEIPT_INCLUDE = {
  establishment: { select: { timezone: true, logoImageId: true } },
} satisfies Prisma.OrderReceiptInclude;

type ReceiptRow = Prisma.OrderReceiptGetPayload<{ include: typeof RECEIPT_INCLUDE }>;

function toView(row: ReceiptRow): OrderReceiptView {
  return {
    id: row.id,
    number: row.number,
    createdAt: row.createdAt.toISOString(),
    timezone: row.establishment.timezone,
    currency: row.currency,
    amountMinor: row.amountMinor,
    establishment: { name: row.establishmentName, address: row.address, phone: row.phone, logoImageId: row.establishment.logoImageId },
    tableLabel: row.tableLabel,
    servedBy: row.servedBy,
    lines: row.lines as unknown as ReceiptLine[],
    requestIds: row.requestIds,
  };
}

function toPublicView(row: ReceiptRow): PublicReceiptView {
  const view: Partial<OrderReceiptView> = toView(row);
  delete view.requestIds;
  return view as PublicReceiptView;
}

const expired = () =>
  new HttpException({ code: 'RECEIPT_EXPIRED', message: "Ce reçu n'est plus disponible. Demandez-le à l'établissement." }, HttpStatus.GONE);
const receiptNotFound = () => notFound('RECEIPT_NOT_FOUND', 'Reçu introuvable.');

interface FrozenNamed {
  name?: unknown;
}

/** Spec 032 et 038 : plats choisis d'une formule, puis options (« + Fromage »). */
function detailsOf(choices: Prisma.JsonValue | null, options: Prisma.JsonValue | null): string[] {
  const names = (value: Prisma.JsonValue | null) =>
    Array.isArray(value) ? value.map((entry) => (entry as FrozenNamed | null)?.name).filter((name): name is string => typeof name === 'string') : [];
  return [...names(choices), ...names(options).map((name) => `+ ${name}`)];
}

@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  // ------------------------------------------------------------ création

  /**
   * Spec 049, R1 : un reçu par geste de règlement, et pour « Régler la table » un reçu par session
   * (les commandes prises par le personnel, sans session, en forment un de plus). Appelé dans la
   * transaction du règlement : pas de reçu sans règlement validé, pas de numéro perdu (R2).
   */
  async createForRequests(tx: Tx, requestIds: string[], actorUserId: string | null): Promise<OrderReceiptView[]> {
    if (requestIds.length === 0) return [];
    const requests = await tx.serviceRequest.findMany({
      where: { id: { in: requestIds }, paidAt: { not: null } },
      include: {
        items: { include: { offer: { select: { id: true } } }, orderBy: { name: 'asc' } },
        table: { select: { label: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (requests.length === 0) return [];
    const groups = new Map<string, typeof requests>();
    for (const request of requests) {
      const key = request.sessionId ?? '';
      groups.set(key, [...(groups.get(key) ?? []), request]);
    }
    const first = requests[0];
    const [establishment, actor] = await Promise.all([
      tx.establishment.findUniqueOrThrow({ where: { id: first.establishmentId }, select: { name: true, address: true, phone: true, currency: true, timezone: true } }),
      actorUserId ? tx.user.findUnique({ where: { id: actorUserId }, select: { firstName: true } }) : null,
    ]);
    const receipts: OrderReceiptView[] = [];
    for (const [sessionKey, group] of groups) {
      const now = new Date();
      const year = receiptYear(now, establishment.timezone);
      // R2 : la ligne du compteur, verrouillée par la mise à jour, sérialise les règlements simultanés de l'établissement.
      const [counter] = await tx.$queryRaw<{ last: number }[]>`
        INSERT INTO "OrderReceiptCounter" ("establishmentId", "year", "last") VALUES (${first.establishmentId}::uuid, ${year}, 1)
        ON CONFLICT ("establishmentId", "year") DO UPDATE SET "last" = "OrderReceiptCounter"."last" + 1
        RETURNING "last"`;
      const lines: ReceiptLine[] = group.flatMap((request) =>
        request.items.map((item) => {
          const offered = item.offer !== null;
          return {
            name: item.name,
            quantity: item.quantity,
            unitPriceMinor: item.unitPriceMinor,
            totalMinor: offered ? 0 : item.unitPriceMinor * item.quantity,
            details: detailsOf(item.choices, item.options),
            offered,
            listPriceMinor: item.listPriceMinor,
          };
        }),
      );
      const row = await tx.orderReceipt.create({
        data: {
          tenantId: first.tenantId,
          establishmentId: first.establishmentId,
          tableId: group[0].tableId,
          sessionId: sessionKey || null,
          number: formatReceiptNumber(year, counter.last),
          amountMinor: group.reduce((sum, request) => sum + (request.totalMinor ?? 0), 0),
          currency: establishment.currency,
          lines: lines as unknown as Prisma.InputJsonArray,
          requestIds: group.map((request) => request.id),
          tableLabel: group[0].table.label,
          servedBy: actor?.firstName ?? null,
          establishmentName: establishment.name,
          address: establishment.address,
          phone: establishment.phone,
          createdById: actorUserId,
          createdAt: now,
        },
        include: RECEIPT_INCLUDE,
      });
      // R13 : numéro, montant et auteur au journal de l'établissement.
      await this.audit.record(
        {
          action: 'receipt.created',
          tenantId: row.tenantId,
          establishmentId: row.establishmentId,
          actorId: actorUserId,
          entityType: 'OrderReceipt',
          entityId: row.id,
          metadata: { number: row.number, amountMinor: row.amountMinor, table: row.tableLabel },
        },
        tx,
      );
      if (row.sessionId) await this.outbox.add(tx, row, 'receipt.created', { receiptId: row.id, sessionIds: [row.sessionId] });
      receipts.push(toView(row));
    }
    return receipts;
  }

  // ------------------------------------------------------------ personnel

  /** R11 et CA-049-14 : sans limite de durée pour l'établissement. */
  async byNumber(scope: Scope, input: string): Promise<OrderReceiptView> {
    const number = normalizeReceiptNumber(input);
    if (!number) throw receiptNotFound();
    const row = await this.prisma.orderReceipt.findFirst({
      where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId, number },
      include: RECEIPT_INCLUDE,
    });
    if (!row) throw receiptNotFound();
    return toView(row);
  }

  async byRequest(scope: Scope, requestId: string): Promise<OrderReceiptView> {
    const row = await this.prisma.orderReceipt.findFirst({
      where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId, requestIds: { has: requestId } },
      include: RECEIPT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    if (!row) throw receiptNotFound();
    return toView(row);
  }

  /** R10 bis : le personnel rouvre un lien de 60 minutes à tout moment. */
  async staffLink(scope: Scope, id: string): Promise<{ token: string; expiresAt: string }> {
    const row = await this.prisma.orderReceipt.findFirst({ where: { id, tenantId: scope.tenantId, establishmentId: scope.establishmentId }, select: { id: true } });
    if (!row) throw receiptNotFound();
    return this.link(row.id, new Date(Date.now() + GUEST_ACCESS_MS));
  }

  // ------------------------------------------------------------ client

  /**
   * R5 et R10 : les reçus de sa session, encore ouverts, du plus récent au plus ancien (spec 048).
   * Les identifiants de ses propres commandes rendent la pastille « Réglée » de « Ma note » touchable.
   */
  async forGuest(guest: GuestSession): Promise<OrderReceiptView[]> {
    const rows = await this.prisma.orderReceipt.findMany({
      where: { sessionId: guest.id, establishmentId: guest.establishmentId, createdAt: { gt: new Date(Date.now() - GUEST_ACCESS_MS) } },
      include: RECEIPT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toView);
  }

  /** R7 : lien pour WhatsApp quand le navigateur ne partage pas de fichier ; il expire avec l'accès client. */
  async guestLink(guest: GuestSession, id: string): Promise<{ token: string; expiresAt: string }> {
    const row = await this.prisma.orderReceipt.findFirst({ where: { id, sessionId: guest.id, establishmentId: guest.establishmentId }, select: { id: true, createdAt: true } });
    if (!row) throw receiptNotFound();
    const expiresAt = new Date(row.createdAt.getTime() + GUEST_ACCESS_MS);
    if (expiresAt <= new Date()) throw expired();
    return this.link(row.id, expiresAt);
  }

  /** R10 : un lien modifié est introuvable ; un lien expiré ne rend ni les lignes ni le montant. */
  async byToken(token: string): Promise<PublicReceiptView> {
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) throw receiptNotFound();
    const link = await this.prisma.orderReceiptLink.findUnique({ where: { tokenHash: hashToken(token) }, include: { receipt: { include: RECEIPT_INCLUDE } } });
    if (!link) throw receiptNotFound();
    if (link.expiresAt <= new Date()) throw expired();
    return toPublicView(link.receipt);
  }

  private async link(receiptId: string, expiresAt: Date): Promise<{ token: string; expiresAt: string }> {
    const token = randomToken(32);
    await this.prisma.orderReceiptLink.create({ data: { receiptId, tokenHash: hashToken(token), expiresAt } });
    return { token, expiresAt: expiresAt.toISOString() };
  }
}

/** Le service seul, importé par les règlements : sans les contrôleurs, qui dépendent du temps réel (lui-même importe les règlements). */
@Module({ providers: [ReceiptsService], exports: [ReceiptsService] })
export class ReceiptsCoreModule {}

