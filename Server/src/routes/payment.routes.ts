import { Router } from 'express';
import { authenticateStrict } from '../middleware/auth';
import { paymentLimiter } from '../middleware/rateLimiter';
import { paymentController } from '../controllers/payment.controller';

const router = Router();

router.use(authenticateStrict);

router.post('/process', paymentLimiter, (req, res, next) => paymentController.processPayment(req, res, next));
router.get('/history', (req, res, next) => paymentController.getPaymentHistory(req, res, next));

export default router;