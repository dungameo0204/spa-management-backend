const express = require('express');
const router = express.Router();
const controller = require('../controllers/inventoryOperationController');
const { verifyToken, verifyManager } = require('../middlewares/auth');

router.use(verifyToken, verifyManager);

router.post('/adjustments', controller.createAdjustment);
router.get('/adjustments', controller.getAdjustments);
router.get('/adjustments/:id', controller.getAdjustmentDetail);

module.exports = router;
