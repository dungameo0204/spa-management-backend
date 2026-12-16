const service = require('../services/inventoryOperationService');

const handleError = (res, error) => res.status(error.status || 400).json({ success: false, message: error.message });

exports.createAdjustment = async (req, res) => {
    try {
        const result = await service.createAdjustment(req.user.tenant_id, req.body, req.user.fullname || req.user.username, req.user.system_role);
        res.status(201).json({ success: true, message: 'Cân bằng kho thành công.', ...result });
    } catch (error) {
        handleError(res, error);
    }
};

exports.getAdjustments = async (req, res) => {
    try {
        const result = await service.getAdjustments(req.user.tenant_id, req.query, req.user.system_role);
        res.json({ success: true, ...result });
    } catch (error) {
        handleError(res, error);
    }
};

exports.getAdjustmentDetail = async (req, res) => {
    try {
        const data = await service.getAdjustmentDetail(req.user.tenant_id, req.params.id, req.user.system_role);
        res.json({ success: true, data });
    } catch (error) {
        handleError(res, error);
    }
};

exports.createTransfer = async (req, res) => {
    try {
        const result = await service.createTransfer(req.user.tenant_id, req.body, req.user.fullname || req.user.username, req.user.system_role);
        res.status(201).json({ success: true, message: 'Chuyển kho thành công.', ...result });
    } catch (error) {
        handleError(res, error);
    }
};

exports.getTransfers = async (req, res) => {
    try {
        const result = await service.getTransfers(req.user.tenant_id, req.query, req.user.system_role);
        res.json({ success: true, ...result });
    } catch (error) {
        handleError(res, error);
    }
};

exports.getTransferDetail = async (req, res) => {
    try {
        const data = await service.getTransferDetail(req.user.tenant_id, req.params.id, req.user.system_role);
        res.json({ success: true, data });
    } catch (error) {
        handleError(res, error);
    }
};
