const express = require('express');
const router = express.Router();
const inventoryImportController = require('../controllers/inventoryImportController');
const { verifyToken, verifyManager } = require('../middlewares/auth');

// Chỉ MANAGER được truy cập module Nhập kho
router.use(verifyToken, verifyManager);

// Lấy danh sách & Chi tiết (Có hỗ trợ filter startDate, endDate)
router.get('/', inventoryImportController.getList);
router.get('/:id', inventoryImportController.getDetail);

// Tạo mới phiếu nhập
router.post('/', inventoryImportController.create);

// Sửa & Xóa phiếu nhập (Logic trừ/cộng kho tự động + Chặn thời gian theo Role)
router.put('/:id', inventoryImportController.update);
router.delete('/:id', inventoryImportController.remove);

module.exports = router;