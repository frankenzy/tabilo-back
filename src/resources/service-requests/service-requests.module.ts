import { Module } from '@nestjs/common';
import { ReceiptsCoreModule } from '../receipts/receipts.service';
import { ServiceRequestsController } from './service-requests.controller';
import { ServiceRequestsService } from './service-requests.service';

/** Demandes de service : création, affectations et cycle de vie. */
@Module({
  imports: [ReceiptsCoreModule],
  controllers: [ServiceRequestsController],
  providers: [ServiceRequestsService],
  exports: [ServiceRequestsService],
})
export class ServiceRequestsModule {}
