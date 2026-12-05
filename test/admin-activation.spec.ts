import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AdminService } from '../src/modules/admin/admin.service';

function mockPrisma() {
  const store = new Map<string, any>();
  const ledger: any[] = [];
  const api = {
    store,
    ledger,
    activationCode: {
      create: vi.fn(async ({ data }: any) => {
        const row = {
          id: `ac-${store.size + 1}`,
          ...data,
          createdAt: new Date(),
          status: data.status || 'AUTHORIZED',
        };
        store.set(row.code, row);
        return row;
      }),
      findUnique: vi.fn(async ({ where }: any) => store.get(where.code) || null),
      findFirst: vi.fn(async ({ where }: any) => {
        for (const row of store.values()) {
          if (where.status && row.status !== where.status) continue;
          if (where.redeemedBy && row.redeemedBy !== where.redeemedBy) continue;
          return row;
        }
        return null;
      }),
      findMany: vi.fn(async () => [...store.values()]),
      update: vi.fn(async ({ where, data }: any) => {
        const row = store.get(where.code);
        if (!row) throw new Error('Not found');
        const next = { ...row };
        for (const [k, v] of Object.entries(data as any)) {
          next[k] = v && typeof v === 'object' && 'increment' in (v as any)
            ? (row[k] || 0) + (v as any).increment
            : v;
        }
        store.set(where.code, next);
        return next;
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    activationRedemption: {
      create: vi.fn(async ({ data }: any) => {
        if (ledger.some((l) => l.codeId === data.codeId && l.email === data.email)) {
          const err: any = new Error('Unique constraint');
          err.code = 'P2002';
          throw err;
        }
        const row = { id: `ar-${ledger.length + 1}`, redeemedAt: new Date(), ...data };
        ledger.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const matches = ledger.filter((l) => !where.email || l.email === where.email);
        if (!matches.length) return null;
        const latest = matches[matches.length - 1];
        const code = [...store.values()].find((r) => r.id === latest.codeId) || null;
        return { ...latest, code };
      }),
    },
  } as any;
  return api;
}

describe('AdminService Activation Codes (persistent, expiring)', () => {
  let service: AdminService;
  let prisma: any;

  beforeEach(() => {
    prisma = mockPrisma();
    service = new AdminService(prisma, {} as any, {} as any, {} as any);
  });

  it('generates activation codes in WP-ACT-XXXX-XXXX format', async () => {
    const res = await service.generateActivationCodes(3, 'Test Batch', 1, 'talk2icedmist@gmail.com');
    expect(res.ok).toBe(true);
    expect(res.count).toBe(3);
    for (const code of res.codes) {
      expect(code.code).toMatch(/^WP-ACT-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(code.status).toBe('AUTHORIZED');
      expect(code.quota).toBe(1);
    }
  });

  it('issues monthly batch per venue with shared expiry', async () => {
    const expiry = new Date(Date.now() + 30 * 86400000).toISOString();
    const res = await service.generateActivationCodes(
      1, 'September rotation', 1, 'talk2icedmist@gmail.com', expiry, ['venue-a', 'venue-b'],
    );
    expect(res.ok).toBe(true);
    expect(res.count).toBe(2);
    expect(res.codes[0].venueId).toBe('venue-a');
    expect(res.codes[1].venueId).toBe('venue-b');
    expect(res.codes[0].expiresAt).toBeDefined();
  });

  it('permanently activates talk2icedmist@gmail.com as super admin', async () => {
    const check = await service.checkAccountActivation('talk2icedmist@gmail.com');
    expect(check.ok).toBe(true);
    expect(check.activated).toBe(true);
    expect(check.role).toBe('system_admin');
  });

  it('checks unactivated accounts and redeems authorized activation code', async () => {
    const newEmail = 'shopowner@venue.com';
    expect((await service.checkAccountActivation(newEmail)).activated).toBe(false);

    const gen = await service.generateActivationCodes(1, 'Shop 1 Activation');
    const targetCode = gen.codes[0].code;

    const redeemRes = await service.redeemActivationCode(targetCode, newEmail, 'venue-uuid-123');
    expect(redeemRes.ok).toBe(true);
    expect(redeemRes.code!.status).toBe('USED');
    expect(redeemRes.code!.redeemedBy).toBe(newEmail);

    const secondRedeem = await service.redeemActivationCode(targetCode, 'another@venue.com');
    expect(secondRedeem.ok).toBe(false);
    expect(secondRedeem.error).toContain('already been redeemed');

    const checkAfter = await service.checkAccountActivation(newEmail);
    expect(checkAfter.activated).toBe(true);
    expect(checkAfter.code).toBe(targetCode);
  });

  it('allows system admin to revoke and re-authorize activation code', async () => {
    const gen = await service.generateActivationCodes(1, 'Revoke test');
    const targetCode = gen.codes[0].code;

    await service.authorizeActivationCode(targetCode, 'REVOKED');
    const redeemRevoked = await service.redeemActivationCode(targetCode, 'test@venue.com');
    expect(redeemRevoked.ok).toBe(false);
    expect(redeemRevoked.error).toContain('not authorized');

    await service.authorizeActivationCode(targetCode, 'AUTHORIZED');
    const redeemAuthorized = await service.redeemActivationCode(targetCode, 'test@venue.com');
    expect(redeemAuthorized.ok).toBe(true);
  });

  it('rejects expired codes on redeem and reports expiry on check', async () => {
    const past = new Date(Date.now() - 86400000).toISOString();
    const gen = await service.generateActivationCodes(1, 'Old batch', 1, 'talk2icedmist@gmail.com', past);
    const targetCode = gen.codes[0].code;

    const redeem = await service.redeemActivationCode(targetCode, 'late@venue.com');
    expect(redeem.ok).toBe(false);
    expect(redeem.error).toContain('expired');

    // Redeemed-then-expired account reads as deactivated with expired flag
    const future = new Date(Date.now() + 3600000).toISOString();
    const gen2 = await service.generateActivationCodes(1, 'Short code', 1, 'talk2icedmist@gmail.com', future);
    await service.redeemActivationCode(gen2.codes[0].code, 'short@venue.com');
    // force expiry
    const row = prisma.store.get(gen2.codes[0].code);
    row.expiresAt = new Date(Date.now() - 1000);
    const check = await service.checkAccountActivation('short@venue.com');
    expect(check.activated).toBe(false);
    expect(check.expired).toBe(true);
  });

  it('rejects venue-bound codes redeemed for a different venue', async () => {    const gen = await service.generateActivationCodes(
      1, 'Bound', 1, 'talk2icedmist@gmail.com', undefined, ['venue-a'],
    );
    const redeem = await service.redeemActivationCode(gen.codes[0].code, 'owner@venue.com', 'venue-b');
    expect(redeem.ok).toBe(false);
    expect(redeem.error).toContain('different venue');
  });

  it('issues LICENSE with 30d default, TRIAL with 7d default, MASTER lifetime', async () => {
    const lic = await service.generateActivationCodes(1, 'Lic', 1, 'talk2icedmist@gmail.com', undefined, undefined, 'LICENSE');
    const tri = await service.generateActivationCodes(1, 'Tri', 1, 'talk2icedmist@gmail.com', undefined, undefined, 'TRIAL');
    const mas = await service.generateActivationCodes(1, 'Mas', 5, 'talk2icedmist@gmail.com', undefined, undefined, 'MASTER');
    expect(lic.codes[0].kind).toBe('LICENSE');
    expect(tri.codes[0].kind).toBe('TRIAL');
    expect(mas.codes[0].kind).toBe('MASTER');
    const now = Date.now();
    expect(new Date(lic.codes[0].expiresAt).getTime()).toBeGreaterThan(now + 29 * 86400000);
    expect(new Date(tri.codes[0].expiresAt).getTime()).toBeGreaterThan(now + 6 * 86400000);
    expect(mas.codes[0].expiresAt).toBeNull();
    expect(mas.codes[0].quota).toBe(5);
  });

  it('MASTER codes are multi-use up to quota and activate each redeemer', async () => {
    const gen = await service.generateActivationCodes(1, 'Master batch', 2, 'talk2icedmist@gmail.com', undefined, undefined, 'MASTER');
    const code = gen.codes[0].code;
    const r1 = await service.redeemActivationCode(code, 'owner1@venue.com', 'venue-a');
    expect(r1.ok).toBe(true);
    expect(r1.code!.status).toBe('AUTHORIZED'); // quota remains
    expect((await service.checkAccountActivation('owner1@venue.com')).activated).toBe(true);
    const r2 = await service.redeemActivationCode(code, 'owner2@venue.com', 'venue-b');
    expect(r2.ok).toBe(true);
    expect(r2.code!.status).toBe('USED'); // quota exhausted
    // Earlier redeemer keeps activation via their own ledger grant
    expect((await service.checkAccountActivation('owner1@venue.com')).activated).toBe(true);
    expect((await service.checkAccountActivation('owner2@venue.com')).activated).toBe(true);
    const r3 = await service.redeemActivationCode(code, 'owner3@venue.com', 'venue-c');
    expect(r3.ok).toBe(false);
  });

  it('same account cannot burn MASTER quota twice', async () => {
    const gen = await service.generateActivationCodes(1, 'Master batch', 3, 'talk2icedmist@gmail.com', undefined, undefined, 'MASTER');
    const code = gen.codes[0].code;
    expect((await service.redeemActivationCode(code, 'owner@venue.com', 'venue-a')).ok).toBe(true);
    const again = await service.redeemActivationCode(code, 'owner@venue.com', 'venue-a');
    expect(again.ok).toBe(false);
    expect(again.error).toContain('already redeemed');
    expect(prisma.ledger.length).toBe(1);
  });

  it('custom durationDays overrides kind defaults', async () => {
    const gen = await service.generateActivationCodes(1, 'Long license', 1, 'talk2icedmist@gmail.com', undefined, undefined, 'LICENSE', 90);
    expect(new Date(gen.codes[0].expiresAt).getTime()).toBeGreaterThan(Date.now() + 89 * 86400000);
  });

  it('logs audit records and retrieves system health', async () => {
    await service.logAudit({
      action: 'ROUTER_REBOOT_TRIGGERED',
      category: 'ROUTER',
      actor: 'talk2icedmist@gmail.com',
      details: { routerId: 'r-1' },
      status: 'SUCCESS',
    });

    const audits = await service.getAuditLogs('ROUTER');
    expect(audits.ok).toBe(true);
    expect(audits.logs.some((l) => l.action === 'ROUTER_REBOOT_TRIGGERED')).toBe(true);

    const health = await service.getSystemHealth();
    expect(health.ok).toBe(true);
    expect(health.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(health.memory).toHaveProperty('rssMB');
  });
});

describe('AdminService Activation Requests', () => {
  function mockPrisma() {
    const requests = new Map<string, any>();
    const codes = new Map<string, any>();
    const ledger: any[] = [];
    let n = 0;
    return {
      activationRequest: {
        findFirst: vi.fn(async ({ where }: any) => {
          for (const r of requests.values()) {
            if (where.email && r.email !== where.email) continue;
            if (where.status && r.status !== where.status) continue;
            if (where.venueId && r.venueId !== where.venueId) continue;
            return r;
          }
          return null;
        }),
        findUnique: vi.fn(async ({ where }: any) => requests.get(where.id) || null),
        findMany: vi.fn(async () => [...requests.values()]),
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `req-${++n}`, status: 'PENDING', createdAt: new Date(), ...data };
          requests.set(row.id, row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const row = { ...requests.get(where.id), ...data };
          requests.set(where.id, row);
          return row;
        }),
      },
      activationCode: {
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `ac-${++n}`, createdAt: new Date(), ...data };
          codes.set(row.code, row);
          return row;
        }),
      },
      activationRedemption: {
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `ar-${++n}`, redeemedAt: new Date(), ...data };
          ledger.push(row);
          return row;
        }),
      },
    } as any;
  }

  it('creates requests, dedupes pendings, grants code or direct access', async () => {
    const prisma = mockPrisma();
    const svc = new AdminService(prisma, {} as any, {} as any, {} as any);

    const bad = await svc.createActivationRequest({ email: 'nope' });
    expect(bad.ok).toBe(false);

    const created: any = await svc.createActivationRequest({
      email: 'owner@venue.com', name: 'Owner', phone: '0801', venueName: 'Cafe', message: 'Need code',
    });
    expect(created.ok).toBe(true);
    expect(created.request.status).toBe('PENDING');

    const dupe: any = await svc.createActivationRequest({ email: 'owner@venue.com' });
    expect(dupe.duplicate).toBe(true);

    const list: any = await svc.listActivationRequests('PENDING');
    expect(list.count).toBe(1);

    // Grant a real code
    const granted: any = await svc.approveActivationRequest(created.request.id, {
      reviewedBy: 'talk2icedmist@gmail.com', mode: 'code', kind: 'LICENSE', durationDays: 30,
    });
    expect(granted.ok).toBe(true);
    expect(granted.mode).toBe('code');
    expect(granted.code).toMatch(/^WP-ACT-/);

    // Second grant attempt refused
    const again: any = await svc.approveActivationRequest(created.request.id, { mode: 'code' });
    expect(again.ok).toBe(false);

    // Direct time-boxed access on a fresh request
    const created2: any = await svc.createActivationRequest({ email: 'owner2@venue.com', venueName: 'Bar' });
    const direct: any = await svc.approveActivationRequest(created2.request.id, {
      reviewedBy: 'talk2icedmist@gmail.com', mode: 'direct', durationDays: 14,
    });
    expect(direct.ok).toBe(true);
    expect(direct.mode).toBe('direct');
    expect(new Date(direct.grantedUntil).getTime()).toBeGreaterThan(Date.now());

    // Reject path
    const created3: any = await svc.createActivationRequest({ email: 'spam@x.com' });
    const rejected: any = await svc.rejectActivationRequest(created3.request.id, { reviewNote: 'spam' });
    expect(rejected.ok).toBe(true);
    expect(rejected.request.status).toBe('REJECTED');
  });
});

describe('AdminService Automatic Paystack Activation Payments (₦70k/yr, ₦7k/mo)', () => {
  function mockActivationPayPrisma() {
    const codes = new Map<string, any>();
    const ledger: any[] = [];
    const requests: any[] = [];
    return {
      codes,
      ledger,
      requests,
      activationCode: {
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `ac-${codes.size + 1}`, createdAt: new Date(), ...data };
          codes.set(row.code, row);
          return row;
        }),
        findFirst: vi.fn(async ({ where }: any) => {
          for (const row of codes.values()) {
            if (where?.notes?.contains && !String(row.notes || '').includes(where.notes.contains)) continue;
            if (where?.status && row.status !== where.status) continue;
            if (where?.redeemedBy && row.redeemedBy !== where.redeemedBy) continue;
            return row;
          }
          return null;
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      activationRedemption: {
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `ar-${ledger.length + 1}`, redeemedAt: new Date(), ...data };
          ledger.push(row);
          return row;
        }),
        findFirst: vi.fn(async ({ where }: any) => {
          const matches = ledger.filter((l) => !where?.email || l.email === where.email);
          if (!matches.length) return null;
          const latest = matches[matches.length - 1];
          const code = [...codes.values()].find((r) => r.id === latest.codeId) || null;
          return { ...latest, code };
        }),
      },
      activationRequest: {
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `req-${requests.length + 1}`, createdAt: new Date(), status: 'PENDING', ...data };
          requests.push(row);
          return row;
        }),
        findFirst: vi.fn(async ({ where }: any) => {
          return requests.find((r) => {
            if (where?.reviewNote?.contains) {
              return String(r.reviewNote || '').includes(where.reviewNote.contains);
            }
            return true;
          }) || null;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const idx = requests.findIndex((r) => r.id === where.id);
          if (idx >= 0) {
            requests[idx] = { ...requests[idx], ...data };
            return requests[idx];
          }
          return null;
        }),
      },
    } as any;
  }

  it('computes server-locked pricing: ₦70,000 yearly and ₦7,000/month for < 1 year', () => {
    const prisma = mockActivationPayPrisma();
    const svc = new AdminService(prisma, { isMock: () => false } as any, {} as any, {} as any);

    const yearly = svc.computeActivationPricing('yearly');
    expect(yearly.amountNgn).toBe(70000);
    expect(yearly.amountMinor).toBe(7000000);
    expect(yearly.durationDays).toBe(365);
    expect(yearly.savingsNgn).toBe(14000);

    const twelveMonths = svc.computeActivationPricing('monthly', 12);
    expect(twelveMonths.planType).toBe('yearly');
    expect(twelveMonths.amountNgn).toBe(70000);

    const oneMonth = svc.computeActivationPricing('monthly', 1);
    expect(oneMonth.amountNgn).toBe(7000);
    expect(oneMonth.amountMinor).toBe(700000);
    expect(oneMonth.durationDays).toBe(30);

    const threeMonths = svc.computeActivationPricing('monthly', 3);
    expect(threeMonths.amountNgn).toBe(21000);
    expect(threeMonths.amountMinor).toBe(2100000);
    expect(threeMonths.durationDays).toBe(90);
  });

  it('initializes Paystack checkout and automatically grants account access on verification (idempotently)', async () => {
    const prisma = mockActivationPayPrisma();
    const paystack = {
      isMock: () => false,
      initializeTransaction: vi.fn(async (params: any) => ({
        status: true,
        data: {
          authorization_url: `https://checkout.paystack.com/${params.reference}`,
          access_code: 'acc_123',
        },
      })),
      verifyTransaction: vi.fn(async (reference: string) => ({
        status: true,
        data: {
          status: 'success',
          reference,
          amount: 7000000,
          currency: 'NGN',
          customer: { email: 'venueowner@example.com' },
          metadata: {
            type: 'activation_license',
            email: 'venueowner@example.com',
            planType: 'yearly',
            months: 12,
            durationDays: 365,
          },
        },
      })),
    };

    const svc = new AdminService(prisma, paystack as any, {} as any, {} as any);

    // 1. Initialize 1-year checkout (₦70,000)
    const init: any = await svc.initializeActivationPayment({
      email: 'venueowner@example.com',
      plan: 'yearly',
      venueName: 'Wave Cafe',
    });
    expect(init.ok).toBe(true);
    expect(init.amountNgn).toBe(70000);
    expect(init.reference).toMatch(/^wp_act_1y_/);
    expect(init.authorizationUrl).toContain('checkout.paystack.com');
    expect(paystack.initializeTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 7000000, email: 'venueowner@example.com' }),
    );

    // Before payment verification, account is NOT activated
    expect((await svc.checkAccountActivation('venueowner@example.com')).activated).toBe(false);

    // 2. Verify payment -> automatically grants license & unlocks account
    const verified: any = await svc.verifyAndFulfillActivationPayment(init.reference);
    expect(verified.ok).toBe(true);
    expect(verified.activated).toBe(true);
    expect(verified.code).toMatch(/^WP-PAY-/);
    expect(verified.durationDays).toBe(365);

    // Account is immediately active!
    const check = await svc.checkAccountActivation('venueowner@example.com');
    expect(check.activated).toBe(true);
    expect(check.code).toBe(verified.code);

    // 3. Re-verifying same reference is idempotent and does not mint a duplicate code
    const repeat: any = await svc.verifyAndFulfillActivationPayment(init.reference);
    expect(repeat.ok).toBe(true);
    expect(repeat.activated).toBe(true);
    expect(repeat.alreadyFulfilled).toBe(true);
    expect(repeat.code).toBe(verified.code);
    expect(prisma.codes.size).toBe(1);
  });

  it('rejects underpaid Paystack activation transaction', async () => {
    const prisma = mockActivationPayPrisma();
    const paystack = {
      isMock: () => false,
      verifyTransaction: vi.fn(async (reference: string) => ({
        status: true,
        data: {
          status: 'success',
          reference,
          amount: 100000, // ₦1,000 instead of ₦21,000 for 3 months
          currency: 'NGN',
          metadata: {
            type: 'activation_license',
            email: 'cheater@example.com',
            planType: 'monthly',
            months: 3,
          },
        },
      })),
    };

    const svc = new AdminService(prisma, paystack as any, {} as any, {} as any);
    const res: any = await svc.verifyAndFulfillActivationPayment('wp_act_3m_test_underpaid');
    expect(res.ok).toBe(false);
    expect(res.activated).toBe(false);
    expect(prisma.codes.size).toBe(0);
  });
});
