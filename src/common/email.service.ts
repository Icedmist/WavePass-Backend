import { Injectable, Logger } from '@nestjs/common';

export interface ActivationReceiptEmailParams {
  to: string;
  code: string;
  planLabel: string;
  amountNgn: number;
  durationDays: number;
  expiresAt: Date;
  reference: string;
  venueName?: string | null;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  private get resendApiKey(): string {
    return (process.env.RESEND_API_KEY || '').trim();
  }

  private get fromAddress(): string {
    return (process.env.EMAIL_FROM || 'WavePass <receipts@nexawavepass.com>').trim();
  }

  private get mailWebhookUrl(): string {
    return (process.env.MAIL_WEBHOOK_URL || '').trim();
  }

  async sendActivationReceipt(params: ActivationReceiptEmailParams): Promise<{ sent: boolean; provider: string; error?: string }> {
    const subject = `WavePass Activation Confirmed — ₦${params.amountNgn.toLocaleString('en-NG')} (${params.planLabel})`;
    const html = this.buildActivationReceiptHtml(params);
    const text = [
      'WavePass Activation Receipt',
      `Plan: ${params.planLabel} (${params.durationDays} days)`,
      `Amount Paid: NGN ${params.amountNgn.toLocaleString('en-NG')}`,
      `Activation Code: ${params.code}`,
      `Active Until: ${params.expiresAt.toDateString()}`,
      `Payment Reference: ${params.reference}`,
      params.venueName ? `Venue: ${params.venueName}` : '',
      'Your account has been unlocked automatically. Return to the WavePass app to continue.',
    ].filter(Boolean).join('\n');

    if (this.resendApiKey) {
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: this.fromAddress,
            to: [params.to],
            subject,
            html,
            text,
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (res.ok) {
          this.logger.log(`Activation receipt emailed via Resend to ${params.to} (${params.reference})`);
          return { sent: true, provider: 'resend' };
        }
        const errBody = await res.text().catch(() => '');
        this.logger.warn(`Resend email failed (${res.status}) for ${params.to}: ${errBody}`);
        return { sent: false, provider: 'resend', error: `HTTP ${res.status}` };
      } catch (err: any) {
        this.logger.warn(`Resend email error for ${params.to}: ${err?.message}`);
        return { sent: false, provider: 'resend', error: err?.message };
      }
    }

    if (this.mailWebhookUrl) {
      try {
        const res = await fetch(this.mailWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: params.to, from: this.fromAddress, subject, html, text }),
          signal: AbortSignal.timeout(10000),
        });
        if (res.ok) {
          this.logger.log(`Activation receipt sent via webhook to ${params.to} (${params.reference})`);
          return { sent: true, provider: 'webhook' };
        }
        return { sent: false, provider: 'webhook', error: `HTTP ${res.status}` };
      } catch (err: any) {
        this.logger.warn(`Mail webhook error for ${params.to}: ${err?.message}`);
        return { sent: false, provider: 'webhook', error: err?.message };
      }
    }

    this.logger.log(
      `[Email Receipt Queued/Logged — set RESEND_API_KEY to dispatch live] to=${params.to} code=${params.code} amount=₦${params.amountNgn} expiresAt=${params.expiresAt.toISOString()} ref=${params.reference}`,
    );
    return { sent: false, provider: 'log' };
  }

  buildActivationReceiptHtml(params: ActivationReceiptEmailParams): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const amount = `₦${params.amountNgn.toLocaleString('en-NG')}`;
    const expiry = params.expiresAt.toDateString();
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;padding:24px;margin:0">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:28px">
    <h2 style="margin:0 0 8px;color:#0f172a">WavePass Activation Confirmed</h2>
    <p style="margin:0 0 18px;color:#475569;font-size:14px">Thank you! Your Paystack payment has been verified and your WavePass account is now active.</p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:16px;text-align:center;margin-bottom:18px">
      <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#15803d;text-transform:uppercase">Activation Code</div>
      <div style="font-family:monospace;font-size:20px;font-weight:800;letter-spacing:2px;color:#0f172a;margin-top:6px">${esc(params.code)}</div>
    </div>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <tr><td style="padding:8px 0;color:#64748b">Plan</td><td style="padding:8px 0;text-align:right;font-weight:700">${esc(params.planLabel)}</td></tr>
      <tr><td style="padding:8px 0;color:#64748b;border-top:1px solid #f1f5f9">Amount Paid</td><td style="padding:8px 0;text-align:right;font-weight:700;border-top:1px solid #f1f5f9">${esc(amount)}</td></tr>
      <tr><td style="padding:8px 0;color:#64748b;border-top:1px solid #f1f5f9">Active Until</td><td style="padding:8px 0;text-align:right;font-weight:700;border-top:1px solid #f1f5f9">${esc(expiry)}</td></tr>
      ${params.venueName ? `<tr><td style="padding:8px 0;color:#64748b;border-top:1px solid #f1f5f9">Venue</td><td style="padding:8px 0;text-align:right;font-weight:700;border-top:1px solid #f1f5f9">${esc(params.venueName)}</td></tr>` : ''}
      <tr><td style="padding:8px 0;color:#64748b;border-top:1px solid #f1f5f9">Reference</td><td style="padding:8px 0;text-align:right;font-family:monospace;font-size:12px;border-top:1px solid #f1f5f9">${esc(params.reference)}</td></tr>
    </table>
    <p style="margin:20px 0 0;color:#64748b;font-size:12px">Your venue access is unlocked automatically — open the WavePass app to continue.</p>
  </div>
</body>
</html>`;
  }
}
