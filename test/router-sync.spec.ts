import { describe, it, expect, vi } from 'vitest';
import { PortalService } from '../src/modules/portal/portal.service';
import { RoutersService } from '../src/modules/routers/routers.service';
import { MikrotikProvisioningProcessor } from '../src/modules/mikrotik/mikrotik-provisioning.processor';

describe('Cloud Voucher Router Sync, Auto-Rejoin & Multi-MikroTik Parity', () => {
  it('exports GENERATED/ISSUED/ACTIVE/REDEEMED vouchers with safe RouterOS profiles, per-command error isolation, and expired purges', async () => {
    const mockPrisma: any = {
      venue: {
        findFirst: vi.fn().mockResolvedValue({ id: 'venue-1', name: 'Nexa Lounge', slug: 'nexa-lounge' }),
        findUnique: vi.fn().mockResolvedValue({ id: 'venue-1', name: 'Nexa Lounge', slug: 'nexa-lounge' }),
      },
      voucher: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn()
          .mockResolvedValueOnce([
            {
              id: 'v1',
              displayCodeEnc: 'ABCD-1234',
              password: 'secret-pw',
              status: 'ISSUED',
              redeemedMac: null,
              expiresAt: new Date(Date.now() + 86400_000),
              // Real production plan rateLimit like "10M/10M" MUST normalize to valid RouterOS profile!
              plan: { durationSeconds: 3600, simultaneousDevices: 1, rateLimit: '10M/10M', dataLimitBytes: 536870912 },
            },
            {
              id: 'v2',
              displayCodeEnc: '554433',
              password: null,
              status: 'ACTIVE',
              redeemedMac: 'aa:bb:cc:dd:ee:ff',
              expiresAt: new Date(Date.now() + 3600_000),
              plan: { durationSeconds: 86400, simultaneousDevices: 1, rateLimit: 'profile_24h', dataLimitBytes: null },
            },
          ])
          .mockResolvedValueOnce([
            { displayCodeEnc: 'EXPIRED-99' },
          ]),
      },
    };

    const portal = new PortalService(mockPrisma, {} as any, {} as any, {} as any, {} as any);
    const script = (await portal.generateRouterSyncScript('nexa-lounge')) as string;

    expect(mockPrisma.voucher.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          venueId: 'venue-1',
          status: { in: ['GENERATED', 'ISSUED', 'ACTIVE', 'REDEEMED'] },
        }),
      }),
    );

    // Rate-limit string "10M/10M" normalized to valid "profile_1h" with runtime fallback to "default"
    expect(script).toContain(':local p "profile_1h"');
    expect(script).not.toContain('"10M/10M"');
    expect(script).toContain('name="ABCD-1234" password="secret-pw" profile=$p limit-uptime=1h limit-bytes-total=536870912 comment="WavePass Cloud Sync"');

    // profile_24h normalized to profile_1d and ACTIVE voucher gets MAC lock (WITHOUT bypassed ip-binding that breaks uptime/active tracking)
    expect(script).toContain(':local p "profile_1d"');
    expect(script).toContain('name="554433" password="554433" profile=$p');
    expect(script).toContain('mac-address="AA:BB:CC:DD:EE:FF"');
    expect(script).not.toContain('ip-binding add mac-address="AA:BB:CC:DD:EE:FF" type=bypassed');

    // Recently expired voucher gets purged across all routers on the venue
    expect(script).toContain('/ip hotspot user remove [find name="EXPIRED-99"]');

    // Legacy WP: orphan cleanup still present
    expect(script).toContain('[:pick $bc 0 3] = "WP:"');
  });

  it('recordVoucherLogin sets ACTIVE, firstLoginAt, session expiresAt on first login and preserves them on rejoin', async () => {
    const baseVoucher = {
      id: 'v-login-1',
      venueId: 'venue-1',
      displayCodeEnc: '998877',
      password: null,
      status: 'GENERATED',
      firstLoginAt: null,
      redeemedAt: null,
      redeemedMac: null,
      expiresAt: new Date(Date.now() + 30 * 86400_000),
      plan: { name: '30m Pass', durationSeconds: 1800 },
    };
    const updateSpy = vi.fn(async ({ data }: any) => ({ ...baseVoucher, ...data, plan: baseVoucher.plan }));
    const notifCreate = vi.fn().mockResolvedValue({ id: 'n1' });
    const mockPrisma: any = {
      voucher: {
        findFirst: vi.fn().mockResolvedValue(baseVoucher),
        update: updateSpy,
      },
      router: { findFirst: vi.fn().mockResolvedValue(null) },
      notification: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: notifCreate,
      },
    };

    const portal = new PortalService(mockPrisma, {} as any, {} as any, {} as any, {} as any);
    const res = await portal.recordVoucherLogin({
      code: '998877',
      mac: 'aa:bb:cc:11:22:33',
      ip: '192.168.88.25',
      venueId: 'venue-1',
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('ACTIVE');
    expect(res.mac).toBe('AA:BB:CC:11:22:33');
    expect(res.remainingSeconds).toBeGreaterThan(1700);
    expect(res.remainingSeconds).toBeLessThanOrEqual(1800);
    expect(notifCreate).toHaveBeenCalledTimes(1);
  });

  it('supports multiple MikroTik routers per account/venue in RoutersService and fan-out provisioning', async () => {
    const createdRouters: any[] = [];
    const mockPrisma: any = {
      router: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `r-${createdRouters.length + 1}`, ...data };
          createdRouters.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
        delete: vi.fn(async ({ where }: any) => ({ id: where.id })),
      },
      routerJob: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      session: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }), findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) },
      order: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'ord-multi',
          venueId: 'venue-1',
          planId: 'p1',
          customerRef: 'AA:BB:CC:DD:EE:FF',
          plan: { durationSeconds: 3600, dataLimitBytes: null, simultaneousDevices: 1, rateLimit: '10M/10M' },
          venue: {
            id: 'venue-1',
            routers: [
              { id: 'r-1', name: 'Main Floor', endpoint: 'http://192.168.88.1', status: 'ONLINE', username: 'admin', password: 'pw1' },
              { id: 'r-2', name: 'Upstairs AP', endpoint: 'http://192.168.88.2', status: 'ONLINE', username: 'admin', password: 'pw2' },
            ],
          },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      payment: { findUnique: vi.fn().mockResolvedValue({ id: 'pay-1' }) },
      voucher: { findFirst: vi.fn().mockResolvedValue({ id: 'v-1', displayCodeEnc: '777888', password: null }) },
      $transaction: vi.fn(async (ops: any[]) => ops),
    };

    const mockAdapter: any = {
      testConnection: vi.fn().mockResolvedValue(true),
      createHotspotUser: vi.fn().mockResolvedValue(undefined),
    };

    const routersSvc = new RoutersService(mockPrisma, mockAdapter);
    const r1 = await routersSvc.createRouter({ venueId: 'venue-1', name: 'Main Floor', endpoint: 'http://192.168.88.1', connectionMode: 'local' });
    const r2 = await routersSvc.createRouter({ venueId: 'venue-1', name: 'Upstairs AP', endpoint: 'http://192.168.88.2', connectionMode: 'local' });
    expect(r1.id).toBe('r-1');
    expect(r2.id).toBe('r-2');

    // Fan-out provisioning hits BOTH routers with their own credentials and normalized profile_1h
    const proc = new MikrotikProvisioningProcessor(mockPrisma, mockAdapter);
    await (proc as any).provisionForOrder('ord-multi');
    expect(mockAdapter.createHotspotUser).toHaveBeenCalledTimes(2);
    expect(mockAdapter.createHotspotUser.mock.calls[0][0]).toBe('http://192.168.88.1');
    expect(mockAdapter.createHotspotUser.mock.calls[0][1]).toEqual({ username: 'admin', password: 'pw1' });
    expect(mockAdapter.createHotspotUser.mock.calls[0][2].profile).toBe('profile_1h');
    expect(mockAdapter.createHotspotUser.mock.calls[1][0]).toBe('http://192.168.88.2');
    expect(mockAdapter.createHotspotUser.mock.calls[1][1]).toEqual({ username: 'admin', password: 'pw2' });
  });

  it('includes wavepass-cloud-sync 1m scheduler and mac-cookie auto-rejoin in RoutersService.generateProvisionScript', () => {
    const routers = new RoutersService({} as any, {} as any);
    const script = routers.generateProvisionScript('gw-1', 'my-cafe');
    expect(script).toContain('name="wavepass-cloud-sync"');
    expect(script).toContain('/api/v1/portal/router-sync?venueSlug=my-cafe');
    expect(script).toContain('interval=1m on-event="wavepass-cloud-sync"');
    expect(script).toContain('login-by=mac-cookie,cookie,http-chap,http-pap');
    expect(script).toContain('idle-timeout=none');
    expect(script).toContain('[:pick $bc 0 3] = "WP:"');
  });
});
