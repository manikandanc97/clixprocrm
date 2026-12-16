import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { Roles } from '../../auth/roles.decorator';
import { RolesGuard } from '../../auth/roles.guard';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { TenantGuard } from '../../auth/tenant.guard';
import { SubscriptionEntitlementService } from '../../common/plans/subscription-entitlement.service';
import {
  assertTenantRequest,
  type TenantRequest,
} from '../../common/types/request.types';

class CalculateQuoteDto {
  @IsString()
  @IsNotEmpty()
  planId: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  seats?: number;

  @IsOptional()
  @IsString()
  billingCycle?: 'monthly' | 'annual';
}

class CreateCheckoutOrderDto {
  @IsString()
  @IsNotEmpty()
  planId: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  seats?: number;

  @IsOptional()
  @IsString()
  billingCycle?: 'monthly' | 'annual';
}

class VerifyPaymentDto {
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @IsString()
  @IsNotEmpty()
  paymentId: string;

  @IsString()
  @IsNotEmpty()
  signature: string;

  @IsString()
  @IsNotEmpty()
  planId: string;

  @IsOptional()
  @IsString()
  billingCycle?: 'monthly' | 'annual';

  @IsOptional()
  @IsNumber()
  @Min(1)
  seats?: number;
}

class SwitchCycleDto {
  @IsString()
  @IsNotEmpty()
  billingCycle: 'monthly' | 'annual';
}

class ChangePlanDto {
  @IsString()
  @IsNotEmpty()
  planId: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  seats?: number;

  @IsOptional()
  @IsString()
  billingCycle?: 'monthly' | 'annual';
}

class EnterpriseInquiryDto {
  @IsOptional()
  @IsString()
  message?: string;

  @IsOptional()
  @IsString()
  teamSize?: string;

  @IsOptional()
  @IsString()
  phone?: string;
}

@Controller('crm/subscription')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class SubscriptionController {
  constructor(
    private readonly entitlementService: SubscriptionEntitlementService,
  ) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'SUPPORT', 'EMPLOYEE', 'USER')
  async getSubscription(@Req() req: TenantRequest) {
    assertTenantRequest(req);
    const data = await this.entitlementService.getWorkspaceSubscription(
      req.tenantId,
    );
    return { success: true, data };
  }

  @Post('quote')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'SUPPORT', 'EMPLOYEE', 'USER')
  async calculateQuote(
    @Req() req: TenantRequest,
    @Body() body: CalculateQuoteDto,
  ) {
    assertTenantRequest(req);
    if (!body?.planId) {
      throw new BadRequestException('planId is required.');
    }
    const data = await this.entitlementService.calculateQuote(
      req.tenantId,
      body.planId,
      body.seats,
      body.billingCycle || 'monthly',
    );
    return { success: true, data };
  }

  @Post('create-checkout-order')
  @Roles('ADMIN')
  async createCheckoutOrder(
    @Req() req: TenantRequest,
    @Body() body: CreateCheckoutOrderDto,
  ) {
    assertTenantRequest(req);
    if (!body?.planId) {
      throw new BadRequestException('planId is required.');
    }
    const userId = req.user.id || req.user.sub;
    const result = await this.entitlementService.createCheckoutOrder(
      req.tenantId,
      body.planId,
      body.seats,
      body.billingCycle || 'monthly',
      userId,
    );
    return { success: true, data: result };
  }

  @Post('verify-payment')
  @Roles('ADMIN')
  async verifyPayment(
    @Req() req: TenantRequest,
    @Body() body: VerifyPaymentDto,
  ) {
    assertTenantRequest(req);
    if (
      !body?.orderId ||
      !body?.paymentId ||
      !body?.signature ||
      !body?.planId
    ) {
      throw new BadRequestException(
        'orderId, paymentId, signature, and planId are required.',
      );
    }
    const userId = req.user.id || req.user.sub;
    const result = await this.entitlementService.verifyAndActivatePayment(
      req.tenantId,
      body,
      userId,
    );
    return {
      success: true,
      message: 'Payment verified and plan activated successfully.',
      data: result,
    };
  }

  @Post('switch-cycle')
  @Roles('ADMIN')
  async switchCycle(@Req() req: TenantRequest, @Body() body: SwitchCycleDto) {
    assertTenantRequest(req);
    if (!body?.billingCycle) {
      throw new BadRequestException('billingCycle is required.');
    }
    const userId = req.user.id || req.user.sub;
    const result = await this.entitlementService.switchBillingCycle(
      req.tenantId,
      body.billingCycle,
      userId,
    );
    return { success: true, data: result };
  }

  @Get('invoices')
  @Roles('ADMIN')
  async getInvoices(@Req() req: TenantRequest) {
    assertTenantRequest(req);
    const data = await this.entitlementService.getWorkspaceInvoices(
      req.tenantId,
    );
    return { success: true, data };
  }

  @Post('change-plan')
  @Roles('ADMIN')
  async changePlan(@Req() req: TenantRequest, @Body() body: ChangePlanDto) {
    assertTenantRequest(req);
    if (!body?.planId) {
      throw new BadRequestException('planId is required.');
    }
    const data = await this.entitlementService.changePlan(
      req.tenantId,
      body.planId,
      body.billingCycle || 'monthly',
      body.seats,
    );
    return {
      success: true,
      message: `Successfully switched to ${data.planName} plan.`,
      data,
    };
  }

  @Post('contact-sales')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'SUPPORT', 'EMPLOYEE', 'USER')
  async contactSales(
    @Req() req: TenantRequest,
    @Body() body: EnterpriseInquiryDto,
  ) {
    assertTenantRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const result = await this.entitlementService.submitEnterpriseInquiry(
      req.tenantId,
      userId,
      body,
    );
    return result;
  }
}
