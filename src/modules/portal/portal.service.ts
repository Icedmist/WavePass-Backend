import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { PaystackService } from '../paystack/paystack.service';
import { MikrotikProvisioningQueue } from '../mikrotik/mikrotik-provisioning.queue';
import { InitPaymentDto } from './dto/init-payment.dto';
import { PlansService } from '../plans/plans.service';
import { VenuesService } from '../venues/venues.service';

@Injectable()
export class PortalService {
  private readonly logger = new Logger(PortalService.name);
  private readonly frontendUrl = process.env.FRONTEND_URL || 'https://nexawavepass.com';
  private readonly paystackSecret = process.env.PAYSTACK_SECRET_KEY || '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly paystack: PaystackService,
    private readonly plansService: PlansService,
    private readonly venuesService: VenuesService,
    private readonly provisioningQueue: MikrotikProvisioningQueue,
  ) {}

  async getPortalPlans(venueIdOrSlug?: string) {
    let venue: any = null;
    const cleanVenueTarget = (venueIdOrSlug || '').trim();
    if (cleanVenueTarget && cleanVenueTarget !== 'null' && cleanVenueTarget !== 'undefined' && cleanVenueTarget !== 'venue') {
      try {
        venue = await this.venuesService.getVenueBySlug(cleanVenueTarget.toLowerCase());
      } catch {
        try {
          venue = await this.venuesService.getVenueById(cleanVenueTarget);
        } catch {
          try {
            venue = await this.prisma.venue.findFirst({
              where: {
                OR: [
                  { id: cleanVenueTarget },
                  { slug: cleanVenueTarget.toLowerCase() },
                ],
              },
            });
          } catch {}
        }
      }
    }

    if (!venue) {
      venue = await this.venuesService.getDefaultVenue();
    }

    return this.plansService.listPlans(venue.id);
  }

  async initPayment(dto: InitPaymentDto) {
    const mac = dto.mac.toUpperCase();

    // 1. Resolve target venue (by venueId, venue, or slug)
    const rawVenueTarget = (dto.venueId || dto.venue || dto.slug || '').trim();
    let targetVenue: any = null;
    if (rawVenueTarget && rawVenueTarget !== 'null' && rawVenueTarget !== 'undefined' && rawVenueTarget !== 'venue') {
      try {
        targetVenue = await this.venuesService.getVenueBySlug(rawVenueTarget.toLowerCase());
      } catch {
        try {
          targetVenue = await this.venuesService.getVenueById(rawVenueTarget);
        } catch {
          try {
            targetVenue = await this.prisma.venue.findFirst({
              where: {
                OR: [
                  { id: rawVenueTarget },
                  { slug: rawVenueTarget.toLowerCase() },
                ],
              },
            });
          } catch {}
        }
      }
    }

    // 2. Fetch and validate plan (amount locked server-side — PRD §4.4, §13)
    let plan: any;
    try {
      plan = await this.plansService.getPlanById(dto.planId, targetVenue?.id);
    } catch {
      throw new NotFoundException(`Plan ${dto.planId} not found`);
    }

    // Ensure order belongs to resolved venue
    const venueId = targetVenue?.id || plan.venueId;
    const amount = plan.priceMinor;
    const reference = `wp_hs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const customerEmail = dto.email && dto.email.includes('@') && !dto.email.endsWith('.local')
      ? dto.email
      : `guest_${mac.replace(/[:-]/g, '').toLowerCase()}@nexawavepass.com`;

    // 2. Create Order in database
    const order = await this.prisma.order.create({
      data: {
        venueId,
        planId: plan.id,
        customerRef: mac,
        amountMinor: amount,
        status: 'AWAITING_PAYMENT',
      },
    });

    // 3. Create Payment record in PENDING state
    await this.prisma.payment.create({
      data: {
        orderId: order.id,
        providerReference: reference,
        amountMinor: amount,
        status: 'PENDING',
      },
    });

    // 4. If offline/mock mode (no Paystack key) — single source of truth is PaystackService.isMock()
    const isMock = this.paystack.isMock();
    if (isMock) {
      const mockUrl = `${this.frontendUrl}/success?reference=${reference}&mac=${encodeURIComponent(mac)}&plan=${plan.id}&mock=1`;
      return {
        authorization_url: mockUrl,
        reference,
        amount,
        plan,
        mock: true,
        message: 'Mock mode active. Visit authorization_url to simulate payment.',
      };
    }

    // 5. Real Paystack initialize
    const init = await this.paystack.initializeTransaction({
      email: customerEmail,
      amountMinor: amount,
      reference,
      callbackUrl: `${this.frontendUrl}/success?reference=${reference}`,
      metadata: {
        orderId: order.id,
        venueId,
        planId: plan.id,
        mac_address: mac,
        profile: plan.profile,
      },
    });

    return {
      authorization_url: (init as any).data.authorization_url,
      reference,
      amount,
      plan,
      publicKey: (process.env.PAYSTACK_PUBLIC_KEY || '').trim(),
    };
  }

  async simulatePayment(body: { mac: string; planId: string; venueId?: string }) {
    // NEVER mint free vouchers on a live gateway — simulation exists for
    // mock/offline development only.
    if (!this.paystack.isMock()) {
      throw new ForbiddenException('Payment simulation is disabled on live gateways');
    }
    if (!body.mac || !body.planId) {
      throw new BadRequestException('mac and planId required');
    }

    const initResult = await this.initPayment({
      mac: body.mac,
      planId: body.planId,
      venueId: body.venueId,
    });

    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { providerReference: initResult.reference },
      include: { order: { include: { plan: true } } },
    });

    // Atomically fulfill payment + create ACTIVE voucher so mock checkout verifies
    // even when no router is paired (provisioning would otherwise leave PROVISIONING with no voucher).
    const { createHash, randomInt } = await import('crypto');
    const mac = body.mac.toUpperCase();
    const isMac = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/.test(mac);
    const expiresAt = new Date(Date.now() + payment.order.plan.durationSeconds * 1000);
    let voucherCode = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      voucherCode = String(randomInt(100000, 1000000));
      try {
        await this.prisma.$transaction([
          this.prisma.payment.update({
            where: { id: payment.id },
            data: { status: 'FULFILLED', paidAt: new Date() },
          }),
          this.prisma.voucher.create({
            data: {
              venueId: payment.order.venueId,
              planId: payment.order.planId,
              paymentId: payment.id,
              codeHash: createHash('sha256').update(voucherCode).digest('hex'),
              displayCodeEnc: voucherCode,
              status: 'ACTIVE',
              issuedAt: new Date(),
              redeemedAt: new Date(),
              expiresAt,
              redeemedMac: isMac ? mac : null,
              redeemedDeviceId: isMac ? mac : null,
              createdBy: 'simulate_payment',
            },
          }),
          this.prisma.order.update({
            where: { id: payment.orderId },
            data: { status: 'PROVISIONING' },
          }),
        ]);
        break;
      } catch (err: any) {
        if (err.code === 'P2002') continue;
        throw err;
      }
    }

    // Venue-owner notification (best effort)
    try {
      const db = this.prisma as any;
      if (db.notification) {
        const ngn = (payment.order.amountMinor / 100).toLocaleString('en-NG', { style: 'currency', currency: 'NGN' });
        await db.notification.create({
          data: {
            venueId: payment.order.venueId,
            type: 'PAYMENT',
            title: `Payment received — ${ngn}`,
            body: `${payment.order.plan?.name || 'Wi-Fi pass'} paid (${initResult.reference}). Voucher ${voucherCode} is active.`,
            amountMinor: payment.order.amountMinor,
            reference: initResult.reference,
          },
        });
      }
    } catch {}

    // Enqueue provisioning (allowed to fail — voucher already ACTIVE for router-sync)
    try {
      await this.provisioningQueue.enqueue({ orderId: payment.orderId });
    } catch (err: any) {
      this.logger.warn(`Provisioning enqueue failed after simulate: ${(err as Error).message}`);
    }

    return {
      ok: true,
      reference: initResult.reference,
      mac: body.mac.toUpperCase(),
      planId: body.planId,
      status: 'provisioning_enqueued',
    };
  }

  private async resolveVenueBase(venueSlugOrId?: string, routerId?: string): Promise<string> {
    // Returns e.g. https://flagship.nexawavepass.com or falls back to FRONTEND_URL
    try {
      if (venueSlugOrId) {
        let venue: any = null;
        try {
          venue = await this.venuesService.getVenueBySlug(venueSlugOrId.toLowerCase().trim());
        } catch {
          try {
            venue = await this.venuesService.getVenueById(venueSlugOrId);
          } catch {}
        }
        if (venue?.slug) return `https://${venue.slug}.nexawavepass.com`;
      }
      if (routerId) {
        const router = await this.prisma.router.findUnique({ where: { id: routerId }, include: { venue: true } });
        if (router?.venue?.slug) return `https://${router.venue.slug}.nexawavepass.com`;
      }
    } catch {}
    return this.frontendUrl;
  }

  async getCaptiveRedirect(mac: string, ip?: string, linkOrig?: string, username?: string, venueSlugOrId?: string, routerId?: string): Promise<string> {
    const base = await this.resolveVenueBase(venueSlugOrId, routerId);
    const qs = new URLSearchParams();
    if (mac) qs.set('mac', mac.toUpperCase());
    if (ip) qs.set('ip', ip);
    if (linkOrig) qs.set('link-orig', linkOrig);
    if (username) qs.set('username', username);
    // If device already has paid session, send it to success instead of new checkout
    if (mac) {
      try {
        const s = await this.getLandingStatus(mac, ip);
        if (s.hasPaid) {
          qs.set('paid', '1');
          return `${base}/success?${qs.toString()}`;
        }
      } catch {}
    }
    return `${base}/portal?${qs.toString()}`;
  }

  async getDeviceActiveAccess(mac?: string, ip?: string, reference?: string) {
    return this.getLandingStatus(mac, ip, reference);
  }

  async getLandingStatus(mac?: string, ip?: string, reference?: string) {
    let normalized = (mac || '').toUpperCase().trim();
    let session: any = null;

    if (reference) {
      let payment = await this.prisma.payment.findUnique({
        where: { providerReference: reference },
        include: {
          order: { include: { plan: true, venue: { include: { routers: true } } } },
          vouchers: { include: { plan: true } },
        },
      });

      // Fallback verification: if payment exists but is still PENDING, re-verify with Paystack
      // in case the webhook was delayed, dropped, or failed signature checks.
      if (payment && payment.status === 'PENDING' && !this.paystack.isMock()) {
        try {
          const verified = await this.paystack.verifyTransaction(reference);
          if (verified.data.status === 'success' && verified.data.amount >= payment.order.amountMinor) {
            const { createHash, randomInt } = await import('crypto');
            const mac = normalized || payment.order.customerRef || '';
            const isMac = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/.test(mac);
            const durationSec = payment.order.plan.durationSeconds || 3600;
            const expiresAt = new Date(Date.now() + durationSec * 1000);
            let voucherCode = '';
            for (let attempt = 0; attempt < 5; attempt++) {
              voucherCode = String(randomInt(100000, 1000000));
              try {
                await this.prisma.$transaction([
                  this.prisma.payment.update({
                    where: { id: payment.id },
                    data: { status: 'FULFILLED', paidAt: new Date(), providerTransactionId: String(verified.data.id) },
                  }),
                  this.prisma.voucher.create({
                    data: {
                      venueId: payment.order.venueId,
                      planId: payment.order.planId,
                      paymentId: payment.id,
                      codeHash: createHash('sha256').update(voucherCode).digest('hex'),
                      displayCodeEnc: voucherCode,
                      status: 'ACTIVE',
                      issuedAt: new Date(),
                      redeemedAt: new Date(),
                      expiresAt,
                      redeemedMac: isMac ? mac : null,
                      redeemedDeviceId: isMac ? mac : null,
                      createdBy: 'portal_reverify',
                    },
                  }),
                  this.prisma.order.update({
                    where: { id: payment.orderId },
                    data: { status: 'PROVISIONING' },
                  }),
                ]);
                try {
                  await this.provisioningQueue.enqueue({ orderId: payment.orderId });
                } catch {}
                break;
              } catch (err: any) {
                if (err.code === 'P2002') continue;
                break;
              }
            }
            payment = (await this.prisma.payment.findUnique({
              where: { id: payment.id },
              include: {
                order: { include: { plan: true, venue: { include: { routers: true } } } },
                vouchers: { include: { plan: true } },
              },
            })) || payment;
          }
        } catch (err: any) {
          this.logger.warn(`Reference verification on landing check error: ${err.message}`);
        }
      }

      if (payment) {
        if (!normalized && payment.order.customerRef) {
          normalized = (payment.order.customerRef || '').toUpperCase().trim();
        }
        const v = payment.vouchers[0] || await this.prisma.voucher.findFirst({
          where: { paymentId: payment.id },
          include: { plan: true },
        });
        if (v) {
          const durationMs = (v.plan?.durationSeconds || payment.order.plan?.durationSeconds || 3600) * 1000;
          const expiry = v.expiresAt ? v.expiresAt.getTime() : (v.redeemedAt ? v.redeemedAt.getTime() + durationMs : Date.now() + durationMs);
          session = await this.prisma.session.findFirst({
            where: { orderId: payment.orderId },
            include: { router: { select: { id: true, name: true, endpoint: true } }, voucher: { include: { plan: true } } },
          }) || {
            id: `v_${v.id}`,
            mac: normalized || payment.order.customerRef,
            voucher: v,
            expiresAt: new Date(expiry),
            startedAt: v.redeemedAt || v.issuedAt || new Date(),
          };
        }
      }
    }

    if (!session && normalized) {
      session = await this.prisma.session.findFirst({
        where: { mac: normalized, status: 'ACTIVE' },
        include: { router: { select: { id: true, name: true, endpoint: true } }, voucher: { include: { plan: true } } },
        orderBy: { startedAt: 'desc' },
      });
    }
    // Fallback: manual visit has no ?mac= (browser never exposes MAC) — match by last-seen IP
    if (!session && ip) {
      session = await this.prisma.session.findFirst({
        where: { ip, status: 'ACTIVE' },
        include: { router: { select: { id: true, name: true, endpoint: true } }, voucher: { include: { plan: true } } },
        orderBy: { startedAt: 'desc' },
      });
    }

    // Fallback 2: check if device has a redeemed/active voucher even if session record was reset
    let activeVoucher: any = null;
    if (!session && normalized) {
      const redeemedVouchers = await this.prisma.voucher.findMany({
        where: { redeemedMac: normalized, status: { in: ['REDEEMED', 'ACTIVE'] } },
        include: { plan: true, venue: true },
        orderBy: { redeemedAt: 'desc' },
        take: 3,
      });

      const now = Date.now();
      for (const v of redeemedVouchers) {
        const expiry = this.computeEffectiveExpiryMs(v);
        if (expiry > now) {
          activeVoucher = { ...v, calculatedExpiry: new Date(expiry) };
          session = {
            id: `v_${v.id}`,
            mac: normalized,
            voucher: v,
            expiresAt: new Date(expiry),
            startedAt: v.firstLoginAt || v.redeemedAt || v.issuedAt,
          };
          break;
        }
      }
    }

    // Try to enrich with live router data (bytes, IP) if session exists
    // Try to enrich with live router data (bytes, IP, live session-time-left) if router exists
    let live: any = null;
    let dataUsedBytes = 0;
    let dataLimitBytes: number | null = null;
    let deviceIp = ip || session?.ip || null;
    let isConnectedOnRouter = false;
    let routerRemainingMs: number | null = null;

    let targetRouter = session?.router;
    if (!targetRouter && normalized) {
      targetRouter = await this.prisma.router.findFirst({
        where: { status: 'ONLINE' },
        orderBy: { lastSeen: 'desc' },
      });
    }

    if (targetRouter?.endpoint) {
      try {
        const { MikrotikAdapter } = await import('../mikrotik/mikrotik.adapter');
        const adapter = new MikrotikAdapter();
        const creds = {
          username: targetRouter.username || process.env.MIKROTIK_API_USER || 'admin',
          password: targetRouter.password ?? process.env.MIKROTIK_API_PASS ?? '',
        };
        const rows = await adapter.getActiveHotspotData(targetRouter.endpoint, creds);
        live = rows.find((r: any) =>
          String(r['mac-address'] || r.mac || '').toUpperCase() === normalized ||
          String(r.user || '').toUpperCase() === normalized
        );
        if (live) {
          isConnectedOnRouter = true;
          deviceIp = live.address || live.ip || deviceIp;
          dataUsedBytes = Number(live['bytes-in'] || 0) + Number(live['bytes-out'] || 0);
          if (live['session-time-left']) {
            const parsedSec = adapter.parseRouterOsDuration(live['session-time-left']);
            if (parsedSec > 0) routerRemainingMs = parsedSec * 1000;
          }
        }

        const rUser = await adapter.getHotspotUserData(targetRouter.endpoint, creds, normalized);
        if (rUser) {
          const limitSec = adapter.parseRouterOsDuration(rUser['limit-uptime']);
          const uptimeSec = adapter.parseRouterOsDuration(rUser.uptime);
          if (limitSec > 0 && routerRemainingMs === null) {
            routerRemainingMs = Math.max(0, limitSec - uptimeSec) * 1000;
          }
        }
      } catch {}
      const planLimit = (session as any)?.voucher?.plan?.dataLimitBytes ?? null;
      dataLimitBytes = planLimit ? Number(planLimit) : null;
    }

    if (!session && !live) {
      const venue = await this.venuesService.getDefaultVenue();
      const plans = await this.plansService.listPlans(venue.id);
      return {
        hasPaid: false,
        // Backward-compat aliases for the legacy getDeviceActiveAccess shape
        // consumed by web portal/page.tsx (hasActiveAccess/remainingFormatted).
        hasActiveAccess: false,
        source: null,
        isConnectedOnRouter: false,
        walledGardenOpen: true,
        mac: normalized || null,
        ip: deviceIp,
        voucherCode: null,
        username: null,
        password: null,
        remainingMs: 0,
        remainingSeconds: 0,
        remainingFormatted: '00:00:00',
        dataUsedBytes: 0,
        dataLimitBytes: null,
        dataExhaustedPct: 0,
        paymentMethods: ['card', 'transfer', 'voucher'],
        voucherAccess: true,
        plans,
        message: normalized || deviceIp
          ? 'Not connected — choose a plan or enter voucher to open access.'
          : 'Open this page via hotspot login (http://example.com) so we can detect your device, or enter your voucher code.',
      };
    }

    const now = Date.now();
    const expiresAt = session?.expiresAt ? session.expiresAt.getTime() : now;
    const calcRemainingMs = Math.max(0, expiresAt - now);
    const remainingMs = routerRemainingMs !== null ? routerRemainingMs : calcRemainingMs;
    const hasPaid = remainingMs > 0;
    const pct = dataLimitBytes ? Math.min(100, Math.round((dataUsedBytes / dataLimitBytes) * 100)) : 0;
    const code = session?.voucher?.displayCodeEnc || session?.voucher?.id || live?.user || null;
    const credUser = code || normalized;

    return {
      hasPaid,
      // Backward-compat aliases for the legacy getDeviceActiveAccess shape
      // consumed by web portal/page.tsx (hasActiveAccess/remainingFormatted).
      hasActiveAccess: hasPaid,
      source: session?.voucher ? 'voucher' : live ? 'mikrotik' : session ? 'online' : null,
      isConnectedOnRouter,
      walledGardenOpen: true,
      mac: normalized,
      ip: deviceIp,
      sessionId: session?.id || `live_${normalized}`,
      voucherCode: code,
      username: credUser,
      password: credUser,
      planName: session?.voucher?.plan?.name || 'Internet Pass',
      durationSeconds: session?.voucher?.plan?.durationSeconds || Math.floor(remainingMs / 1000),
      remainingMs,
      remainingSeconds: Math.floor(remainingMs / 1000),
      remainingFormatted: this.formatRemaining(remainingMs),
      expiresAt: session?.expiresAt || new Date(now + remainingMs),
      startedAt: session?.startedAt || new Date(),
      dataUsedBytes,
      dataLimitBytes,
      dataExhaustedPct: pct,
      dataExhausted: pct >= 100,
      paymentMethods: ['card', 'transfer', 'voucher'],
      router: session?.router || targetRouter,
      reconnectUrl: (() => {
        const effectiveRouter = session?.router || targetRouter;
        let hotspotHost = '10.5.50.1';
        if (effectiveRouter?.endpoint) {
          try {
            const ep = effectiveRouter.endpoint.startsWith('http') ? effectiveRouter.endpoint : `http://${effectiveRouter.endpoint}`;
            const u = new URL(ep);
            if (u.hostname && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
              hotspotHost = u.hostname;
            }
          } catch {}
        } else if (deviceIp && (deviceIp.startsWith('192.168.88.') || deviceIp === '192.168.88.1')) {
          hotspotHost = '192.168.88.1';
        } else if (deviceIp && (deviceIp.startsWith('10.5.50.') || deviceIp === '10.5.50.1')) {
          hotspotHost = '10.5.50.1';
        }
        return `http://${hotspotHost}/login?username=${encodeURIComponent(credUser)}&password=${encodeURIComponent(credUser)}`;
      })(),
    };
  }

  async getSessionStatus(mac: string) {
    return this.getLandingStatus(mac);
  }


  private formatRemaining(ms: number): string {
    if (ms <= 0) return '00:00:00';
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
      return `${hours}h ${minutes}m ${seconds}s`;
    }
    return `${minutes}m ${seconds}s`;
  }

  /** Real device MAC (MAC-shaped and not the legacy shared dummy). */
  private isGuestMac(mac: string): boolean {
    return (
      /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/.test(mac || '') &&
      (mac || '').toUpperCase() !== '02:00:00:00:00:01'
    );
  }

  private static readonly VALID_ROUTER_PROFILES = new Set([
    'default',
    'profile_30m',
    'profile_1h',
    'profile_2h',
    'profile_3h',
    'profile_6h',
    'profile_12h',
    'profile_1d',
    'profile_7d',
    'profile_30d',
    'profile_duo',
    'profile_family',
  ]);

  private resolveRouterProfile(plan?: { rateLimit?: string | null; durationSeconds?: number | null; simultaneousDevices?: number | null } | null): string {
    const raw = (plan?.rateLimit || '').trim();
    if (raw === 'profile_24h') return 'profile_1d';
    if (raw && PortalService.VALID_ROUTER_PROFILES.has(raw)) {
      return raw;
    }
    return this.profileForDuration(plan?.durationSeconds || 3600, plan?.simultaneousDevices ?? 1);
  }

  private profileForDuration(seconds: number, simultaneousDevices: number = 1): string {
    if (simultaneousDevices === 2) return 'profile_duo';
    if (simultaneousDevices > 2) return 'profile_family';

    if (seconds <= 1800) return 'profile_30m';
    if (seconds <= 3600) return 'profile_1h';
    if (seconds <= 7200) return 'profile_2h';
    if (seconds <= 10800) return 'profile_3h';
    if (seconds <= 21600) return 'profile_6h';
    if (seconds <= 43200) return 'profile_12h';
    if (seconds <= 86400) return 'profile_1d';
    if (seconds <= 604800) return 'profile_7d';
    return 'profile_30d';
  }

  private formatDuration(seconds: number): string {
    if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
    return `${seconds}s`;
  }

  private escapeRouterOs(value: string): string {
    return (value || '').replace(/["\\$\r\n]/g, '');
  }

  /**
   * Records a voucher login/rejoin event from a MikroTik captive portal or on-login hook.
   * Atomically transitions GENERATED/ISSUED -> ACTIVE on first login, binds device MAC/IP,
   * recalculates expiresAt = firstLoginAt + plan.durationSeconds, and creates a venue notification.
   * Subsequent calls (auto-rejoins) preserve firstLoginAt/expiresAt without extending time.
   */
  async recordVoucherLogin(body: {
    code: string;
    mac?: string;
    ip?: string;
    venueId?: string;
    venueSlug?: string;
    routerId?: string;
  }) {
    const cleanCode = (body.code || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!cleanCode) {
      throw new BadRequestException('Voucher code is required');
    }

    const { createHash } = await import('crypto');
    const codeHash = createHash('sha256').update(cleanCode).digest('hex');

    let venueFilter: { venueId?: string } = {};
    if (body.venueId && body.venueId !== 'null' && body.venueId !== 'undefined') {
      venueFilter = { venueId: body.venueId.trim() };
    } else if (body.venueSlug && body.venueSlug !== 'null' && body.venueSlug !== 'undefined') {
      const venue = await this.prisma.venue.findFirst({ where: { slug: body.venueSlug.trim().toLowerCase() } }).catch(() => null);
      if (venue) venueFilter = { venueId: venue.id };
    }

    let voucher = await this.prisma.voucher.findFirst({
      where: {
        OR: [{ codeHash }, { displayCodeEnc: cleanCode }],
        ...venueFilter,
      },
      include: { plan: true },
    });

    if (!voucher && Object.keys(venueFilter).length > 0) {
      voucher = await this.prisma.voucher.findFirst({
        where: { OR: [{ codeHash }, { displayCodeEnc: cleanCode }] },
        include: { plan: true },
      });
    }

    if (!voucher) {
      return { ok: false, found: false, message: 'Voucher not found in cloud' };
    }

    const now = new Date();
    const durationSec = voucher.plan?.durationSeconds || 3600;
    const rawMac = (body.mac || '').trim().toUpperCase().replace(/-/g, ':');
    const cleanMac = this.isGuestMac(rawMac) ? rawMac : null;
    const cleanIp = (body.ip || '').trim() || null;

    // Check if already expired or revoked
    if (voucher.status === 'REVOKED' || voucher.status === 'CONSUMED') {
      return { ok: false, found: true, expired: true, status: voucher.status };
    }
    const effectiveStart = voucher.firstLoginAt || voucher.redeemedAt;
    const sessionExpiry = effectiveStart
      ? new Date(effectiveStart.getTime() + durationSec * 1000)
      : voucher.expiresAt;
    if (
      voucher.status === 'EXPIRED' ||
      (sessionExpiry && sessionExpiry.getTime() <= now.getTime())
    ) {
      if (voucher.status !== 'EXPIRED') {
        await this.prisma.voucher.update({
          where: { id: voucher.id },
          data: { status: 'EXPIRED', consumedAt: voucher.consumedAt || now },
        }).catch(() => {});
      }
      return { ok: false, found: true, expired: true, status: 'EXPIRED' };
    }

    const isFirstLogin =
      !voucher.firstLoginAt &&
      (voucher.status === 'GENERATED' || voucher.status === 'ISSUED' || !voucher.redeemedAt);

    const newFirstLoginAt = voucher.firstLoginAt || voucher.redeemedAt || now;
    const newExpiresAt = isFirstLogin
      ? new Date(newFirstLoginAt.getTime() + durationSec * 1000)
      : (voucher.expiresAt && voucher.expiresAt.getTime() <= newFirstLoginAt.getTime() + durationSec * 1000
          ? voucher.expiresAt
          : new Date(newFirstLoginAt.getTime() + durationSec * 1000));

    const updateData: any = {
      status: 'ACTIVE',
      firstLoginAt: newFirstLoginAt,
      redeemedAt: voucher.redeemedAt || newFirstLoginAt,
      expiresAt: newExpiresAt,
    };
    if (cleanMac) {
      updateData.redeemedMac = cleanMac;
      updateData.redeemedDeviceId = cleanMac;
    }
    if (cleanIp) {
      updateData.redeemedIp = cleanIp;
    }

    const updated = await this.prisma.voucher.update({
      where: { id: voucher.id },
      data: updateData,
      include: { plan: true },
    });

    // Best-effort ACTIVE session upsert when venue has a router
    try {
      const router = body.routerId
        ? await this.prisma.router.findUnique({ where: { id: body.routerId } })
        : await this.prisma.router.findFirst({ where: { venueId: updated.venueId }, orderBy: { lastSeen: 'desc' } });
      if (router) {
        const existingSession = await this.prisma.session.findFirst({
          where: { voucherId: updated.id, status: 'ACTIVE' },
        });
        if (!existingSession) {
          await this.prisma.session.create({
            data: {
              venueId: updated.venueId,
              routerId: router.id,
              voucherId: updated.id,
              mac: cleanMac || updated.redeemedMac,
              deviceId: cleanMac || updated.redeemedDeviceId,
              ip: cleanIp || updated.redeemedIp,
              startedAt: newFirstLoginAt,
              expiresAt: newExpiresAt,
              status: 'ACTIVE',
            },
          });
        } else {
          await this.prisma.session.update({
            where: { id: existingSession.id },
            data: {
              ...(cleanMac ? { mac: cleanMac, deviceId: cleanMac } : {}),
              ...(cleanIp ? { ip: cleanIp } : {}),
              expiresAt: newExpiresAt,
            },
          });
        }
      }
    } catch (_) {}

    // Emit notification only on first activation (deduplicated)
    if (isFirstLogin) {
      try {
        const db = this.prisma as any;
        if (db.notification && updated.venueId) {
          const refKey = `VOUCHER_IN_USE:${updated.displayCodeEnc || cleanCode}`;
          const already = await db.notification.findFirst({
            where: { venueId: updated.venueId, reference: refKey },
          });
          if (!already) {
            await db.notification.create({
              data: {
                venueId: updated.venueId,
                type: 'VOUCHER',
                title: `Voucher In Use: ${updated.displayCodeEnc || cleanCode}`,
                body: `Pass ${updated.displayCodeEnc || cleanCode} (${updated.plan?.name || 'Wi-Fi Pass'}) is now active${cleanMac ? ` on ${cleanMac}` : ''}${cleanIp ? ` (${cleanIp})` : ''}.`,
                reference: refKey,
              },
            });
          }
        }
      } catch (_) {}
    }

    const remainingSeconds = Math.max(0, Math.floor((newExpiresAt.getTime() - Date.now()) / 1000));
    return {
      ok: true,
      found: true,
      voucherCode: updated.displayCodeEnc || cleanCode,
      password: updated.password || updated.displayCodeEnc || cleanCode,
      status: updated.status,
      firstLoginAt: newFirstLoginAt,
      expiresAt: newExpiresAt,
      remainingSeconds,
      planName: updated.plan?.name || 'Wi-Fi Pass',
      mac: updated.redeemedMac,
      ip: updated.redeemedIp,
    };
  }

  /**
   * Marks a voucher EXPIRED when RouterOS captive portal reports an uptime/limit/expired
   * error (replaces direct anon Supabase PATCH from login.html so RLS can be locked down).
   */
  async recordVoucherExpiry(body: {
    code: string;
    reason?: string;
    venueId?: string;
    venueSlug?: string;
  }) {
    const cleanCode = (body.code || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!cleanCode) return { ok: false, error: 'code is required' };

    let resolvedVenueId = body.venueId?.trim() || undefined;
    if (!resolvedVenueId && body.venueSlug) {
      const venue = await this.prisma.venue.findFirst({ where: { slug: body.venueSlug.trim().toLowerCase() } }).catch(() => null);
      resolvedVenueId = venue?.id;
    }

    const voucher = await this.prisma.voucher.findFirst({
      where: {
        OR: [{ displayCodeEnc: cleanCode }, { codeHash: cleanCode }],
        ...(resolvedVenueId ? { venueId: resolvedVenueId } : {}),
      },
    });
    if (!voucher) return { ok: false, found: false };

    const now = new Date();
    if (voucher.status !== 'EXPIRED' && voucher.status !== 'REVOKED' && voucher.status !== 'CONSUMED') {
      await this.prisma.voucher.update({
        where: { id: voucher.id },
        data: { status: 'EXPIRED', consumedAt: voucher.consumedAt || now, expiresAt: voucher.expiresAt && voucher.expiresAt < now ? voucher.expiresAt : now },
      });
    }

    await this.prisma.session.updateMany({
      where: { voucherId: voucher.id, status: 'ACTIVE' },
      data: { status: 'EXPIRED', endedAt: now },
    }).catch(() => {});

    return { ok: true, found: true, voucherCode: voucher.displayCodeEnc || cleanCode, status: 'EXPIRED' };
  }

  async generateRouterSyncScript(venueSlug?: string, venueId?: string, format?: string) {
    const slug = venueSlug || 'flagship';
    const venue = venueId
      ? await this.prisma.venue.findUnique({ where: { id: venueId } })
      : await this.prisma.venue.findFirst({ where: { slug } });

    if (!venue) {
      if (format === 'json') return { status: 'error', message: 'Venue not found', activeVouchers: [] };
      return '# Error: Venue not found';
    }

    const now = new Date();
    // Sweep ALL past-due vouchers including ACTIVE and REDEEMED so expired passes
    // are never re-synced back onto routers!
    await this.prisma.voucher.updateMany({
      where: {
        venueId: venue.id,
        expiresAt: { lt: now },
        status: { in: ['ISSUED', 'GENERATED', 'ACTIVE', 'REDEEMED'] },
      },
      data: { status: 'EXPIRED', consumedAt: now },
    }).catch(() => {});

    // Export both unused remotely-issued vouchers (GENERATED/ISSUED) and active/redeemed passes
    // so vouchers created or purchased from anywhere automatically work across ALL routers on this venue.
    const vouchers = await this.prisma.voucher.findMany({
      where: {
        venueId: venue.id,
        status: { in: ['GENERATED', 'ISSUED', 'ACTIVE', 'REDEEMED'] },
        OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
      },
      include: { plan: true },
      orderBy: { issuedAt: 'desc' },
      take: 250,
    });

    // Recently expired/revoked vouchers (last 48h) so all routers in a multi-router venue
    // cleanly purge them even if the voucher expired on a different MikroTik!
    const cutoff48h = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const expiredVouchers = await this.prisma.voucher.findMany({
      where: {
        venueId: venue.id,
        status: { in: ['EXPIRED', 'REVOKED', 'CONSUMED'] },
        OR: [
          { consumedAt: { gte: cutoff48h } },
          { expiresAt: { gte: cutoff48h, lt: now } },
          { revokedAt: { gte: cutoff48h } },
        ],
      },
      select: { displayCodeEnc: true },
      take: 100,
    }).catch(() => []);

    if (format === 'json') {
      return {
        venue: venue.name,
        slug: venue.slug,
        count: vouchers.length,
        vouchers: vouchers.map((v) => {
          const durSec = v.plan?.durationSeconds || 3600;
          const remainingSec =
            (v.status === 'ACTIVE' || v.status === 'REDEEMED') && v.expiresAt
              ? Math.max(60, Math.floor((v.expiresAt.getTime() - now.getTime()) / 1000))
              : durSec;
          return {
            code: v.displayCodeEnc || v.id.slice(0, 8),
            password: v.password || v.displayCodeEnc || v.id.slice(0, 8),
            status: v.status,
            mac: v.redeemedMac,
            profile: this.resolveRouterProfile(v.plan),
            durationSeconds: remainingSec,
            expiresAt: v.expiresAt,
          };
        }),
      };
    }

    // Generate RouterOS Script (v6 & v7 compatible) — each command is error-isolated
    // so one missing profile or duplicate entry NEVER aborts syncing the remaining vouchers!
    const commands: string[] = [
      `# ========================================================`,
      `# WavePass RouterOS Cloud Voucher Sync`,
      `# Venue: ${this.escapeRouterOs(venue.name)} (${this.escapeRouterOs(venue.slug)})`,
      `# Timestamp: ${now.toISOString()}`,
      `# Active/Issued Cloud Vouchers: ${vouchers.length}`,
      `# ========================================================`,
    ];

    const activeCodes = new Set<string>();
    for (const v of vouchers) {
      const code = this.escapeRouterOs(v.displayCodeEnc || v.id.slice(0, 8));
      if (!code) continue;
      activeCodes.add(code.toUpperCase());
      const password = this.escapeRouterOs(v.password || code);
      const baseDurSec = v.plan?.durationSeconds || 3600;
      const effectiveDurSec =
        (v.status === 'ACTIVE' || v.status === 'REDEEMED') && v.expiresAt
          ? Math.max(60, Math.floor((v.expiresAt.getTime() - now.getTime()) / 1000))
          : baseDurSec;
      const durStr = this.formatDuration(effectiveDurSec);
      const prof = this.escapeRouterOs(this.resolveRouterProfile(v.plan));
      const dataLimitParam = v.plan?.dataLimitBytes && Number(v.plan.dataLimitBytes) > 0
        ? ` limit-bytes-total=${Number(v.plan.dataLimitBytes)}`
        : '';
      const isSingle = (v.plan?.simultaneousDevices ?? 1) === 1;
      const cleanMac = v.redeemedMac && this.isGuestMac(v.redeemedMac)
        ? this.escapeRouterOs(v.redeemedMac.toUpperCase())
        : '';
      const macParam = isSingle && cleanMac ? ` mac-address="${cleanMac}"` : '';
      // Fallback to profile="default" if the named profile doesn't exist on this router yet
      commands.push(
        `:do { :if ([:len [/ip hotspot user find name="${code}"]] = 0) do={ :local p "${prof}"; :if ([:len [/ip hotspot user profile find name=$p]] = 0) do={ :set p "default"; }; /ip hotspot user add name="${code}" password="${password}" profile=$p limit-uptime=${durStr}${dataLimitParam}${macParam} comment="WavePass Cloud Sync" } } on-error={}`,
      );
    }

    // Purge recently expired/revoked vouchers from hardware across all venue routers
    for (const ev of expiredVouchers) {
      const code = this.escapeRouterOs(ev.displayCodeEnc || '');
      if (!code || activeCodes.has(code.toUpperCase())) continue;
      commands.push(
        `:do { :if ([:len [/ip hotspot user find name="${code}"]] > 0) do={ /ip hotspot active remove [find user="${code}"]; /ip hotspot cookie remove [find user="${code}"]; /ip hotspot user remove [find name="${code}"]; /ip hotspot ip-binding remove [find comment="WP:${code}"]; /system scheduler remove [find name="exp_${code}"]; } } on-error={}`,
      );
    }

    // Purge any legacy WavePass-managed bypassed bindings ("WP:" prefix) so active sessions & uptime track cleanly
    commands.push(
      `:do { :foreach b in=[/ip hotspot ip-binding find type=bypassed] do={ :local bc [/ip hotspot ip-binding get $b comment]; :if ([:len $bc] > 3 && [:pick $bc 0 3] = "WP:") do={ :local bu [:pick $bc 3 [:len $bc]]; :if ([:len [/ip hotspot user find name=$bu]] = 0) do={ /ip hotspot ip-binding remove $b; } } } } on-error={}`,
    );

    return commands.join('\n');
  }

  async getPortalVenueInfo(venueIdOrSlug?: string) {
    let venue: any = null;
    const cleanVenueTarget = (venueIdOrSlug || '').trim();
    if (cleanVenueTarget && cleanVenueTarget !== 'null' && cleanVenueTarget !== 'undefined' && cleanVenueTarget !== 'venue') {
      try {
        venue = await this.venuesService.getVenueBySlug(cleanVenueTarget.toLowerCase());
      } catch {
        try {
          venue = await this.venuesService.getVenueById(cleanVenueTarget);
        } catch {
          try {
            venue = await this.prisma.venue.findFirst({
              where: {
                OR: [
                  { id: cleanVenueTarget },
                  { slug: cleanVenueTarget.toLowerCase() },
                ],
              },
            });
          } catch {}
        }
      }
    }
    if (!venue) {
      venue = await this.venuesService.getDefaultVenue();
    }

    const plans = await this.plansService.listPlans(venue.id);
    const bankAccounts = await this.prisma.bankAccount.findMany({
      where: { venueId: venue.id },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        accountName: true,
        accountNumber: true,
        bankName: true,
        bankCode: true,
        isDefault: true,
      },
    });

    return {
      venue: { id: venue.id, name: venue.name, slug: venue.slug, logoUrl: venue.logoUrl },
      plans,
      bankAccounts,
    };
  }

  async submitTransferRequest(dto: {
    venueSlug?: string;
    venueId?: string;
    mac: string;
    planId: string;
    senderName?: string;
    amountMinor?: number;
    bankAccount?: string;
    notes?: string;
  }) {
    const venueKey = dto.venueSlug || dto.venueId;
    let venue: any = null;
    if (venueKey) {
      try {
        venue = await this.venuesService.getVenueBySlug(venueKey.toLowerCase().trim());
      } catch {
        try {
          venue = await this.venuesService.getVenueById(venueKey);
        } catch {}
      }
    }
    if (!venue) {
      venue = await this.venuesService.getDefaultVenue();
    }

    let plan: any;
    try {
      plan = await this.plansService.getPlanById(dto.planId);
    } catch {
      throw new NotFoundException(`Plan ${dto.planId} not found`);
    }

    const mac = (dto.mac || '').toUpperCase().trim();
    if (!this.isGuestMac(mac)) {
      throw new BadRequestException(
        'Valid device MAC required — open this page from the venue Wi-Fi so we can detect your device.',
      );
    }
    const amount = dto.amountMinor || plan.priceMinor;
    const ref = `TRF-${Date.now().toString(36).toUpperCase()}-${mac.replace(/[:-]/g, '').slice(-4)}`;

    const order = await this.prisma.order.create({
      data: {
        venueId: venue.id,
        planId: plan.id,
        customerRef: mac,
        amountMinor: amount,
        paymentProvider: 'bank_transfer',
        status: 'AWAITING_PAYMENT',
      },
    });

    const ngn = `₦${Math.round(amount / 100).toLocaleString('en-NG')}`;
    const sender = dto.senderName?.trim() || 'Guest';

    // Create Notification for the venue owner
    const db = this.prisma as any;
    let notification: any = null;
    if (db.notification) {
      notification = await db.notification.create({
        data: {
          venueId: venue.id,
          type: 'PAYMENT',
          title: `Transfer Request — ${ngn}`,
          body: `${sender} sent ${ngn} via transfer for ${plan.name} (${mac}). Tap or use Notification Panel to Approve Access.`,
          amountMinor: amount,
          reference: `TRANSFER_APPROVAL:${order.id}:${mac}:${plan.id}:${venue.id}`,
        },
      });
    }

    return {
      ok: true,
      orderId: order.id,
      reference: ref,
      notificationId: notification?.id,
      message: 'Transfer request submitted. Awaiting venue owner approval.',
    };
  }

  async approveAccess(dto: {
    venueId: string;
    orderId?: string;
    mac: string;
    planId?: string;
    reference?: string;
  }) {
    let order: any = null;
    if (dto.orderId) {
      order = await this.prisma.order.findUnique({
        where: { id: dto.orderId },
        include: { plan: true, venue: true },
      });
    } else if (dto.reference?.startsWith('TRANSFER_APPROVAL:')) {
      const parts = dto.reference.split(':');
      const orderId = parts[1];
      order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { plan: true, venue: true },
      });
    }

    if (!order) {
      order = await this.prisma.order.findFirst({
        where: {
          venueId: dto.venueId,
          customerRef: dto.mac.toUpperCase().trim(),
          status: 'AWAITING_PAYMENT',
        },
        include: { plan: true, venue: true },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!order) {
      const planId = dto.planId || (await this.plansService.listPlans(dto.venueId))[0]?.id;
      if (!planId) throw new NotFoundException('No plans found for venue');
      const plan = await this.plansService.getPlanById(planId);
      order = await this.prisma.order.create({
        data: {
          venueId: plan.venueId,
          planId: plan.id,
          customerRef: dto.mac.toUpperCase().trim(),
          amountMinor: plan.priceMinor,
          paymentProvider: 'bank_transfer',
          status: 'PAID',
        },
        include: { plan: true, venue: true },
      });
    } else {
      await this.prisma.order.update({
        where: { id: order.id },
        data: { status: 'PAID' },
      });
    }

    const { createHash, randomInt } = await import('crypto');
    // Resolve the effective guest MAC: the approval request wins, otherwise
    // fall back to the order's stored ref (and repair it when it was a dummy).
    // The voucher MUST bind the real device MAC or the guest polling by MAC
    // will never see the approved access.
    const dtoMac = (dto.mac || '').toUpperCase().trim();
    const orderMac = (order.customerRef || '').toUpperCase().trim();
    const mac = this.isGuestMac(dtoMac) ? dtoMac : orderMac;
    if (!this.isGuestMac(mac)) {
      throw new BadRequestException(
        'Valid guest device MAC required — approval must carry the guest MAC when the order has none.',
      );
    }
    if (orderMac !== mac) {
      await this.prisma.order.update({ where: { id: order.id }, data: { customerRef: mac } });
    }

    // Idempotent re-approval: a retry/double-tap returns the existing voucher
    // instead of minting duplicates.
    const priorPayment = await this.prisma.payment.findUnique({
      where: { orderId: order.id },
      include: { vouchers: true },
    });
    if (priorPayment?.status === 'FULFILLED' && priorPayment.vouchers.length > 0) {
      const prior = priorPayment.vouchers[0];
      this.logger.log(`Duplicate approval for order ${order.id} — returning existing voucher.`);
      return {
        ok: true,
        alreadyApproved: true,
        voucherCode: prior.displayCodeEnc,
        mac,
        planName: order.plan?.name,
        durationSeconds: order.plan?.durationSeconds || 3600,
        expiresAt: prior.expiresAt,
        message: 'Access was already approved — showing existing voucher.',
      };
    }
    const durationSeconds = order.plan?.durationSeconds || 3600;
    const expiresAt = new Date(Date.now() + durationSeconds * 1000);

    const payment = await this.prisma.payment.create({
      data: {
        orderId: order.id,
        provider: 'bank_transfer',
        providerReference: `BT-${Date.now()}-${mac.replace(/[:-]/g, '').slice(-4)}`,
        amountMinor: order.amountMinor,
        status: 'FULFILLED',
        channel: 'transfer',
        paidAt: new Date(),
      },
    });

    let voucherCode = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      voucherCode = String(randomInt(100000, 1000000));
      try {
        await this.prisma.voucher.create({
          data: {
            venueId: order.venueId,
            planId: order.planId,
            paymentId: payment.id,
            codeHash: createHash('sha256').update(voucherCode).digest('hex'),
            displayCodeEnc: voucherCode,
            status: 'ACTIVE',
            issuedAt: new Date(),
            redeemedAt: new Date(),
            expiresAt,
            redeemedMac: mac,
            redeemedDeviceId: mac,
            createdBy: 'bank_transfer_approval',
          },
        });
        break;
      } catch (err: any) {
        if (err.code === 'P2002') continue;
        throw err;
      }
    }

    // Provision router hotspot user
    try {
      await this.provisioningQueue.enqueue({ orderId: order.id });
    } catch (err: any) {
      this.logger.warn(`Provisioning queue failed on approveAccess: ${(err as Error).message}`);
    }

    // Mark approval notification as read
    try {
      const db = this.prisma as any;
      if (db.notification && order.id) {
        await db.notification.updateMany({
          where: { venueId: order.venueId, reference: { contains: order.id } },
          data: { read: true },
        });
      }
    } catch {}

    return {
      ok: true,
      voucherCode,
      mac,
      planName: order.plan?.name,
      durationSeconds,
      expiresAt,
      message: 'Access approved and voucher generated.',
    };
  }

  private computeEffectiveExpiryMs(v: any, fallbackDurationSeconds?: number): number {
    const durMs = (v.plan?.durationSeconds || fallbackDurationSeconds || 3600) * 1000;
    const rawExp = v.expiresAt ? new Date(v.expiresAt).getTime() : 0;
    const startTime =
      (v.firstLoginAt ? new Date(v.firstLoginAt).getTime() : 0) ||
      (v.redeemedAt ? new Date(v.redeemedAt).getTime() : 0);

    if (startTime > 0) {
      const sessionExp = startTime + durMs;
      return rawExp > 0 ? Math.min(rawExp, sessionExp) : sessionExp;
    }

    // Legacy MAC-bound GENERATED/ISSUED vouchers (from pre-fix portals that patched
    // redeemedMac without stamping firstLoginAt/redeemedAt) must not inherit the
    // 30-day shelf-life expiresAt as live session time.
    const isLegacyMacBound =
      (v.status === 'GENERATED' || v.status === 'ISSUED') &&
      Boolean(v.redeemedMac || v.redeemedDeviceId);
    if (isLegacyMacBound) {
      const issuedMs = v.issuedAt ? new Date(v.issuedAt).getTime() : 0;
      if (issuedMs > 0) {
        const legacyExp = issuedMs + durMs;
        return rawExp > 0 ? Math.min(rawExp, legacyExp) : legacyExp;
      }
      return 0;
    }

    return rawExp > 0 ? rawExp : Date.now() + durMs;
  }

  private isTerminalVoucherStatus(status?: string | null): boolean {
    return status === 'EXPIRED' || status === 'REVOKED' || status === 'CONSUMED';
  }

  async retrieveVoucher(query: {
    mac?: string;
    q?: string;
    venueId?: string;
    phone?: string;
    reference?: string;
    sender?: string;
  }) {
    const rawSearch = (query.q || query.phone || query.reference || query.sender || '').trim();
    const rawMac = (query.mac || '').trim();

    // 1. Resolve venue by ID or slug if provided
    let venue: any = null;
    const venueKey = query.venueId;
    if (venueKey) {
      try {
        venue = await this.venuesService.getVenueBySlug(venueKey.toLowerCase().trim());
      } catch {
        try {
          venue = await this.venuesService.getVenueById(venueKey);
        } catch {}
      }
    }
    const resolvedVenueId = venue?.id || (venueKey && venueKey.includes('-') && venueKey.length > 25 ? venueKey : undefined);
    const venueFilter = resolvedVenueId ? { venueId: resolvedVenueId } : {};

    // 2. Normalize MACs: caller MAC and potential query MAC
    let callerMac: string | null = null;
    if (rawMac && this.isGuestMac(rawMac)) {
      callerMac = rawMac.replace(/-/g, ':').toUpperCase();
    }

    let searchMac: string | null = null;
    if (rawSearch && this.isGuestMac(rawSearch)) {
      searchMac = rawSearch.replace(/-/g, ':').toUpperCase();
    }

    const effectiveMac = callerMac || searchMac;

    // Helper to format remaining time
    const formatRemaining = (expiresAt: Date): string => {
      const remainingMs = Math.max(0, expiresAt.getTime() - Date.now());
      const totalSec = Math.floor(remainingMs / 1000);
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      if (hours > 0) return `${hours}h ${mins}m`;
      return `${mins}m ${secs}s`;
    };

    // Helper to safely format found voucher response and optionally re-bind to current device MAC
    const returnFoundVoucher = async (v: any, fallbackPlanName?: string, fallbackDurationSeconds?: number) => {
      const durMs = (v.plan?.durationSeconds || fallbackDurationSeconds || 3600) * 1000;
      const effectiveExp = this.computeEffectiveExpiryMs(v, fallbackDurationSeconds);
      const expTime = Math.min(effectiveExp, Date.now() + durMs);
      const expDate = new Date(expTime);

      // Re-bind to caller's device MAC if provided and changed (vital for iOS Private MAC & device handover)
      if (callerMac && v.redeemedMac !== callerMac) {
        try {
          await this.prisma.voucher.update({
            where: { id: v.id },
            data: { redeemedMac: callerMac, redeemedDeviceId: callerMac },
          });
          if (v.paymentId) {
            const ord = await this.prisma.order.findFirst({ where: { payment: { id: v.paymentId } } });
            if (ord) {
              await this.provisioningQueue.enqueue({ orderId: ord.id }).catch(() => {});
            }
          }
        } catch {}
      }

      const code = v.displayCodeEnc || v.codeHash?.slice(0, 6) || 'ACTIVE';
      return {
        found: true,
        voucherCode: code,
        username: code,
        password: v.password || code,
        planName: v.plan?.name || fallbackPlanName || 'Active Plan',
        expiresAt: expDate,
        remainingSeconds: Math.max(0, Math.floor((expTime - Date.now()) / 1000)),
        remainingFormatted: formatRemaining(expDate),
        status: v.status || 'ACTIVE',
        mac: callerMac || v.redeemedMac || undefined,
      };
    };

    // 3. Search Strategy A: Lookup by MAC address (either callerMac or searchMac)
    if (effectiveMac) {
      const altMac = effectiveMac.replace(/:/g, '-');
      const activeVouchers = await this.prisma.voucher.findMany({
        where: {
          OR: [
            { redeemedMac: effectiveMac },
            { redeemedMac: altMac },
            { redeemedDeviceId: effectiveMac },
          ],
          status: { in: ['ACTIVE', 'REDEEMED', 'GENERATED', 'ISSUED'] },
          ...venueFilter,
        },
        include: { plan: true },
        orderBy: [{ redeemedAt: 'desc' }, { issuedAt: 'desc' }],
        take: 5,
      });

      const now = Date.now();
      for (const v of activeVouchers) {
        const exp = this.computeEffectiveExpiryMs(v);
        if (exp > now) {
          return returnFoundVoucher(v);
        }
      }

      // Check pending bank transfer order for this MAC
      const pendingOrder = await this.prisma.order.findFirst({
        where: {
          OR: [
            { customerRef: effectiveMac },
            { customerRef: altMac },
          ],
          status: 'AWAITING_PAYMENT',
          paymentProvider: 'bank_transfer',
          ...venueFilter,
        },
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      });

      if (pendingOrder) {
        return {
          found: false,
          pendingApproval: true,
          planName: pendingOrder.plan?.name,
          amountMinor: pendingOrder.amountMinor,
          message: 'Your transfer is pending approval by the venue owner. Wi-Fi will connect automatically once approved.',
        };
      }
    }

    // 4. Search Strategy B: Lookup by Query (Code, Phone, Transfer Reference, Sender Name)
    if (rawSearch) {
      const cleanCode = rawSearch.toUpperCase().replace(/\s+/g, '');

      // B1. Direct Voucher Code match (displayCodeEnc or codeHash)
      const v = await this.prisma.voucher.findFirst({
        where: {
          OR: [
            { displayCodeEnc: cleanCode },
            { codeHash: cleanCode },
            { codeHash: { startsWith: cleanCode.toLowerCase() } },
          ],
          ...venueFilter,
        },
        include: { plan: true },
      });

      if (v && !this.isTerminalVoucherStatus(v.status)) {
        const exp = this.computeEffectiveExpiryMs(v);
        if (exp > Date.now()) {
          return returnFoundVoucher(v);
        }
      }

      // B2. Payment Provider Reference match (e.g. TRF-..., BT-..., Paystack reference)
      const payment = await this.prisma.payment.findFirst({
        where: {
          OR: [
            { providerReference: { equals: rawSearch, mode: 'insensitive' } },
            { providerReference: { contains: rawSearch, mode: 'insensitive' } },
          ],
        },
        include: {
          order: { include: { plan: true } },
          vouchers: { include: { plan: true } },
        },
      });

      if (payment) {
        if (payment.vouchers && payment.vouchers.length > 0) {
          const pv = payment.vouchers[0];
          if (!this.isTerminalVoucherStatus(pv.status)) {
            const fallbackDur = payment.order?.plan?.durationSeconds;
            const exp = this.computeEffectiveExpiryMs(pv, fallbackDur);
            if (exp > Date.now()) {
              return returnFoundVoucher(pv, payment.order?.plan?.name, fallbackDur);
            }
          }
        }
        if (payment.status === 'PENDING' || payment.order?.status === 'AWAITING_PAYMENT') {
          // If reference is a Paystack transaction, verify live with Paystack
          if (payment.providerReference && !payment.providerReference.startsWith('TRF-') && !payment.providerReference.startsWith('BT-')) {
            try {
              const verifyRes: any = await this.paystack.verifyTransaction(payment.providerReference);
              if (verifyRes?.data?.status === 'success') {
                const { createHash, randomInt } = await import('crypto');
                const durationSeconds = payment.order?.plan?.durationSeconds || 3600;
                const expiresAt = new Date(Date.now() + durationSeconds * 1000);
                for (let attempt = 0; attempt < 5; attempt++) {
                  const voucherCode = String(randomInt(100000, 1000000));
                  try {
                    const createdVoucher = await this.prisma.$transaction(async (tx) => {
                      await tx.payment.update({
                        where: { id: payment.id },
                        data: { status: 'FULFILLED', paidAt: new Date() },
                      });
                      await tx.order.update({
                        where: { id: payment.orderId },
                        data: { status: 'PAID' },
                      });
                      return tx.voucher.create({
                        data: {
                          venueId: payment.order.venueId,
                          planId: payment.order.planId,
                          paymentId: payment.id,
                          codeHash: createHash('sha256').update(voucherCode).digest('hex'),
                          displayCodeEnc: voucherCode,
                          status: 'ACTIVE',
                          issuedAt: new Date(),
                          redeemedAt: new Date(),
                          expiresAt,
                          redeemedMac: effectiveMac || payment.order.customerRef || null,
                          createdBy: 'paystack_retrieve_verification',
                        },
                        include: { plan: true },
                      });
                    });

                    // Dispatch venue-owner notification
                    try {
                      const db = this.prisma as any;
                      if (db.notification) {
                        const ngn = (payment.amountMinor / 100).toLocaleString('en-NG', { style: 'currency', currency: 'NGN' });
                        await db.notification.create({
                          data: {
                            venueId: payment.order.venueId,
                            type: 'PAYMENT',
                            title: `Payment received — ${ngn}`,
                            body: `${payment.order?.plan?.name || 'Wi-Fi pass'} paid (${payment.providerReference}). Voucher ${voucherCode} is active.`,
                            amountMinor: payment.amountMinor,
                            reference: payment.providerReference,
                          },
                        });
                      }
                    } catch (_) {}

                    try {
                      await this.provisioningQueue.enqueue({ orderId: payment.orderId });
                    } catch (_) {}

                    return returnFoundVoucher(createdVoucher, payment.order?.plan?.name);
                  } catch (err: any) {
                    if (err.code === 'P2002') continue;
                    break;
                  }
                }
              }
            } catch (_) {}
          }

          return {
            found: false,
            pendingApproval: true,
            planName: payment.order?.plan?.name,
            amountMinor: payment.amountMinor,
            message: 'Your transfer is pending approval by the venue owner. Wi-Fi will connect automatically once approved.',
          };
        }
      }

      // B3. Order match (by customerRef containing phone/ref, or ID)
      const matchingOrders = await this.prisma.order.findMany({
        where: {
          OR: [
            { id: rawSearch },
            { customerRef: { contains: rawSearch, mode: 'insensitive' } },
          ],
          ...venueFilter,
        },
        include: {
          plan: true,
          payment: { include: { vouchers: { include: { plan: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
      });

      for (const ord of matchingOrders) {
        if (ord.payment?.vouchers && ord.payment.vouchers.length > 0) {
          const ov = ord.payment.vouchers[0];
          if (!this.isTerminalVoucherStatus(ov.status)) {
            const fallbackDur = ord.plan?.durationSeconds;
            const exp = this.computeEffectiveExpiryMs(ov, fallbackDur);
            if (exp > Date.now()) {
              return returnFoundVoucher(ov, ord.plan?.name, fallbackDur);
            }
          }
        } else if (ord.status === 'AWAITING_PAYMENT') {
          return {
            found: false,
            pendingApproval: true,
            planName: ord.plan?.name,
            amountMinor: ord.amountMinor,
            message: 'Your transfer is pending approval by the venue owner. Wi-Fi will connect automatically once approved.',
          };
        }
      }

      // B4. Notification search for sender name / phone notes
      const db = this.prisma as any;
      if (db.notification && rawSearch.length >= 3) {
        const notifs = await db.notification.findMany({
          where: {
            OR: [
              { body: { contains: rawSearch, mode: 'insensitive' } },
              { reference: { contains: rawSearch, mode: 'insensitive' } },
            ],
            ...venueFilter,
          },
          orderBy: { createdAt: 'desc' },
          take: 3,
        });

        for (const notif of notifs) {
          if (notif.reference?.startsWith('TRANSFER_APPROVAL:')) {
            const parts = notif.reference.split(':');
            const orderId = parts[1];
            if (orderId) {
              const ord = await this.prisma.order.findUnique({
                where: { id: orderId },
                include: {
                  plan: true,
                  payment: { include: { vouchers: { include: { plan: true } } } },
                },
              });
              if (ord) {
                if (ord.payment?.vouchers && ord.payment.vouchers.length > 0) {
                  const nv = ord.payment.vouchers[0];
                  if (!this.isTerminalVoucherStatus(nv.status)) {
                    const fallbackDur = ord.plan?.durationSeconds;
                    const exp = this.computeEffectiveExpiryMs(nv, fallbackDur);
                    if (exp > Date.now()) {
                      return returnFoundVoucher(nv, ord.plan?.name, fallbackDur);
                    }
                  }
                } else if (ord.status === 'AWAITING_PAYMENT') {
                  return {
                    found: false,
                    pendingApproval: true,
                    planName: ord.plan?.name,
                    amountMinor: ord.amountMinor,
                    message: 'Your transfer is pending approval by the venue owner. Wi-Fi will connect automatically once approved.',
                  };
                }
              }
            }
          }
        }
      }
    }

    return {
      found: false,
      message: 'No active pass found. Please buy a pass or enter a valid voucher code or transfer reference.',
    };
  }
}


