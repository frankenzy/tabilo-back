import { Module } from '@nestjs/common';
import { ReferralsModule } from '../referrals/referrals';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

@Module({ imports: [ReferralsModule], controllers: [AuthController], providers: [AuthService] })
export class AuthModule {}
