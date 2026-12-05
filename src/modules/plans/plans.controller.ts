import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { PlansService } from './plans.service';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { VenueAuthGuard } from '../virtual-accounts/venue-auth.guard';
import { RequireVenueRoles } from '../virtual-accounts/venue-roles.decorator';

@Controller('plans')
export class PlansController {
  constructor(private readonly plans: PlansService) {}

  @Get()
  list(
    @Query('venueId') venueId?: string,
    @Query('venue') venue?: string,
    @Query('v') v?: string,
    @Query('slug') slug?: string,
  ) {
    return this.plans.listPlans(venueId || venue || v || slug);
  }

  @Get(':id')
  getById(@Param('id') id: string) {
    return this.plans.getPlanById(id);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Post()
  create(@Body() dto: CreatePlanDto) {
    return this.plans.createPlan(dto);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdatePlanDto) {
    return this.plans.updatePlan(id, dto);
  }

  @UseGuards(VenueAuthGuard)
  @RequireVenueRoles('Owner', 'Admin')
  @Delete(':id')
  deactivate(@Param('id') id: string) {
    return this.plans.deactivatePlan(id);
  }
}
