import { describe, it, expect, vi } from 'vitest';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { EmailService } from '../src/common/email.service';
import { AdminAuthGuard } from '../src/modules/admin/admin-auth.guard';
import { AdminService } from '../src/modules/admin/admin.service';
import { VenueAuthGuard } from '../src/modules/virtual-accounts/venue-auth.guard';
import { VenuesService } from '../src/modules/venues/venues.service';
import { PortalService } from '../src/modules/portal/portal.service';

describe('EmailService activation receipts (1c)', () => {
  it('builds HTML receipt and falls back to logging cleanly when no API key is configured', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.MAIL_WEBHOOK_URL;
    const svc = new EmailService();
    const res = await svc.sendActivationReceipt({
      to: 'owner@venue.com',
      code: 'WP-PAY-ABCD-1234',
      planLabel: '1 Year Activation License',
      amountNgn: 70000,
      durationDays: 365,
      expiresAt: new Date('2027-12-05T00:00:00Z'),
      reference: 'wp_act_1y_ref',
      venueName: 'Wave Cafe',
    });
    expect(res.provider).toBe('log');
    expect(res.sent).toBe(false);
    const html = svc.buildActivationReceiptHtml({
      to: 'owner@venue.com',
      code: 'WP-PAY-ABCD-1234',
      planLabel: '1 Year Activation License',
      amountNgn: 70000,
      durationDays: 365,
      expiresAt: new Date('2027-12-05T00:00:00Z'),
      reference: 'wp_act_1y_ref',
      venueName: 'Wave Cafe',
    });
    expect(html).toContain('WP-PAY-ABCD-1234');
    expect(html).toContain('₦70,000');
  });
});

describe('VenueAuthGuard RBAC & cross-venue isolation (3)', () => {
  const makeCtx = (req: any) =>
    ({
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => () => {},
      getClass: () => class {},
    }) as any;

  it('rejects unauthenticated requests with UnauthorizedException', async () => {
    const auth: any = { verifyToken: vi.fn(() => { throw new Error('bad'); }), getAdminEmail: () => 'admin@x.com' };
    const guard = new VenueAuthGuard(auth, {} as any);
    await expect(guard.canActivate(makeCtx({ headers: {}, params: { venueId: 'v-1' } }))).rejects.toThrow(UnauthorizedException);
  });

  it('blocks Cashier on Owner/Admin-only routes (wallet, routers, plans, staff)', async () => {
    const auth: any = {
      verifyToken: vi.fn(() => ({ email: 'cashier@venue.com' })),
      getAdminEmail: () => 'talk2icedmist@gmail.com',
    };
    const prisma: any = {
      user: { findUnique: vi.fn(async () => ({ id: 'u-cashier', email: 'cashier@venue.com' })) },
      venueMember: { findUnique: vi.fn(async () => ({ venueId: 'v-1', userId: 'u-cashier', role: 'Cashier' })) },
    };
    const reflector: any = { getAllAndOverride: vi.fn(() => ['Owner', 'Admin']) };
    const guard = new VenueAuthGuard(auth, prisma, reflector);

    await expect(
      guard.canActivate(makeCtx({ headers: { authorization: 'Bearer tok' }, params: { venueId: 'v-1' } })),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows Cashier on voucher & sales-summary routes and rejects cross-venue access', async () => {
    const auth: any = {
      verifyToken: vi.fn(() => ({ email: 'cashier@venue.com' })),
      getAdminEmail: () => 'talk2icedmist@gmail.com',
    };
    const prisma: any = {
      user: { findUnique: vi.fn(async () => ({ id: 'u-cashier', email: 'cashier@venue.com' })) },
      venueMember: {
        findUnique: vi.fn(async ({ where }: any) =>
          where.venueId_userId.venueId === 'v-1'
            ? { venueId: 'v-1', userId: 'u-cashier', role: 'Cashier' }
            : null,
        ),
      },
    };
    const reflector: any = { getAllAndOverride: vi.fn(() => ['Owner', 'Admin', 'Cashier']) };
    const guard = new VenueAuthGuard(auth, prisma, reflector);

    expect(
      await guard.canActivate(makeCtx({ headers: { authorization: 'Bearer tok' }, params: { venueId: 'v-1' } })),
    ).toBe(true);

    await expect(
      guard.canActivate(makeCtx({ headers: { authorization: 'Bearer tok' }, params: { venueId: 'v-other' } })),
    ).rejects.toThrow(ForbiddenException);
  });
});

describe('PortalService.recordVoucherExpiry (3a)', () => {
  it('marks voucher EXPIRED and terminates active sessions', async () => {
    const voucherUpdate = vi.fn(async () => ({}));
    const sessionUpdateMany = vi.fn(async () => ({ count: 1 }));
    const prisma: any = {
      voucher: {
        findFirst: vi.fn(async () => ({ id: 'v-1', displayCodeEnc: '123456', status: 'ACTIVE', expiresAt: null })),
        update: voucherUpdate,
      },
      session: { updateMany: sessionUpdateMany },
    };
    const svc = new PortalService(prisma, {} as any, {} as any, {} as any, {} as any);
    const res = await svc.recordVoucherExpiry({ code: '123456', reason: 'uptime limit reached' });
    expect(res.ok).toBe(true);
    expect(res.status).toBe('EXPIRED');
    expect(voucherUpdate).toHaveBeenCalled();
    expect(sessionUpdateMany).toHaveBeenCalled();
  });
});

describe('VenuesService Staff Roles (4b) & Sales Summary (4c)', () => {
  it('adds, lists, updates, and removes staff while protecting last owner', async () => {
    const users = new Map<string, any>([['owner@v.com', { id: 'u-1', email: 'owner@v.com', name: 'Owner' }]]);
    const members: any[] = [{ venueId: 'v-1', userId: 'u-1', role: 'Owner', user: users.get('owner@v.com') }];

    const prisma: any = {
      user: {
        findUnique: vi.fn(async ({ where }: any) => users.get(where.email) || null),
        create: vi.fn(async ({ data }: any) => {
          const u = { id: `u-${users.size + 1}`, ...data };
          users.set(u.email, u);
          return u;
        }),
        update: vi.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      },
      venueMember: {
        findMany: vi.fn(async ({ where }: any) =>
          members.filter((m) => m.venueId === where.venueId && (!where.role || m.role.toLowerCase() === 'owner')),
        ),
        findUnique: vi.fn(async ({ where }: any) =>
          members.find((m) => m.venueId === where.venueId_userId.venueId && m.userId === where.venueId_userId.userId) || null,
        ),
        upsert: vi.fn(async ({ where, create, update }: any) => {
          const idx = members.findIndex(
            (m) => m.venueId === where.venueId_userId.venueId && m.userId === where.venueId_userId.userId,
          );
          const u = [...users.values()].find((x) => x.id === create.userId);
          if (idx >= 0) {
            members[idx] = { ...members[idx], ...update };
            return members[idx];
          }
          const row = { ...create, user: u };
          members.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const idx = members.findIndex(
            (m) => m.venueId === where.venueId_userId.venueId && m.userId === where.venueId_userId.userId,
          );
          members[idx] = { ...members[idx], ...data };
          return members[idx];
        }),
        delete: vi.fn(async ({ where }: any) => {
          const idx = members.findIndex(
            (m) => m.venueId === where.venueId_userId.venueId && m.userId === where.venueId_userId.userId,
          );
          if (idx >= 0) members.splice(idx, 1);
          return {};
        }),
      },
    };

    const svc = new VenuesService(prisma);
    const added = await svc.addStaff('v-1', { email: 'cashier@v.com', name: 'Ada', role: 'Cashier' });
    expect(added.ok).toBe(true);
    expect(added.member.role).toBe('Cashier');
    expect(added.member.permissions.manageWallet).toBe(false);
    expect(added.member.permissions.sellVouchers).toBe(true);

    const listed = await svc.listStaff('v-1');
    expect(listed.staff.length).toBe(2);

    // Cannot remove last Owner
    await expect(svc.removeStaff('v-1', 'u-1')).rejects.toThrow();

    // Can remove Cashier
    const removed = await svc.removeStaff('v-1', added.member.userId);
    expect(removed.removed).toBe(true);
  });

  it('computes daily/weekly/monthly sales summary with cash vs online breakdown and top plans', async () => {
    const prisma: any = {
      venue: {
        findUnique: vi.fn(async () => ({
          id: 'v-1',
          name: 'Wave Cafe',
          currency: 'NGN',
          routers: [
            { id: 'r-1', name: 'Main Router', status: 'ONLINE', lastSeen: new Date(), _count: { sessions: 4 } },
            { id: 'r-2', name: 'Annex Router', status: 'OFFLINE', lastSeen: null, _count: { sessions: 0 } },
          ],
        })),
      },
      order: {
        findMany: vi.fn(async () => [
          {
            id: 'ord-1',
            planId: 'p-1',
            amountMinor: 50000,
            plan: { name: '1 Hour Pass' },
            payment: { id: 'pay-1', amountMinor: 50000 },
          },
        ]),
      },
      voucher: {
        findMany: vi.fn(async () => [
          { id: 'vc-1', planId: 'p-1', paymentId: 'pay-1', status: 'ACTIVE', sold: true, plan: { name: '1 Hour Pass', priceMinor: 50000 } },
          { id: 'vc-2', planId: 'p-2', paymentId: null, status: 'ACTIVE', sold: true, plan: { name: '1 Day Pass', priceMinor: 150000 } },
          { id: 'vc-3', planId: 'p-2', paymentId: null, status: 'GENERATED', sold: false, plan: { name: '1 Day Pass', priceMinor: 150000 } },
        ]),
      },
    };

    const svc = new VenuesService(prisma);
    const summary = await svc.getSalesSummary('v-1', 'weekly');
    expect(summary.ok).toBe(true);
    expect(summary.revenue.onlineNgn).toBe(500);
    expect(summary.revenue.cashNgn).toBe(1500);
    expect(summary.revenue.totalNgn).toBe(2000);
    expect(summary.salesCount).toEqual({ total: 2, online: 1, cash: 1 });
    expect(summary.topPlans[0].planName).toBe('1 Day Pass');
    expect(summary.topPlans[0].sharePercent).toBe(75);
    expect(summary.routers.online).toBe(1);
    expect(summary.routers.offline).toBe(1);
  });
});

describe('Audit fixes: AdminAuthGuard Supabase fallback, VenueAuthGuard email fallback, Cashier license inheritance', () => {
  it('AdminAuthGuard accepts Supabase token belonging to platform admin email', async () => {
    process.env.SUPABASE_URL = 'https://mock.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'srv-key';
    const origFetch = global.fetch;
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'sb-uid', email: 'talk2icedmist@gmail.com' }),
    })) as any;

    try {
      const auth: any = {
        verifyToken: vi.fn(() => { throw new Error('not admin jwt'); }),
        getAdminEmail: () => 'talk2icedmist@gmail.com',
      };
      const guard = new AdminAuthGuard(auth);
      const ok = await guard.canActivate({
        switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: 'Bearer sb_tok' } }) }),
      } as any);
      expect(ok).toBe(true);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('VenueAuthGuard falls back to email lookup when Supabase uid differs from invited staff User.id', async () => {
    process.env.SUPABASE_URL = 'https://mock.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'srv-key';
    const origFetch = global.fetch;
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'new-sb-uid', email: 'cashier@venue.com' }),
    })) as any;

    try {
      const auth: any = {
        verifyToken: vi.fn(() => { throw new Error('not admin jwt'); }),
        getAdminEmail: () => 'talk2icedmist@gmail.com',
      };
      const prisma: any = {
        user: { findUnique: vi.fn(async () => ({ id: 'invited-prisma-uid', email: 'cashier@venue.com' })) },
        venueMember: {
          findUnique: vi.fn(async ({ where }: any) =>
            where.venueId_userId.userId === 'invited-prisma-uid'
              ? { venueId: 'v-1', userId: 'invited-prisma-uid', role: 'Cashier' }
              : null,
          ),
        },
      };
      const reflector: any = { getAllAndOverride: vi.fn(() => ['Owner', 'Admin', 'Cashier']) };
      const guard = new VenueAuthGuard(auth, prisma, reflector);

      const ok = await guard.canActivate({
        switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: 'Bearer sb_tok' }, params: { venueId: 'v-1' } }) }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any);
      expect(ok).toBe(true);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('AdminService.checkAccountActivation inherits active venue license for Cashier staff', async () => {
    const futureExpiry = new Date(Date.now() + 60 * 86400000);
    const prisma: any = {
      activationCode: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        findFirst: vi.fn(async ({ where }: any) => {
          if (where?.venueId === 'v-paid') {
            return { code: 'WP-PAY-OWNER-1234', status: 'USED', kind: 'LICENSE', venueId: 'v-paid', expiresAt: futureExpiry };
          }
          return null;
        }),
      },
      activationRedemption: { findFirst: vi.fn(async () => null) },
      user: {
        findUnique: vi.fn(async () => ({
          id: 'u-cashier',
          email: 'cashier@venue.com',
          memberships: [{ venueId: 'v-paid', role: 'Cashier' }],
        })),
      },
      venueMember: { findMany: vi.fn(async () => []) },
    };

    const svc = new AdminService(prisma, {} as any, {} as any, {} as any);
    const res: any = await svc.checkAccountActivation('cashier@venue.com');
    expect(res.ok).toBe(true);
    expect(res.activated).toBe(true);
    expect(res.inheritedFromVenue).toBe(true);
    expect(res.role).toBe('Cashier');
  });
});
