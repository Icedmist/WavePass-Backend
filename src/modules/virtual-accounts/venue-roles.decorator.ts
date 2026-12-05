import { SetMetadata } from '@nestjs/common';

export const VENUE_ROLES_KEY = 'wavepass_venue_roles';

/**
 * Restricts a VenueAuthGuard-protected route to specific VenueMember roles
 * (e.g. 'Owner', 'Admin', 'Cashier', 'Operator', 'Technician').
 * Platform super-admin always bypasses role checks.
 */
export const RequireVenueRoles = (...roles: string[]) => SetMetadata(VENUE_ROLES_KEY, roles);
