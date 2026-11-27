import { Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Matches } from 'class-validator';
import { AllowSettledSession, CurrentGuest, CurrentScope, Public, RequirePermissions } from '../../commons/decorators';
import { GuestSessionGuard, SESSION_HEADER } from '../../commons/guards/guest-session.guard';
import type { GuestSession, Scope } from '../../commons/types';
import { notFound } from '../../commons/utils/errors';
import { rateLimit } from '../../commons/utils/rate-limit';
import { RealtimeModule } from '../realtime/realtime.module';
import { ReceiptsCoreModule, ReceiptsService } from './receipts.service';

class FindReceiptQuery {
  @ApiProperty({ example: '2026-0042' })
  @Matches(/^\d{4}-\d{4,}$/, { message: 'Numéro de reçu attendu : AAAA-NNNN.' })
  number!: string;
}

@ApiTags('Reçus')
@Controller({ path: 'establishments/:establishmentId/receipts', version: '1' })
export class ReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get()
  @RequirePermissions('requests.read')
  @ApiOperation({ summary: 'Spec 049, R11 : retrouver un reçu par son numéro' })
  find(@CurrentScope() scope: Scope, @Query() query: FindReceiptQuery) {
    return this.receipts.findByNumber(scope, query.number);
  }

  @Get('by-request/:requestId')
  @RequirePermissions('requests.read')
  @ApiOperation({ summary: "Spec 049, R11 : le reçu d'une commande réglée" })
  byRequest(@CurrentScope() scope: Scope, @Param('requestId', ParseUUIDPipe) requestId: string) {
    return this.receipts.findByRequest(scope, requestId);
  }

  @Post(':id/link')
  @HttpCode(200)
  @RequirePermissions('requests.read')
  @ApiOperation({ summary: 'Spec 049, R10 bis : nouveau lien public de 60 minutes' })
  link(@CurrentScope() scope: Scope, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.staffLink(scope, id);
  }
}

@Public()
@ApiTags('Reçus')
@Controller({ path: 'guest/receipts', version: '1' })
export class GuestReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get()
  @UseGuards(GuestSessionGuard)
  @AllowSettledSession()
  @ApiHeader({ name: SESSION_HEADER, required: true })
  @ApiOperation({ summary: 'Spec 049, R5 : les reçus de ma session (60 minutes)' })
  list(@CurrentGuest() guest: GuestSession) {
    return this.receipts.listForGuest(guest);
  }

  @Post(':id/link')
  @HttpCode(200)
  @UseGuards(GuestSessionGuard)
  @AllowSettledSession()
  @Throttle(rateLimit(20, 60_000))
  @ApiHeader({ name: SESSION_HEADER, required: true })
  @ApiOperation({ summary: 'Spec 049, R7 : lien de partage WhatsApp (expire 60 minutes après le règlement)' })
  link(@CurrentGuest() guest: GuestSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.guestLink(guest, id);
  }
}

@Public()
@ApiTags('Reçus')
@Controller({ path: 'receipts/public', version: '1' })
export class PublicReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get(':token')
  @Throttle(rateLimit(30, 60_000))
  @ApiOperation({ summary: 'Spec 049, R10 : un reçu par son lien public' })
  show(@Param('token') token: string) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) throw notFound('RECEIPT_NOT_FOUND', 'Reçu introuvable.');
    return this.receipts.findByToken(token);
  }
}

/** Spec 049 : les routes des reçus (personnel, client, lien public). */
@Module({
  imports: [ReceiptsCoreModule, RealtimeModule],
  controllers: [ReceiptsController, GuestReceiptsController, PublicReceiptsController],
})
export class ReceiptsModule {}
