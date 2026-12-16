const express = require('express');
const router = express.Router();
const controller = require('../controllers/inventoryOperationController');
const { verifyToken, verifyManager } = require('../middlewares/auth');

router.use(verifyToken, verifyManager);

router.post('/adjustments', controller.createAdjustment);
router.get('/adjustments', controller.getAdjustments);
router.get('/adjustments/:id', controller.getAdjustmentDetail);

router.post('/transfers', controller.createTransfer);
router.get('/transfers', controller.getTransfers);
router.get('/transfers/:id', controller.getTransferDetail);

module.exports = router;
