import { Router } from 'express';
import { mapsController } from '../controllers/maps.controller';
import { authenticate } from '../middleware/auth';
import { mapsLimiter } from '../middleware/rateLimiter';

// Place search for the rider app: the app never calls Google itself.
const router = Router();

router.use(authenticate, mapsLimiter);

router.get('/suggestions', mapsController.getSuggestions.bind(mapsController));
router.get('/places/:placeId/location', mapsController.getPlaceLocation.bind(mapsController));
router.get('/address', mapsController.getAddress.bind(mapsController));

export default router;
