import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query } from '@nestjs/common';
import { RoutersService } from './routers.service';
import { CreateRouterDto } from './dto/create-router.dto';

@Controller('routers')
export class RoutersController {
  constructor(private readonly routers: RoutersService) {}

  @Get()
  list(@Query('venueId') venueId?: string) {
    return this.routers.listRouters(venueId);
  }

  @Get(':id')
  getById(@Param('id') id: string) {
    return this.routers.getRouterById(id);
  }

  @Get('venue/:venueId')
  getByVenue(@Param('venueId') venueId: string) {
    return this.routers.getVenueRouter(venueId);
  }

  @Post('sync')
  sync(@Body() dto: CreateRouterDto) {
    return this.routers.syncRouter(dto);
  }

  @Post()
  create(@Body() dto: CreateRouterDto) {
    return this.routers.createRouter(dto);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: Partial<CreateRouterDto>) {
    return this.routers.updateRouter(id, dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.routers.deleteRouter(id);
  }

  @Post(':id/test')
  test(@Param('id') id: string) {
    return this.routers.testRouter(id);
  }

  @Get(':id/health')
  health(@Param('id') id: string) {
    return this.routers.getHealth(id);
  }

  @Post(':id/reboot')
  reboot(@Param('id') id: string) {
    return this.routers.rebootRouter(id);
  }

  @Post(':id/heartbeat')
  heartbeat(@Param('id') id: string, @Body() body?: { status?: string; latencyMs?: number }) {
    return this.routers.recordHeartbeat(id, body);
  }

  @Get(':id/provision.rsc')
  getProvisionScript(@Param('id') id: string, @Query('venueSlug') venueSlug?: string) {
    return this.routers.generateProvisionScript(id, venueSlug);
  }

  @Get(':id/hotspot-login.html')
  @Header('Content-Type', 'text/html')
  hotspotLogin(@Param('id') id: string) {
    return this.routers.generateHotspotLoginHtml(id);
  }
}
