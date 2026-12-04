const express = require('express');
const router = express.Router();
const expenseController = require('../controllers/expenseController');
const { verifyToken, verifyManager } = require('../middlewares/auth');

// Chỉ MANAGER được truy cập module Phiếu chi
router.use(verifyToken, verifyManager);

router.post('/', expenseController.create);
router.get('/', expenseController.getList);
router.get('/:id', expenseController.getDetail);
router.put('/:id', expenseController.update);
router.delete('/:id', expenseController.remove);

module.exports = router;