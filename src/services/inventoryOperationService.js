const { masterPool, getTenantDbName } = require('../config/database');
const { paginateQuery } = require('../utils/pagination');

const toNumber = (value, label, { min = 0, max = Infinity, integer = false } = {}) => {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
        throw new Error(`${label} không hợp lệ.`);
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || num > max || (integer && !Number.isInteger(num))) {
        throw new Error(`${label} không hợp lệ.`);
    }
    return num;
};

const pad = n => String(n).padStart(2, '0');
const makeCode = (prefix, id) => {
    const now = new Date();
    const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    return `${prefix}${ymd}-${String(id).padStart(4, '0')}`;
};

const assertManager = userRole => {
    if (String(userRole || '').toUpperCase() !== 'MANAGER') {
        const err = new Error('Chỉ tài khoản Quản lý mới có quyền thực hiện cân bằng kho.');
        err.status = 403;
        throw err;
    }
};

const createAdjustment = async (tenantId, payload, executorName, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    const { branch_id, adjusted_at, reason, items } = payload || {};
    const branchId = toNumber(branch_id, 'Cơ sở cân bằng', { min: 1, integer: true });
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Vui lòng nhập ít nhất một sản phẩm cần cân bằng kho.');
    }

    const seen = new Set();
    const normalizedItems = items.map(item => {
        const productId = toNumber(item?.product_id, 'Sản phẩm', { min: 1, integer: true });
        if (seen.has(productId)) throw new Error('Có sản phẩm bị trùng trong phiếu cân bằng kho.');
        seen.add(productId);
        const newQuantity = toNumber(item?.new_quantity, 'Số lượng tồn thực tế', { min: 0, max: 2147483647, integer: true });
        const expectedOldQuantity = item?.expected_old_quantity !== undefined && item?.expected_old_quantity !== null && item?.expected_old_quantity !== ''
            ? toNumber(item.expected_old_quantity, 'Tồn kho ban đầu', { min: 0, max: 2147483647, integer: true })
            : null;
        return { product_id: productId, new_quantity: newQuantity, expected_old_quantity: expectedOldQuantity };
    });

    const connection = await masterPool.getConnection();
    try {
        await connection.beginTransaction();
        const [branches] = await connection.query(
            `SELECT id, name FROM \`${dbName}\`.branches WHERE id = ? AND deleted_at IS NULL`,
            [branchId]
        );
        if (!branches.length) throw new Error('Cơ sở không tồn tại hoặc đã bị xóa.');

        const [headerResult] = await connection.query(
            `INSERT INTO \`${dbName}\`.inventory_adjustments (branch_id, adjusted_at, reason, created_by, updated_by)
             VALUES (?, COALESCE(?, NOW()), ?, ?, ?)`,
            [branchId, adjusted_at || null, reason ? String(reason).trim().slice(0, 500) : null, executorName, executorName]
        );
        const adjustmentId = headerResult.insertId;
        const code = makeCode('CB', adjustmentId);
        await connection.query(
            `UPDATE \`${dbName}\`.inventory_adjustments SET adjustment_code = ? WHERE id = ?`,
            [code, adjustmentId]
        );

        const savedItems = [];
        for (const item of normalizedItems) {
            const [products] = await connection.query(
                `SELECT id, name, is_product FROM \`${dbName}\`.products WHERE id = ? AND deleted_at IS NULL`,
                [item.product_id]
            );
            if (!products.length || Number(products[0].is_product) !== 1) {
                throw new Error('Sản phẩm không tồn tại hoặc không phải sản phẩm vật lý.');
            }
            const [invRows] = await connection.query(
                `SELECT quantity FROM \`${dbName}\`.inventory WHERE branch_id = ? AND product_id = ? FOR UPDATE`,
                [branchId, item.product_id]
            );
            const oldQuantity = invRows.length ? Number(invRows[0].quantity || 0) : 0;
            if (item.expected_old_quantity !== null && oldQuantity !== item.expected_old_quantity) {
                const conflict = new Error(`Tồn kho của "${products[0].name}" vừa thay đổi (hiện tại là ${oldQuantity}). Vui lòng tải lại trước khi lưu cân bằng.`);
                conflict.status = 409;
                throw conflict;
            }
            const difference = item.new_quantity - oldQuantity;

            await connection.query(
                `INSERT INTO \`${dbName}\`.inventory (branch_id, product_id, quantity, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), updated_at = NOW(), updated_by = VALUES(updated_by)`,
                [branchId, item.product_id, item.new_quantity, executorName, executorName]
            );

            await connection.query(
                `INSERT INTO \`${dbName}\`.inventory_adjustment_items
                 (adjustment_id, product_id, product_name, old_quantity, new_quantity, difference, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [adjustmentId, item.product_id, products[0].name, oldQuantity, item.new_quantity, difference, executorName, executorName]
            );
            savedItems.push({
                product_id: item.product_id,
                product_name: products[0].name,
                old_quantity: oldQuantity,
                new_quantity: item.new_quantity,
                difference,
            });
        }

        await connection.commit();
        return { adjustmentId, adjustment_code: code, branch_id: branchId, items: savedItems };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

const getAdjustments = async (tenantId, filters = {}, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    let query = `
        SELECT a.*, b.name AS branch_name,
               (SELECT COUNT(*) FROM \`${dbName}\`.inventory_adjustment_items ai WHERE ai.adjustment_id = a.id AND ai.deleted_at IS NULL) AS item_count
        FROM \`${dbName}\`.inventory_adjustments a
        INNER JOIN \`${dbName}\`.branches b ON b.id = a.branch_id
        WHERE a.deleted_at IS NULL
    `;
    const params = [];
    if (filters.branchId) {
        query += ' AND a.branch_id = ?';
        params.push(toNumber(filters.branchId, 'Cơ sở', { min: 1, integer: true }));
    }
    if (filters.startDate) {
        query += ' AND DATE(a.adjusted_at) >= ?';
        params.push(filters.startDate);
    }
    if (filters.endDate) {
        query += ' AND DATE(a.adjusted_at) <= ?';
        params.push(filters.endDate);
    }
    if (filters.search) {
        query += ` AND (a.adjustment_code LIKE ? OR a.reason LIKE ? OR a.created_by LIKE ? OR EXISTS (SELECT 1 FROM \`${dbName}\`.inventory_adjustment_items ai WHERE ai.adjustment_id = a.id AND ai.product_name LIKE ?))`;
        const like = `%${filters.search}%`;
        params.push(like, like, like, like);
    }
    return paginateQuery(masterPool, query, params, 'a.adjusted_at DESC, a.id DESC', filters);
};

const getAdjustmentDetail = async (tenantId, id, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    const adjId = toNumber(id, 'Phiếu cân bằng kho', { min: 1, integer: true });
    const [rows] = await masterPool.query(
        `SELECT a.*, b.name AS branch_name
         FROM \`${dbName}\`.inventory_adjustments a
         INNER JOIN \`${dbName}\`.branches b ON b.id = a.branch_id
         WHERE a.id = ? AND a.deleted_at IS NULL`,
        [adjId]
    );
    if (!rows.length) throw new Error('Phiếu cân bằng kho không tồn tại.');
    const [items] = await masterPool.query(
        `SELECT * FROM \`${dbName}\`.inventory_adjustment_items WHERE adjustment_id = ? AND deleted_at IS NULL ORDER BY id`,
        [adjId]
    );
    return { ...rows[0], items };
};

module.exports = {
    createAdjustment,
    getAdjustments,
    getAdjustmentDetail,
};
