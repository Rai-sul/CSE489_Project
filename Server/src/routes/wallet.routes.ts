import { Router } from 'express';
import { walletController } from '../controllers/wallet.controller';
import { authenticateStrict } from '../middleware/auth';
import { paymentLimiter } from '../middleware/rateLimiter';

const router = Router();

router.use(authenticateStrict);

router.get('/balance', walletController.getBalance.bind(walletController));
router.post('/topup', paymentLimiter, walletController.topUp.bind(walletController));
router.post('/add-funds', paymentLimiter, walletController.topUp.bind(walletController)); // Alias for frontend compatibility
router.post('/withdraw', paymentLimiter, walletController.withdraw.bind(walletController));
router.get('/transactions', walletController.getTransactions.bind(walletController));
router.get('/check-balance', walletController.checkBalance.bind(walletController));
router.post('/pay', paymentLimiter, walletController.payForRide.bind(walletController));

export default router;
