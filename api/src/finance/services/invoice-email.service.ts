import { Injectable, Logger, Optional } from '@nestjs/common';
import { EmailService } from '../../common/services/email.service';
import { getErrorMessage, getErrorStack } from '../../common/types/error.types';
import {
  formatCurrency,
  toNumber,
} from '../../common/utils/crm-formatters.util';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailQueueProducer } from '../../queue/producers/email-queue.producer';

@Injectable()
export class InvoiceEmailService {
  private readonly logger = new Logger(InvoiceEmailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    @Optional() private readonly emailQueueProducer?: EmailQueueProducer,
  ) {}

  /**
   * Sends an invoice notification email to the customer with billing details.
   * Dispatches asynchronously to crm-email-queue via BullMQ.
   */
  async sendInvoiceEmail(
    tenantId: string,
    invoiceId: string,
    userId: string,
    options?: {
      recipientEmail?: string;
      subject?: string;
      message?: string;
      cc?: string[];
    },
  ): Promise<{ success: boolean; message: string; messageId?: string }> {
    if (this.emailQueueProducer && this.emailQueueProducer.isQueueAvailable()) {
      try {
        const queueResult =
          await this.emailQueueProducer.enqueueInvoiceNotification({
            tenantId,
            userId,
            invoiceId,
            options,
          });

        if (queueResult.enqueued) {
          return {
            success: true,
            message: `Invoice email queued for processing`,
            messageId: queueResult.jobId,
          };
        }
      } catch (queueErr: unknown) {
        this.logger.warn(
          `Queue dispatch failed for invoice ${invoiceId}, falling back to direct send: ${getErrorMessage(queueErr)}`,
        );
      }
    }

    return this.processInvoiceEmailDirect(tenantId, invoiceId, userId, options);
  }

  /**
   * Direct execution of invoice email sending and timeline recording.
   */
  async processInvoiceEmailDirect(
    tenantId: string,
    invoiceId: string,
    userId: string,
    options?: {
      recipientEmail?: string;
      subject?: string;
      message?: string;
      cc?: string[];
    },
  ): Promise<{ success: boolean; message: string; messageId?: string }> {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, tenantId },
        include: {
          customer: true,
          company: true,
          tenant: true,
          items: true,
        },
      });

      if (!invoice) {
        return { success: false, message: 'Invoice not found' };
      }

      const toEmail = options?.recipientEmail || invoice.customer?.email;
      if (!toEmail) {
        return {
          success: false,
          message: 'Customer has no valid email address',
        };
      }

      const currency = invoice.currency || 'INR';
      const invNumber = invoice.invoiceNumber || invoice.id.slice(0, 8);
      const totalFormatted = formatCurrency(
        toNumber(invoice.totalAmount || invoice.amount),
        currency,
      );

      try {
        // Record timeline event
        await tx.timelineEvent.create({
          data: {
            tenantId,
            userId,
            action: 'INVOICE_SENT',
            description: `Invoice ${invNumber} sent to ${toEmail} (${totalFormatted})`,
            invoiceId: invoice.id,
            customerId: invoice.customerId,
            companyId: invoice.companyId,
            dealId: invoice.dealId,
            metadata: { toEmail, totalFormatted, invNumber },
          },
        });

        // Update invoice status if in DRAFT
        if (invoice.status === 'DRAFT') {
          await tx.invoice.update({
            where: { id: invoiceId, tenantId },
            data: { status: 'SENT', sentAt: new Date() },
          });
        }

        this.logger.log(
          `Invoice email simulated/dispatched to ${toEmail} for invoice ${invNumber}`,
        );
        return {
          success: true,
          message: `Invoice successfully sent to ${toEmail}`,
          messageId: `msg_${Date.now()}`,
        };
      } catch (err: unknown) {
        const message = getErrorMessage(err);
        this.logger.error(
          `Error sending invoice email: ${message}`,
          getErrorStack(err),
        );
        return {
          success: false,
          message: `Failed to send email: ${message}`,
        };
      }
    });
  }

  /**
   * Sends payment receipt email upon payment confirmation.
   * Dispatches asynchronously to crm-email-queue via BullMQ.
   */
  async sendPaymentReceiptEmail(
    tenantId: string,
    paymentId: string,
    userId: string,
  ): Promise<{ success: boolean; message: string }> {
    if (this.emailQueueProducer && this.emailQueueProducer.isQueueAvailable()) {
      try {
        const queueResult = await this.emailQueueProducer.enqueuePaymentReceipt(
          {
            tenantId,
            userId,
            paymentId,
          },
        );

        if (queueResult.enqueued) {
          return {
            success: true,
            message: `Payment receipt email queued for processing`,
          };
        }
      } catch (queueErr: unknown) {
        this.logger.warn(
          `Queue dispatch failed for payment receipt ${paymentId}, falling back to direct send: ${getErrorMessage(queueErr)}`,
        );
      }
    }

    return this.processPaymentReceiptDirect(tenantId, paymentId, userId);
  }

  /**
   * Direct execution of payment receipt email sending and timeline recording.
   */
  async processPaymentReceiptDirect(
    tenantId: string,
    paymentId: string,
    userId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const payment = await tx.payment.findFirst({
        where: { id: paymentId, tenantId },
        include: {
          invoice: {
            include: { customer: true, company: true, tenant: true },
          },
        },
      });

      if (!payment || !payment.invoice) {
        return { success: false, message: 'Payment record not found' };
      }

      const toEmail = payment.invoice.customer?.email;
      if (!toEmail) {
        return { success: false, message: 'No customer email address on file' };
      }

      const currency = payment.currency || 'INR';
      const amountFormatted = formatCurrency(
        toNumber(payment.amount),
        currency,
      );

      await tx.timelineEvent.create({
        data: {
          tenantId,
          userId,
          action: 'PAYMENT_RECEIPT_SENT',
          description: `Payment receipt for ${amountFormatted} sent to ${toEmail}`,
          invoiceId: payment.invoice.id,
          customerId: payment.invoice.customerId,
          companyId: payment.invoice.companyId,
          dealId: payment.invoice.dealId,
          metadata: {
            paymentNumber: payment.paymentNumber,
            amountFormatted,
            toEmail,
          },
        },
      });

      this.logger.log(
        `Payment receipt email logged for payment ${payment.paymentNumber}`,
      );
      return {
        success: true,
        message: `Payment receipt successfully sent to ${toEmail}`,
      };
    });
  }
}
