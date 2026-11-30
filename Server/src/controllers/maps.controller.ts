import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../middleware/auth';
import { placeSearchService } from '../services/placeSearch.service';
import { errorResponse, successResponse, unauthorizedResponse } from '../utils/response';

const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);

const SuggestionsQuerySchema = z.object({
  q: z.string().max(100).default(''),
  lat: latitude.optional(),
  lng: longitude.optional(),
});

const PlaceParamsSchema = z.object({
  placeId: z.string().regex(/^[A-Za-z0-9_-]{1,300}$/),
});

const AddressQuerySchema = z.object({
  lat: latitude,
  lng: longitude,
});

export class MapsController {
  async getSuggestions(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const parseResult = SuggestionsQuerySchema.safeParse(req.query);
      if (!parseResult.success) {
        return errorResponse(res, 'VALIDATION_ERROR', 'Invalid search', 400, parseResult.error.issues);
      }

      const { q, lat, lng } = parseResult.data;
      const near = lat !== undefined && lng !== undefined ? { latitude: lat, longitude: lng } : undefined;
      successResponse(res, await placeSearchService.getSuggestions(userId, q, near));
    } catch (error) {
      next(error);
    }
  }

  async getPlaceLocation(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const parseResult = PlaceParamsSchema.safeParse(req.params);
      if (!parseResult.success) {
        return errorResponse(res, 'VALIDATION_ERROR', 'Invalid place id', 400, parseResult.error.issues);
      }

      successResponse(res, await placeSearchService.getPlaceLocation(userId, parseResult.data.placeId));
    } catch (error) {
      next(error);
    }
  }

  async getAddress(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const parseResult = AddressQuerySchema.safeParse(req.query);
      if (!parseResult.success) {
        return errorResponse(res, 'VALIDATION_ERROR', 'Invalid coordinates', 400, parseResult.error.issues);
      }

      const { lat, lng } = parseResult.data;
      successResponse(res, await placeSearchService.lookupAddress(userId, { latitude: lat, longitude: lng }));
    } catch (error) {
      next(error);
    }
  }
}

export const mapsController = new MapsController();
