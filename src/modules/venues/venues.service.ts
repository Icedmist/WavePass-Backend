import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { CreateVenueDto } from './dto/create-venue.dto';

@Injectable()
export class VenuesService {
  constructor(private readonly prisma: PrismaService) {}

  async listVenues() {
    return this.prisma.venue.findMany({
      include: {
        routers: { select: { id: true, name: true, status: true, lastSeen: true } },
        _count: { select: { plans: true, sessions: true, orders: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getVenueById(id: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id },
      include: {
        routers: true,
        plans: { where: { active: true } },
      },
    });
    if (!venue) throw new NotFoundException(`Venue with id ${id} not found`);
    return venue;
  }

  async getVenueBySlug(slug: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { slug },
      include: {
        routers: true,
        plans: { where: { active: true } },
      },
    });
    if (!venue) throw new NotFoundException(`Venue with slug ${slug} not found`);
    return venue;
  }

  async getVenueByHost(host: string) {
    const clean = host.split(':')[0].toLowerCase();
    // host like my-venue.nexawavepass.com or localhost:3000
    const parts = clean.split('.');
    // skip bare domains and localhost
    if (clean === 'localhost' || clean === '127.0.0.1' || parts.length < 3) {
      return null;
    }
    const sub = parts[0];
    if (!sub || sub === 'www' || sub === 'api' || sub === 'admin') return null;
    return this.getVenueBySlug(sub).catch(() => null);
  }

  async checkSlugAvailability(rawSlug: string, venueId?: string) {
    const slug = (rawSlug || '').toLowerCase().trim();
    if (!slug) {
      return { available: false, slug, reason: 'Slug cannot be empty' };
    }
    if (!/^[a-z0-9-]+$/.test(slug)) {
      return { available: false, slug, reason: 'Only lowercase letters, numbers, and hyphens (-) allowed' };
    }
    if (slug.length < 2) {
      return { available: false, slug, reason: 'Subdomain must be at least 2 characters long' };
    }
    const reserved = ['api', 'admin', 'www', 'app', 'auth', 'portal', 'status', 'mail', 'support', 'billing'];
    if (reserved.includes(slug)) {
      return { available: false, slug, reason: 'This subdomain is reserved by the system' };
    }
    const existing = await this.prisma.venue.findUnique({ where: { slug } });
    if (!existing) {
      return { available: true, slug, isCurrent: false, message: 'Subdomain is available' };
    }
    if (venueId && existing.id === venueId) {
      return { available: true, slug, isCurrent: true, message: 'Current venue subdomain' };
    }
    return { available: false, slug, isCurrent: false, reason: 'Subdomain is already taken by another venue' };
  }

  async createVenue(dto: CreateVenueDto) {
    const slug = dto.slug.toLowerCase().trim();
    const existing = await this.prisma.venue.findUnique({ where: { slug } });
    if (existing) throw new ConflictException(`Venue slug ${slug} already exists`);

    return this.prisma.venue.create({
      data: {
        name: dto.name,
        slug,
        timezone: dto.timezone || 'Africa/Lagos',
        currency: dto.currency || 'NGN',
        logoUrl: dto.logoUrl?.trim() || 'https://nexawavepass.com/logo.png',
      },
    });
  }

  async updateVenue(id: string, dto: any) {
    const venue = await this.prisma.venue.findUnique({ where: { id } });
    if (!venue) throw new NotFoundException(`Venue ${id} not found`);
    if (dto.slug) {
      const slug = dto.slug.toLowerCase().trim();
      if (!/^[a-z0-9-]+$/.test(slug)) throw new ConflictException('Invalid slug format');
      const exists = await this.prisma.venue.findUnique({ where: { slug } });
      if (exists && exists.id !== id) throw new ConflictException(`Slug ${slug} already taken`);
      dto.slug = slug;
    }
    return this.prisma.venue.update({ where: { id }, data: dto });
  }

  /** New-venue setup enforcement: a venue is not sellable until it has
   *  at least one active plan (voucher-able product) and a paired router. */
  async getReadiness(id: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id },
      include: {
        plans: { where: { active: true }, select: { id: true } },
        routers: { select: { id: true, status: true } },
      },
    });
    if (!venue) throw new NotFoundException(`Venue with id ${id} not found`);
    const planCount = venue.plans.length;
    const routerCount = venue.routers.length;
    const missing: string[] = [];
    if (planCount === 0) missing.push('pricing plan (vouchers cannot be sold without one)');
    if (routerCount === 0) missing.push('paired MikroTik router');
    return {
      venueId: id,
      slug: venue.slug,
      hasPlans: planCount > 0,
      planCount,
      hasRouter: routerCount > 0,
      routerCount,
      ready: missing.length === 0,
      missing,
    };
  }

  async getDefaultVenue() {
    let venue = await this.prisma.venue.findFirst({
      where: {
        OR: [
          { id: '0e65c025-480a-4a42-8c49-68b6f0b27712' },
          { slug: 'flagship' },
          { plans: { some: { active: true } } },
        ],
      },
      include: { routers: true, plans: { where: { active: true } } },
      orderBy: { createdAt: 'asc' },
    });
    if (!venue) {
      venue = await this.prisma.venue.findFirst({
        include: { routers: true, plans: { where: { active: true } } },
      });
    }
    if (!venue) {
      // Auto-bootstrap a default venue for seamless local demo and captive portal usage
      venue = await this.prisma.venue.create({
        data: {
          name: 'WavePass Default Venue',
          slug: 'default',
          timezone: 'Africa/Lagos',
          currency: 'NGN',
          logoUrl: 'https://nexawavepass.com/logo.png',
        },
        include: { routers: true, plans: { where: { active: true } } },
      });
    }
    return venue;
  }

  // ── Staff / Cashier Role Management (4b) ─────────────────────────────────

  static readonly ROLE_PERMISSIONS: Record<string, Record<string, boolean>> = {
    Owner: {
      sellVouchers: true,
      viewActiveDevices: true,
      viewSalesSummary: true,
      manageWallet: true,
      editPlans: true,
      manageRouters: true,
      manageStaff: true,
    },
    Admin: {
      sellVouchers: true,
      viewActiveDevices: true,
      viewSalesSummary: true,
      manageWallet: true,
      editPlans: true,
      manageRouters: true,
      manageStaff: true,
    },
    Cashier: {
      sellVouchers: true,
      viewActiveDevices: true,
      viewSalesSummary: true,
      manageWallet: false,
      editPlans: false,
      manageRouters: false,
      manageStaff: false,
    },
    Operator: {
      sellVouchers: true,
      viewActiveDevices: true,
      viewSalesSummary: true,
      manageWallet: false,
      editPlans: false,
      manageRouters: false,
      manageStaff: false,
    },
  };

  private normalizeRole(role?: string): string {
    const clean = (role || 'Cashier').trim().toLowerCase();
    if (clean === 'owner') return 'Owner';
    if (clean === 'admin') return 'Admin';
    if (clean === 'operator') return 'Operator';
    return 'Cashier';
  }

  async listStaff(venueId: string) {
    const members = await this.prisma.venueMember.findMany({
      where: { venueId },
      include: { user: { select: { id: true, email: true, name: true, phone: true, status: true, createdAt: true } } },
    });
    return {
      ok: true,
      venueId,
      staff: members.map((m: any) => {
        const role = this.normalizeRole(m.role);
        return {
          venueId: m.venueId,
          userId: m.userId,
          email: m.user?.email || '',
          name: m.user?.name || m.user?.email || 'Staff Member',
          phone: m.user?.phone || null,
          status: m.user?.status || 'active',
          role,
          permissions: (m.permissions && typeof m.permissions === 'object')
            ? m.permissions
            : (VenuesService.ROLE_PERMISSIONS[role] || VenuesService.ROLE_PERMISSIONS.Cashier),
        };
      }),
    };
  }

  async addStaff(
    venueId: string,
    body: { email: string; name?: string; phone?: string; role?: string },
  ) {
    const email = (body.email || '').toLowerCase().trim();
    if (!email || !email.includes('@')) {
      throw new ConflictException('A valid staff email address is required');
    }
    const role = this.normalizeRole(body.role || 'Cashier');
    const permissions = VenuesService.ROLE_PERMISSIONS[role] || VenuesService.ROLE_PERMISSIONS.Cashier;

    let user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      user = await this.prisma.user.create({
        data: {
          email,
          name: body.name?.trim() || email.split('@')[0],
          phone: body.phone?.trim() || null,
          status: 'active',
        },
      });
    } else if (body.name?.trim() || body.phone?.trim()) {
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          ...(body.name?.trim() ? { name: body.name.trim() } : {}),
          ...(body.phone?.trim() ? { phone: body.phone.trim() } : {}),
        },
      });
    }

    const member = await this.prisma.venueMember.upsert({
      where: { venueId_userId: { venueId, userId: user.id } },
      update: { role, permissions },
      create: { venueId, userId: user.id, role, permissions },
    });

    return {
      ok: true,
      member: {
        venueId: member.venueId,
        userId: member.userId,
        email: user.email,
        name: user.name,
        phone: user.phone,
        role: member.role,
        permissions,
      },
      message: `${user.name || user.email} added as ${role}.`,
    };
  }

  async updateStaffRole(venueId: string, userId: string, roleInput: string) {
    const role = this.normalizeRole(roleInput);
    const permissions = VenuesService.ROLE_PERMISSIONS[role] || VenuesService.ROLE_PERMISSIONS.Cashier;
    const existing = await this.prisma.venueMember.findUnique({
      where: { venueId_userId: { venueId, userId } },
    });
    if (!existing) throw new NotFoundException('Staff member not found for this venue');
    const updated = await this.prisma.venueMember.update({
      where: { venueId_userId: { venueId, userId } },
      data: { role, permissions },
    });
    return { ok: true, member: updated, permissions };
  }

  async removeStaff(venueId: string, userId: string) {
    const existing = await this.prisma.venueMember.findUnique({
      where: { venueId_userId: { venueId, userId } },
    });
    if (!existing) throw new NotFoundException('Staff member not found for this venue');
    if (String(existing.role).toLowerCase() === 'owner') {
      const owners = await this.prisma.venueMember.findMany({
        where: { venueId, role: { equals: 'Owner', mode: 'insensitive' } },
      });
      if (owners.length <= 1) {
        throw new ConflictException('Cannot remove the last venue owner');
      }
    }
    await this.prisma.venueMember.delete({ where: { venueId_userId: { venueId, userId } } });
    return { ok: true, removed: true, userId };
  }

  async getStaffRoleForEmail(emailInput: string, venueId?: string) {
    const email = (emailInput || '').toLowerCase().trim();
    if (!email) {
      return { ok: true, role: 'Owner', permissions: VenuesService.ROLE_PERMISSIONS.Owner, memberships: [] };
    }
    if (email === (process.env.ADMIN_EMAIL || 'talk2icedmist@gmail.com').toLowerCase().trim()) {
      return {
        ok: true,
        role: 'Owner',
        isSuperAdmin: true,
        permissions: VenuesService.ROLE_PERMISSIONS.Owner,
        memberships: [],
      };
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        memberships: {
          include: { venue: { select: { id: true, name: true, slug: true } } },
        },
      },
    });
    if (!user || !user.memberships.length) {
      return { ok: true, role: 'Owner', permissions: VenuesService.ROLE_PERMISSIONS.Owner, memberships: [] };
    }

    const target = venueId
      ? user.memberships.find((m: any) => m.venueId === venueId) || user.memberships[0]
      : user.memberships[0];
    const role = this.normalizeRole(target.role);
    const permissions = (target.permissions && typeof target.permissions === 'object')
      ? target.permissions
      : (VenuesService.ROLE_PERMISSIONS[role] || VenuesService.ROLE_PERMISSIONS.Cashier);

    return {
      ok: true,
      userId: user.id,
      email: user.email,
      name: user.name,
      venueId: target.venueId,
      venueName: target.venue?.name,
      role,
      permissions,
      memberships: user.memberships.map((m: any) => ({
        venueId: m.venueId,
        venueName: m.venue?.name,
        venueSlug: m.venue?.slug,
        role: this.normalizeRole(m.role),
      })),
    };
  }

  // ── Daily / Weekly / Monthly Sales Summary (4c) ──────────────────────────

  async getSalesSummary(venueId: string, periodInput = 'weekly') {
    const period = ['daily', 'weekly', 'monthly'].includes((periodInput || '').toLowerCase())
      ? periodInput.toLowerCase()
      : 'weekly';
    const days = period === 'daily' ? 1 : period === 'monthly' ? 30 : 7;
    const since = new Date(Date.now() - days * 86400 * 1000);

    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      include: {
        routers: {
          include: { _count: { select: { sessions: { where: { status: 'ACTIVE' } } } } },
        },
      },
    });
    if (!venue) throw new NotFoundException(`Venue ${venueId} not found`);

    const [orders, vouchers] = await Promise.all([
      this.prisma.order.findMany({
        where: {
          venueId,
          createdAt: { gte: since },
          status: { in: ['PAID', 'PROVISIONING', 'ACTIVE', 'COMPLETED'] },
        },
        include: { plan: true, payment: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.voucher.findMany({
        where: { venueId, issuedAt: { gte: since } },
        include: { plan: true },
      }),
    ]);

    let onlineMinor = 0;
    let onlineCount = 0;
    const planStats = new Map<string, { planId: string; planName: string; count: number; revenueMinor: number }>();

    const addPlanStat = (planId: string, planName: string, amountMinor: number) => {
      const cur = planStats.get(planId) || { planId, planName, count: 0, revenueMinor: 0 };
      cur.count += 1;
      cur.revenueMinor += amountMinor;
      planStats.set(planId, cur);
    };

    const paymentIds = new Set<string>();
    for (const o of orders) {
      const amt = o.payment?.amountMinor ?? o.amountMinor ?? 0;
      onlineMinor += amt;
      onlineCount += 1;
      if (o.payment?.id) paymentIds.add(o.payment.id);
      addPlanStat(o.planId, o.plan?.name || 'Wi-Fi Pass', amt);
    }

    let cashMinor = 0;
    let cashCount = 0;
    let unusedVouchers = 0;
    let activeVouchers = 0;
    let expiredVouchers = 0;

    for (const v of vouchers) {
      const st = String(v.status || '').toUpperCase();
      if (st === 'ACTIVE' || st === 'REDEEMED') activeVouchers += 1;
      else if (st === 'EXPIRED' || st === 'REVOKED' || st === 'CONSUMED') expiredVouchers += 1;
      else unusedVouchers += 1;

      // Cash / counter voucher: sold or redeemed without a linked online Paystack payment
      const isOnlineBacked = v.paymentId && paymentIds.has(v.paymentId);
      const isCashSold = !isOnlineBacked && (v.sold || st === 'ACTIVE' || st === 'REDEEMED' || st === 'EXPIRED' || st === 'CONSUMED');
      if (isCashSold) {
        const amt = v.plan?.priceMinor ?? 0;
        cashMinor += amt;
        cashCount += 1;
        addPlanStat(v.planId, v.plan?.name || 'Wi-Fi Pass', amt);
      }
    }

    const totalMinor = onlineMinor + cashMinor;
    const totalSalesCount = onlineCount + cashCount;

    const topPlans = [...planStats.values()]
      .sort((a, b) => b.revenueMinor - a.revenueMinor || b.count - a.count)
      .slice(0, 8)
      .map((p) => ({
        planId: p.planId,
        planName: p.planName,
        count: p.count,
        revenueNgn: Math.round(p.revenueMinor / 100),
        sharePercent: totalMinor > 0 ? Math.round((p.revenueMinor / totalMinor) * 100) : 0,
      }));

    const routersList = (venue.routers || []).map((r: any) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      lastSeen: r.lastSeen,
      activeSessions: r._count?.sessions ?? 0,
    }));

    return {
      ok: true,
      venueId,
      venueName: venue.name,
      period,
      days,
      since: since.toISOString(),
      generatedAt: new Date().toISOString(),
      currency: venue.currency || 'NGN',
      revenue: {
        totalNgn: Math.round(totalMinor / 100),
        onlineNgn: Math.round(onlineMinor / 100),
        cashNgn: Math.round(cashMinor / 100),
        totalMinor,
        onlineMinor,
        cashMinor,
      },
      salesCount: {
        total: totalSalesCount,
        online: onlineCount,
        cash: cashCount,
      },
      vouchers: {
        total: vouchers.length,
        unused: unusedVouchers,
        active: activeVouchers,
        expired: expiredVouchers,
      },
      topPlans,
      routers: {
        total: routersList.length,
        online: routersList.filter((r: any) => String(r.status).toUpperCase() === 'ONLINE').length,
        offline: routersList.filter((r: any) => String(r.status).toUpperCase() !== 'ONLINE').length,
        items: routersList,
      },
    };
  }
}
