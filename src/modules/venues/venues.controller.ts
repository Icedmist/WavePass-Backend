import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { VenuesService } from './venues.service';
import { CreateVenueDto } from './dto/create-venue.dto';
import { UpdateVenueDto } from './dto/update-venue.dto';
import { VenueAuthGuard } from '../virtual-accounts/venue-auth.guard';
import { RequireVenueRoles } from '../virtual-accounts/venue-roles.decorator';

@Controller('venues')
export class VenuesController {
  constructor(private readonly venues: VenuesService) {}

  @Get()
  list() {
    return this.venues.listVenues();
  }

  @Get('staff/me')
  myStaffRole(@Query('email') email?: string, @Query('venueId') venueId?: string) {
    return this.venues.getStaffRoleForEmail(email || '', venueId);
  }

  @Get('by-host')
  byHost(@Headers('host') host: string, @Query('host') qHost?: string) {
    return this.venues.getVenueByHost(qHost || host || '');
  }

  @Get('by-subdomain/:subdomain')
  bySubdomain(@Param('subdomain') subdomain: string) {
    return this.venues.getVenueBySlug(subdomain);
  }

  @Get('check-slug/:slug')
  checkSlug(@Param('slug') slug: string, @Query('venueId') venueId?: string) {
    return this.venues.checkSlugAvailability(slug, venueId);
  }

  @Get('default')
  getDefault() {
    return this.venues.getDefaultVenue();
  }

  @Get(':id/readiness')
  readiness(@Param('id') id: string) {
    return this.venues.getReadiness(id);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin', 'Cashier', 'Operator')
  @Get(':venueId/sales-summary')
  salesSummary(@Param('venueId') venueId: string, @Query('period') period?: string) {
    return this.venues.getSalesSummary(venueId, period || 'weekly');
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Get(':venueId/staff')
  listStaff(@Param('venueId') venueId: string) {
    return this.venues.listStaff(venueId);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Post(':venueId/staff')
  addStaff(
    @Param('venueId') venueId: string,
    @Body() body: { email: string; name?: string; phone?: string; role?: string },
  ) {
    return this.venues.addStaff(venueId, body);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Patch(':venueId/staff/:userId')
  updateStaffRole(
    @Param('venueId') venueId: string,
    @Param('userId') userId: string,
    @Body() body: { role: string },
  ) {
    return this.venues.updateStaffRole(venueId, userId, body.role);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Delete(':venueId/staff/:userId')
  removeStaff(@Param('venueId') venueId: string, @Param('userId') userId: string) {
    return this.venues.removeStaff(venueId, userId);
  }

  @Get(':id')
  getById(@Param('id') id: string) {
    return this.venues.getVenueById(id);
  }

  @Post()
  create(@Body() dto: CreateVenueDto) {
    return this.venues.createVenue(dto);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateVenueDto) {
    return this.venues.updateVenue(id, dto);
  }
}
