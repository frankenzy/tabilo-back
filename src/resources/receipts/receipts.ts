import { Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';
import { AllowSettledSession, CurrentGuest, CurrentScope, Public, RequirePermissions } from '../../commons/decorators';
import { GuestSessionGuard, SESSION_HEADER } from '../../commons/guards/guest-session.guard';
import type { GuestSession, Scope } from '../../commons/types';
import { rateLimit } from '../../commons/utils/rate-limit';
import { RealtimeModule } from '../realtime/realtime.module';
import { ReceiptsCoreModule, ReceiptsService } from './receipts.service';

/** Spec 049 : routes du reçu (personnel, client, lien public). Le service vit dans receipts.service.ts. */

export class ReceiptNumberQuery {
  @ApiProperty({ example: '2026-0042' })
  @IsString() @MaxLength(20)
  number: string;
}

@ApiTags('Reçus')
@ApiBearerAuth()
@Controller({ path: 'establishments/:establishmentId/receipts', version: '1' })
export class ReceiptsStaffController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get()
  @RequirePermissions('requests.read')
  @ApiOperation({ summary: 'Spec 049, R11 : retrouver un reçu par son numéro' })
  byNumber(@CurrentScope() scope: Scope, @Query() query: ReceiptNumberQuery) {
    return this.receipts.byNumber(scope, query.number);
  }

  @Get('by-request/:requestId')
  @RequirePermissions('requests.read')
  @ApiOperation({ summary: "Spec 049, R11 : le reçu d'une commande réglée" })
  byRequest(@CurrentScope() scope: Scope, @Param('requestId', ParseUUIDPipe) requestId: string) {
    return this.receipts.byRequest(scope, requestId);
  }

  @Post(':id/link')
  @HttpCode(200)
  @RequirePermissions('requests.read')
  @ApiOperation({ summary: 'Spec 049, R10 bis : un lien public de 60 minutes vers le reçu' })
  link(@CurrentScope() scope: Scope, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.staffLink(scope, id);
  }
}

@ApiTags('Parcours client (sans compte)')
@Public()
@Controller({ path: 'guest/receipts', version: '1' })
@UseGuards(GuestSessionGuard)
@AllowSettledSession()
@ApiHeader({ name: SESSION_HEADER, required: true })
export class ReceiptsGuestController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get()
  @ApiOperation({ summary: 'Spec 049, R5 : les reçus de la session, 60 minutes après le règlement' })
  list(@CurrentGuest() guest: GuestSession) {
    return this.receipts.forGuest(guest);
  }

  @Post(':id/link')
  @HttpCode(200)
  @Throttle(rateLimit(20, 60_000))
  @ApiOperation({ summary: 'Spec 049, R7 : lien du reçu à envoyer sur WhatsApp' })
  link(@CurrentGuest() guest: GuestSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.guestLink(guest, id);
  }
}

@ApiTags('Reçus')
@Public()
@Controller({ path: 'receipts/public', version: '1' })
export class ReceiptsPublicController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get(':token')
  @Throttle(rateLimit(30, 60_000))
  @ApiOperation({ summary: 'Spec 049, R10 : le reçu ouvert par son lien, sans connexion' })
  byToken(@Param('token') token: string) {
    return this.receipts.byToken(token);
  }
}

@Module({
  imports: [ReceiptsCoreModule, RealtimeModule],
  controllers: [ReceiptsStaffController, ReceiptsGuestController, ReceiptsPublicController],
})
export class ReceiptsModule {}
