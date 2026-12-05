import { Body, Controller, Get, Header, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AdminService } from './admin.service';
import { AdminAuthService } from './admin-auth.service';
import { AdminAuthGuard } from './admin-auth.guard';

@Throttle({ strict: { ttl: 60000, limit: 10 } })
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly auth: AdminAuthService,
  ) {}

  @Post('verify-password')
  verifyPassword(@Body() body: { email?: string; password: string }) {
    const ok = this.auth.verifyPassword(body.password || '', body.email);
    if (!ok) return { ok: false, role: null };
    const { token, expiresIn } = this.auth.signAdminToken(body.email);
    return { ok: true, role: 'admin', token, expiresIn, email: body.email || undefined };
  }

  @Post('change-password')
  changePassword(@Body() body: { email?: string; currentPassword: string; newPassword: string }) {
    if (!body.currentPassword || !body.newPassword) {
      return { ok: false, error: 'Both current password and new password are required' };
    }
    const success = this.auth.changePassword(body.currentPassword, body.newPassword, body.email);
    if (!success) {
      return { ok: false, error: 'Current password is incorrect' };
    }
    const { token, expiresIn } = this.auth.signAdminToken(body.email);
    return { ok: true, message: 'Password updated successfully', token, expiresIn };
  }

  @Get('profile')
  async getProfile(@Query('email') email?: string) {
    const targetEmail = (email || this.auth.getAdminEmail()).toLowerCase().trim();
    const user = await this.admin.getUserProfile(targetEmail);
    return { ok: true, email: targetEmail, user: user || { email: targetEmail, name: 'Venue Owner' } };
  }

  @Get('update-profile')
  async getUpdateProfile(@Query('email') email?: string) {
    const targetEmail = (email || this.auth.getAdminEmail()).toLowerCase().trim();
    const user = await this.admin.getUserProfile(targetEmail);
    return {
      ok: true,
      email: targetEmail,
      user: user || { email: targetEmail, name: 'Venue Owner' },
      message: 'Admin profile endpoint. Use POST with { email, name, newEmail } to update profile details.',
    };
  }

  @Post('update-profile')
  async updateProfile(@Body() body: { email?: string; name?: string; newEmail?: string }) {
    if (body.newEmail) {
      this.auth.updateAdminEmail(body.newEmail);
    }
    const user = await this.admin.updateUserProfile(body.email, body.name, body.newEmail);
    return { ok: true, message: 'Profile updated successfully', user };
  }

  @Post('delete-account')
  async deleteAccount(@Body() body: { email?: string; password: string }) {
    if (!body.password) {
      return { ok: false, error: 'Password is required to delete account' };
    }
    const check = await this.auth.verifyUserOrAdminPassword(body.password, body.email);
    if (!check.ok) {
      return { ok: false, error: 'Incorrect password. Account deletion rejected.' };
    }
    const result = await this.admin.deleteUserAccount(body.email, check.supabaseUserId);
    return { ok: true, message: 'Account deleted successfully', result };
  }

  @UseGuards(AdminAuthGuard)
  @Get('stats')
  stats() {
    return this.admin.getStats();
  }

  @UseGuards(AdminAuthGuard)
  @Get('webhook-logs')
  webhookLogs(@Query('limit') limit?: string) {
    return this.admin.getWebhookLogs(limit ? parseInt(limit, 10) : 50);
  }

  @UseGuards(AdminAuthGuard)
  @Post('reconcile')
  reconcile(@Query('venueId') venueId?: string) {
    return this.admin.reconcile(venueId);
  }

  @UseGuards(AdminAuthGuard)
  @Post('cleanup')
  cleanup(@Query('venueId') venueId?: string) {
    return this.admin.cleanup(venueId);
  }

  @UseGuards(AdminAuthGuard)
  @Get('verify/:reference')
  verifyReference(@Param('reference') reference: string) {
    return this.admin.verifyReference(reference);
  }

  @UseGuards(AdminAuthGuard)
  @Get('review-queue')
  reviewQueue(@Query('venueId') venueId?: string) {
    return this.admin.getReviewQueue(venueId);
  }

  @Get('metrics')
  metrics(@Query('days') days?: string) {
    return this.admin.getMetrics(days ? parseInt(days, 10) : 7);
  }

  @Get('funnel')
  funnel(@Query('venueId') venueId?: string, @Query('days') days?: string) {
    return this.admin.getFunnel(venueId, days ? parseInt(days, 10) : 7);
  }

  // ── Fleet & System Health ────────────────────────────────────────────────

  @UseGuards(AdminAuthGuard)
  @Get('fleet')
  fleet() {
    return this.admin.getFleetOverview();
  }

  @UseGuards(AdminAuthGuard)
  @Get('system-health')
  systemHealth() {
    return this.admin.getSystemHealth();
  }

  // ── Audits Engine ────────────────────────────────────────────────────────

  @UseGuards(AdminAuthGuard)
  @Get('audits')
  getAudits(@Query('category') category?: string, @Query('limit') limit?: string) {
    return this.admin.getAuditLogs(category, limit ? parseInt(limit, 10) : 100);
  }

  @UseGuards(AdminAuthGuard)
  @Post('audits')
  logAudit(@Body() body: { action: string; category?: string; actor?: string; details?: any; status?: string }) {
    return this.admin.logAudit(body);
  }

  // ── Activation Codes ─────────────────────────────────────────────────────

  @UseGuards(AdminAuthGuard)
  @Get('activation-codes')
  listActivationCodes() {
    return this.admin.listActivationCodes();
  }

  @UseGuards(AdminAuthGuard)
  @Post('activation-codes/generate')
  generateActivationCodes(
    @Body() body: { count?: number; note?: string; quota?: number; createdBy?: string; expiresAt?: string; venueIds?: string[]; kind?: 'LICENSE' | 'MASTER' | 'TRIAL'; durationDays?: number | null },
  ) {
    return this.admin.generateActivationCodes(body.count, body.note, body.quota, body.createdBy, body.expiresAt, body.venueIds, body.kind, body.durationDays);
  }

  @UseGuards(AdminAuthGuard)
  @Post('activation-codes/authorize')
  authorizeActivationCode(@Body() body: { code: string; status?: 'AUTHORIZED' | 'REVOKED' }) {
    return this.admin.authorizeActivationCode(body.code, body.status || 'AUTHORIZED');
  }

  @Get('activation-codes/check/:email')
  checkActivation(@Param('email') email: string) {
    return this.admin.checkAccountActivation(email);
  }

  @Post('activation-codes/redeem')
  redeemActivationCode(@Body() body: { code: string; email: string; venueId?: string }) {
    return this.admin.redeemActivationCode(body.code, body.email, body.venueId);
  }

  // ── Activation Code Requests ─────────────────────────────────────────────

  @Post('activation-requests')
  createActivationRequest(
    @Body() body: { email: string; name?: string; phone?: string; venueName?: string; venueId?: string; message?: string },
  ) {
    return this.admin.createActivationRequest(body);
  }

  @UseGuards(AdminAuthGuard)
  @Get('activation-requests')
  listActivationRequests(@Query('status') status?: string) {
    return this.admin.listActivationRequests(status);
  }

  @UseGuards(AdminAuthGuard)
  @Post('activation-requests/:id/approve')
  approveActivationRequest(
    @Param('id') id: string,
    @Body() body: { reviewedBy?: string; mode?: 'code' | 'direct'; kind?: 'LICENSE' | 'MASTER' | 'TRIAL'; durationDays?: number | null; expiresAt?: string; reviewNote?: string },
  ) {
    return this.admin.approveActivationRequest(id, body);
  }

  @UseGuards(AdminAuthGuard)
  @Post('activation-requests/:id/reject')
  rejectActivationRequest(@Param('id') id: string, @Body() body: { reviewedBy?: string; reviewNote?: string }) {
    return this.admin.rejectActivationRequest(id, body);
  }

  // ── Automatic Paystack Activation Payments ───────────────────────────────

  @Throttle({ default: { ttl: 60000, limit: 60 } })
  @Get('activation-payments/pricing')
  getActivationPricing() {
    return this.admin.getActivationPricing();
  }

  @Post('activation-payments/initialize')
  initializeActivationPayment(
    @Body()
    body: {
      email: string;
      plan?: 'monthly' | 'yearly';
      months?: number;
      venueId?: string;
      venueName?: string;
      name?: string;
      phone?: string;
      callbackUrl?: string;
    },
  ) {
    return this.admin.initializeActivationPayment(body);
  }

  @Throttle({ default: { ttl: 60000, limit: 60 } })
  @Post('activation-payments/verify')
  verifyActivationPayment(@Body() body: { reference: string }) {
    return this.admin.verifyAndFulfillActivationPayment(body.reference);
  }

  @Throttle({ default: { ttl: 60000, limit: 60 } })
  @Get('activation-payments/verify/:reference')
  verifyActivationPaymentByParam(@Param('reference') reference: string) {
    return this.admin.verifyAndFulfillActivationPayment(reference);
  }

  @Throttle({ default: { ttl: 60000, limit: 60 } })
  @Get('activation-payments/callback')
  @Header('Content-Type', 'text/html')
  async activationPaymentCallback(@Query('reference') reference?: string, @Query('trxref') trxref?: string) {
    const ref = reference || trxref || '';
    const result = await this.admin.verifyAndFulfillActivationPayment(ref);
    return this.admin.renderActivationCallbackHtml(result);
  }
}

