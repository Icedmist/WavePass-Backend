import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminAuthService } from '../admin/admin-auth.service';
import { PrismaService } from '../../common/prisma.service';
import { VENUE_ROLES_KEY } from './venue-roles.decorator';

interface CallerIdentity {
  email: string;
  /** Supabase auth uid when the token came from Supabase (backend admin JWTs only carry email). */
  userId?: string;
}

/**
 * Venue-scoped auth + role guard. Follows the same Bearer token pattern as
 * AdminAuthGuard, then verifies the caller actually belongs to the venue and
 * holds an allowed VenueMember role (when @RequireVenueRoles is set).
 *
 * Two token types are accepted:
 *  1. Backend admin JWT (POST /admin/verify-password) — matches the web admin
 *     dashboard and the app's system-admin token.
 *  2. Supabase access token — what the mobile app holds in its Supabase
 *     session; verified against Supabase's /auth/v1/user with the service key.
 */
@Injectable()
export class VenueAuthGuard implements CanActivate {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly prisma: PrismaService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<any>();
    const identity = await this.resolveIdentity(req);
    if (!identity) throw new UnauthorizedException('Missing or invalid auth token');

    const venueId = await this.resolveVenueId(req);
    if (!venueId) {
      throw new ForbiddenException('Venue could not be resolved for authorization');
    }

    req.callerIdentity = identity;
    req.venueId = venueId;

    // Platform admin operates every venue with Owner privileges.
    if (identity.email && identity.email === this.auth.getAdminEmail()) {
      req.venueMemberRole = 'Owner';
      return true;
    }

    // Supabase tokens carry the auth uid directly (User.id === auth uid in
    // this project); fall back to email lookup when staff were invited before
    // signing up in Supabase Auth (their User.id may differ from auth.uid()).
    let member: any = null;
    if (identity.userId) {
      member = await this.prisma.venueMember.findUnique({
        where: { venueId_userId: { venueId, userId: identity.userId } },
      });
    }
    if (!member && identity.email) {
      const user = await this.prisma.user.findUnique({ where: { email: identity.email } });
      if (user?.id) {
        member = await this.prisma.venueMember.findUnique({
          where: { venueId_userId: { venueId, userId: user.id } },
        });
      }
    }
    if (!member) throw new ForbiddenException('Caller does not operate this venue');

    const memberRole = String(member.role || 'Owner');
    req.venueMemberRole = memberRole;

    const requiredRoles = this.reflector?.getAllAndOverride<string[]>(VENUE_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiredRoles && requiredRoles.length > 0) {
      const allowed = requiredRoles.map((r) => r.toLowerCase());
      if (!allowed.includes(memberRole.toLowerCase())) {
        throw new ForbiddenException(`Role "${memberRole}" is not permitted for this action`);
      }
    }
    return true;
  }

  private async resolveIdentity(req: any): Promise<CallerIdentity | null> {
    const header = req.headers?.authorization as string | undefined;
    if (!header || !header.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    if (!token) return null;

    // 1. Backend admin JWT.
    try {
      const decoded = this.auth.verifyToken(token) as { email?: string };
      return { email: (decoded.email || '').toLowerCase().trim() };
    } catch {
      // Not a backend admin token — fall through to Supabase.
    }

    // 2. Supabase access token.
    const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
    if (!supabaseUrl || !supabaseKey) return null;
    try {
      const res = await fetch(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
        headers: { apikey: supabaseKey, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const user = (await res.json()) as { id?: string; email?: string };
      if (!user?.id) return null;
      return { email: (user.email || '').toLowerCase().trim(), userId: user.id };
    } catch {
      return null;
    }
  }

  /** Resolves venueId from route params, query, body, or target resource record. */
  private async resolveVenueId(req: any): Promise<string | null> {
    const params = req.params || {};
    const query = req.query || {};
    const body = req.body || {};

    if (params.venueId) return String(params.venueId);
    if (body.venueId) return String(body.venueId);
    if (query.venueId) return String(query.venueId);

    const url = String(req.url || '');
    if (params.id) {
      const id = String(params.id);
      if (url.includes('/venues/')) {
        return id;
      }
      if (url.includes('/routers/') && this.prisma.router?.findUnique) {
        const r = await this.prisma.router.findUnique({ where: { id } }).catch(() => null);
        if (r?.venueId) return r.venueId;
      }
      if (url.includes('/plans/') && this.prisma.plan?.findUnique) {
        const p = await this.prisma.plan.findUnique({ where: { id } }).catch(() => null);
        if (p?.venueId) return p.venueId;
      }
      if (url.includes('/vouchers/') && this.prisma.voucher?.findUnique) {
        const v = await this.prisma.voucher.findUnique({ where: { id } }).catch(() => null);
        if (v?.venueId) return v.venueId;
      }
      if (url.includes('/cashouts/') && this.prisma.cashout?.findUnique) {
        const c = await this.prisma.cashout.findUnique({ where: { id } }).catch(() => null);
        if (c?.venueId) return c.venueId;
      }
      if (this.prisma.virtualAccount?.findUnique) {
        const va = await this.prisma.virtualAccount.findUnique({ where: { id } }).catch(() => null);
        if (va?.venueId) return va.venueId;
      }
    }

    if (body.cashoutId && this.prisma.cashout?.findUnique) {
      const c = await this.prisma.cashout.findUnique({ where: { id: String(body.cashoutId) } }).catch(() => null);
      if (c?.venueId) return c.venueId;
    }

    if (params.code && this.prisma.voucher?.findFirst) {
      const cleanCode = String(params.code).trim().toUpperCase();
      const v = await this.prisma.voucher
        .findFirst({ where: { displayCodeEnc: cleanCode } })
        .catch(() => null);
      if (v?.venueId) return v.venueId;
    }

    return null;
  }
}
