import { Location, VehicleType } from '../types';
import { googleMapsService, GoogleMapsRoute, BestRouteResult, AlternativeRoute as GMAlternativeRoute } from './googleMaps.service';
import { fareService, FareBreakdown } from './fare.service';
import { calculateDistance, estimateTravelTime } from '../utils/helper';

// ============================================
// RIDE ESTIMATION TYPES
// ============================================

export interface RideEstimate {
  // Distance and time
  distanceKm: number;
  durationMinutes: number; // Base duration without traffic
  durationInTraffic: number; // Duration with current traffic conditions
  
  // Fare estimates for different passenger counts
  fareEstimates: {
    solo: number;
    with2Passengers: number;
    with3Passengers: number;
    with4Passengers: number;
  };
  
  // Current estimate based on expected pool size
  estimatedFare: number;
  estimatedSavings: number;
  
  // Route information
  route?: {
    encoded: string;
    coordinates: Array<{ lat: number; lng: number }>;
    summary?: string; // e.g., "via Mirpur Road"
  };
  
  // Traffic-aware data
  trafficLevel: 'low' | 'moderate' | 'high';
  alternativeRoutes: AlternativeRoute[];
  selectedRouteReason: string; // Why this route was selected (e.g., "Fastest route with light traffic")
}

export interface AlternativeRoute {
  distanceKm: number;
  durationMinutes: number;
  durationInTraffic: number;
  description: string;
  timeDifference: number; // Difference from best route in minutes (+ve means slower)
  trafficLevel: 'low' | 'moderate' | 'high';
}

export interface PoolMemberLocation {
  userId: string;
  pickup: Location;
  dropoff: Location;
  pickupAddress?: string;
  dropoffAddress?: string;
}

// ============================================
// RIDE ESTIMATION SERVICE
// ============================================

export class RideEstimationService {
  /**
   * Get ride estimate for pickup to destination
   * Shows ETA and fare before user confirms ride
   * Uses traffic-aware routing to find the best route
   */
  async getRideEstimate(
    pickup: Location,
    destination: Location,
    vehicleType: VehicleType,
    estimatedPassengers: number = 2
  ): Promise<RideEstimate> {
    let distanceKm: number;
    let durationMinutes: number;
    let durationInTraffic: number;
    let route: RideEstimate['route'] | undefined;
    let alternativeRoutes: AlternativeRoute[] = [];
    let trafficLevel: 'low' | 'moderate' | 'high' = 'moderate';
    let selectedRouteReason = 'Best available route';

    // Try to get best route with traffic from Google Maps
    if (googleMapsService.isAvailable()) {
      const bestRouteResult = await googleMapsService.getBestRouteWithTraffic(pickup, destination);

      if (bestRouteResult) {
        const { bestRoute, alternativeRoutes: altRoutes, selectedReason } = bestRouteResult;
        
        distanceKm = bestRoute.distance;
        durationMinutes = bestRoute.duration;
        durationInTraffic = bestRoute.durationInTraffic;
        trafficLevel = bestRoute.trafficLevel;
        selectedRouteReason = selectedReason;
        
        route = {
          encoded: bestRoute.geometry.encoded,
          coordinates: bestRoute.geometry.coordinates,
          summary: bestRoute.summary,
        };

        // Build alternative routes info
        alternativeRoutes = altRoutes.map((alt) => ({
          distanceKm: Math.round(alt.distance * 10) / 10,
          durationMinutes: alt.duration,
          durationInTraffic: alt.durationInTraffic,
          description: alt.summary,
          timeDifference: alt.durationInTraffic - durationInTraffic,
          trafficLevel: alt.trafficLevel,
        }));
      } else {
        // Fallback to simple route
        const googleRoute = await googleMapsService.getRoute(pickup, destination);
        
        if (googleRoute) {
          distanceKm = googleRoute.distance;
          durationMinutes = googleRoute.duration;
          durationInTraffic = googleRoute.durationInTraffic;
          trafficLevel = googleRoute.trafficLevel;
          route = {
            encoded: googleRoute.geometry.encoded,
            coordinates: googleRoute.geometry.coordinates,
            summary: googleRoute.summary,
          };
          selectedRouteReason = `Via ${googleRoute.summary || 'main road'}`;
        } else {
          // Fallback to haversine distance
          distanceKm = calculateDistance(
            pickup.latitude,
            pickup.longitude,
            destination.latitude,
            destination.longitude
          );
          durationMinutes = estimateTravelTime(distanceKm);
          durationInTraffic = durationMinutes;
          selectedRouteReason = 'Estimated route (offline)';
        }
      }
    } else {
      // No Google Maps, use haversine distance
      distanceKm = calculateDistance(
        pickup.latitude,
        pickup.longitude,
        destination.latitude,
        destination.longitude
      );
      durationMinutes = estimateTravelTime(distanceKm);
      durationInTraffic = durationMinutes;
      selectedRouteReason = 'Estimated route (Maps API unavailable)';
    }

    // Calculate fare for different passenger counts (use traffic-aware duration)
    const soloFare = fareService.calculateFullFare(distanceKm, durationInTraffic, vehicleType, 1);
    const fare2 = fareService.calculateFullFare(distanceKm, durationInTraffic, vehicleType, 2);
    const fare3 = fareService.calculateFullFare(distanceKm, durationInTraffic, vehicleType, 3);
    const fare4 = fareService.calculateFullFare(distanceKm, durationInTraffic, vehicleType, 4);

    // Get estimate based on expected passengers
    const estimatedFareBreakdown = fareService.calculateFullFare(
      distanceKm,
      durationInTraffic,
      vehicleType,
      estimatedPassengers
    );

    return {
      distanceKm: Math.round(distanceKm * 10) / 10,
      durationMinutes,
      durationInTraffic,
      fareEstimates: {
        solo: soloFare.displayedFare,
        with2Passengers: fare2.farePerPerson,
        with3Passengers: fare3.farePerPerson,
        with4Passengers: fare4.farePerPerson,
      },
      estimatedFare: estimatedFareBreakdown.farePerPerson,
      estimatedSavings: estimatedFareBreakdown.savings,
      route,
      trafficLevel,
      alternativeRoutes,
      selectedRouteReason,
    };
  }

  /**
   * Recalculate fare when pool membership changes. The route's distance and
   * time come from OSRM along the pool's stop order (the join's match, or
   * smartRouteService.routeTotals); the formula is unchanged.
   */
  async recalculatePoolFare(
    members: PoolMemberLocation[],
    vehicleType: VehicleType,
    route: { distanceKm: number; durationMinutes: number }
  ): Promise<{
    farePerPerson: number;
    totalFare: number;
    breakdown: FareBreakdown;
    memberFares: Array<{
      userId: string;
      fare: number;
      distanceKm: number;
      savings: number;
    }>;
  }> {
    if (members.length === 0) {
      return {
        farePerPerson: 0,
        totalFare: 0,
        breakdown: {
          baseFare: 0,
          distanceFare: 0,
          timeFare: 0,
          poolDiscount: 0,
          fullPoolBonus: 0,
          displayedFare: 0,
          actualCharge: 0,
          platformSurcharge: 0,
          savings: 0,
          farePerPerson: 0,
        },
        memberFares: [],
      };
    }

    // Calculate full fare breakdown
    const breakdown = fareService.calculateFullFare(
      route.distanceKm,
      route.durationMinutes,
      vehicleType,
      members.length
    );

    // Calculate individual member fares based on their trip distance
    const memberFares = await Promise.all(
      members.map(async (member) => {
        const memberDistance = calculateDistance(
          member.pickup.latitude,
          member.pickup.longitude,
          member.dropoff.latitude,
          member.dropoff.longitude
        );
        const memberDuration = estimateTravelTime(memberDistance);

        // Solo fare for comparison
        const soloFare = fareService.calculateFullFare(memberDistance, memberDuration, vehicleType, 1);

        // Member's share (proportional to their distance)
        const distanceRatio = route.distanceKm > 0 ? memberDistance / route.distanceKm : 0;
        const memberFare = Math.round(breakdown.farePerPerson * distanceRatio * members.length);

        return {
          userId: member.userId,
          fare: Math.max(memberFare, breakdown.farePerPerson), // At least the average
          distanceKm: Math.round(memberDistance * 10) / 10,
          savings: Math.max(0, soloFare.displayedFare - breakdown.farePerPerson),
        };
      })
    );

    return {
      farePerPerson: breakdown.farePerPerson,
      totalFare: breakdown.displayedFare * members.length,
      breakdown,
      memberFares,
    };
  }
}

export const rideEstimationService = new RideEstimationService();
