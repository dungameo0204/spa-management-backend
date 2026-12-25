const express = require('express');
const router = express.Router();
const branchController = require('../controllers/branchController');
const { verifyToken, verifyManager } = require('../middlewares/auth');

// Mọi tài khoản đã đăng nhập đều xem được danh sách cơ sở; chỉ MANAGER được thêm/sửa/xóa.
router.use(verifyToken);

router.get('/', branchController.getList);
router.get('/:id', branchController.getDetail);

router.post('/', verifyManager, branchController.create);
router.put('/:id', verifyManager, branchController.update);
router.delete('/:id', verifyManager, branchController.remove);
router.patch('/:id/restore', verifyManager, branchController.restore);

module.exports = router;