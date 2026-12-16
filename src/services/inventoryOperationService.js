const { masterPool, getTenantDbName } = require('../config/database');
const { paginateQuery } = require('../utils/pagination');

const toNumber = (value, fieldName, { min = 0, integer = false } = {}) => {
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || (integer && !Number.isInteger(num))) {
        throw new Error(`${fieldName} không hợp lệ.`);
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
        const err = new Error('Chỉ tài khoản MANAGER mới có quyền thực hiện thao tác này.');
        err.status = 403;
        throw err;
    }
};

const createAdjustment = async (tenantId, payload, executorName, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    const { branch_id, adjusted_at, reason, items } = payload || {};
    const branchId = toNumber(branch_id, 'branch_id', { min: 1, integer: true });
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Cần ít nhất một sản phẩm để cân bằng kho.');
    }

    const seen = new Set();
    const normalizedItems = items.map((item, idx) => {
        const productId = toNumber(item?.product_id, `items[${idx}].product_id`, { min: 1, integer: true });
        if (seen.has(productId)) throw new Error(`Sản phẩm ID ${productId} bị trùng trong phiếu cân bằng kho.`);
        seen.add(productId);
        const newQuantity = toNumber(item?.new_quantity, `items[${idx}].new_quantity`, { min: 0, integer: true });
        return { product_id: productId, new_quantity: newQuantity };
    });

    const connection = await masterPool.getConnection();
    try {
        await connection.beginTransaction();
        const [branches] = await connection.query(
            `SELECT id, name FROM \`${dbName}\`.branches WHERE id = ? AND deleted_at IS NULL`,
            [branchId]
        );
        if (!branches.length) throw new Error('Chi nhánh không tồn tại hoặc đã bị xóa.');

        const [headerResult] = await connection.query(
            `INSERT INTO \`${dbName}\`.inventory_adjustments (branch_id, adjusted_at, reason, created_by, updated_by)
             VALUES (?, COALESCE(?, NOW()), ?, ?, ?)`,
            [branchId, adjusted_at || null, reason ? String(reason).trim() : null, executorName, executorName]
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
                throw new Error(`Sản phẩm ID ${item.product_id} không tồn tại hoặc không phải sản phẩm vật lý.`);
            }
            const [invRows] = await connection.query(
                `SELECT quantity FROM \`${dbName}\`.inventory WHERE branch_id = ? AND product_id = ? FOR UPDATE`,
                [branchId, item.product_id]
            );
            const oldQuantity = invRows.length ? Number(invRows[0].quantity || 0) : 0;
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
        params.push(toNumber(filters.branchId, 'branchId', { min: 1, integer: true }));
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
    const adjId = toNumber(id, 'id', { min: 1, integer: true });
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

const createTransfer = async (tenantId, payload, executorName, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    const { from_branch_id, to_branch_id, transfer_date, note, items } = payload || {};
    const fromBranchId = toNumber(from_branch_id, 'from_branch_id', { min: 1, integer: true });
    const toBranchId = toNumber(to_branch_id, 'to_branch_id', { min: 1, integer: true });
    if (fromBranchId === toBranchId) {
        throw new Error('Cơ sở xuất và cơ sở nhận phải khác nhau.');
    }
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Cần ít nhất một sản phẩm để chuyển kho.');
    }

    const seen = new Set();
    const normalizedItems = items.map((item, idx) => {
        const productId = toNumber(item?.product_id, `items[${idx}].product_id`, { min: 1, integer: true });
        if (seen.has(productId)) throw new Error(`Sản phẩm ID ${productId} bị trùng trong phiếu chuyển kho.`);
        seen.add(productId);
        const quantity = toNumber(item?.quantity, `items[${idx}].quantity`, { min: 1, integer: true });
        return { product_id: productId, quantity };
    });

    const connection = await masterPool.getConnection();
    try {
        await connection.beginTransaction();
        const [branches] = await connection.query(
            `SELECT id, name FROM \`${dbName}\`.branches WHERE id IN (?, ?) AND deleted_at IS NULL`,
            [fromBranchId, toBranchId]
        );
        if (branches.length < 2) throw new Error('Cơ sở xuất hoặc cơ sở nhận không tồn tại.');

        const [headerResult] = await connection.query(
            `INSERT INTO \`${dbName}\`.inventory_transfers (from_branch_id, to_branch_id, transfer_date, note, created_by, updated_by)
             VALUES (?, ?, COALESCE(?, NOW()), ?, ?, ?)`,
            [fromBranchId, toBranchId, transfer_date || null, note ? String(note).trim() : null, executorName, executorName]
        );
        const transferId = headerResult.insertId;
        const code = makeCode('CK', transferId);
        await connection.query(
            `UPDATE \`${dbName}\`.inventory_transfers SET transfer_code = ? WHERE id = ?`,
            [code, transferId]
        );

        const savedItems = [];
        for (const item of normalizedItems) {
            const [products] = await connection.query(
                `SELECT id, name, is_product FROM \`${dbName}\`.products WHERE id = ? AND deleted_at IS NULL`,
                [item.product_id]
            );
            if (!products.length || Number(products[0].is_product) !== 1) {
                throw new Error(`Sản phẩm ID ${item.product_id} không tồn tại hoặc không phải sản phẩm vật lý.`);
            }
            const [fromInv] = await connection.query(
                `SELECT quantity FROM \`${dbName}\`.inventory WHERE branch_id = ? AND product_id = ? FOR UPDATE`,
                [fromBranchId, item.product_id]
            );
            const fromQty = fromInv.length ? Number(fromInv[0].quantity || 0) : 0;
            if (fromQty - item.quantity < 0) {
                throw new Error(`Sản phẩm "${products[0].name}" tại cơ sở xuất chỉ còn ${fromQty}, không đủ chuyển ${item.quantity}.`);
            }

            await connection.query(
                `INSERT INTO \`${dbName}\`.inventory (branch_id, product_id, quantity, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity), updated_at = NOW(), updated_by = VALUES(updated_by)`,
                [fromBranchId, item.product_id, -item.quantity, executorName, executorName]
            );
            await connection.query(
                `INSERT INTO \`${dbName}\`.inventory (branch_id, product_id, quantity, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity), updated_at = NOW(), updated_by = VALUES(updated_by)`,
                [toBranchId, item.product_id, item.quantity, executorName, executorName]
            );

            await connection.query(
                `INSERT INTO \`${dbName}\`.inventory_transfer_items
                 (transfer_id, product_id, product_name, quantity, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [transferId, item.product_id, products[0].name, item.quantity, executorName, executorName]
            );
            savedItems.push({ product_id: item.product_id, product_name: products[0].name, quantity: item.quantity });
        }

        await connection.commit();
        return { transferId, transfer_code: code, from_branch_id: fromBranchId, to_branch_id: toBranchId, items: savedItems };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

const getTransfers = async (tenantId, filters = {}, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    let query = `
        SELECT t.*, fb.name AS from_branch_name, tb.name AS to_branch_name,
               (SELECT COUNT(*) FROM \`${dbName}\`.inventory_transfer_items ti WHERE ti.transfer_id = t.id AND ti.deleted_at IS NULL) AS item_count,
               (SELECT COALESCE(SUM(ti.quantity), 0) FROM \`${dbName}\`.inventory_transfer_items ti WHERE ti.transfer_id = t.id AND ti.deleted_at IS NULL) AS total_quantity
        FROM \`${dbName}\`.inventory_transfers t
        INNER JOIN \`${dbName}\`.branches fb ON fb.id = t.from_branch_id
        INNER JOIN \`${dbName}\`.branches tb ON tb.id = t.to_branch_id
        WHERE t.deleted_at IS NULL
    `;
    const params = [];
    if (filters.branchId) {
        const bId = toNumber(filters.branchId, 'branchId', { min: 1, integer: true });
        query += ' AND (t.from_branch_id = ? OR t.to_branch_id = ?)';
        params.push(bId, bId);
    }
    if (filters.startDate) {
        query += ' AND DATE(t.transfer_date) >= ?';
        params.push(filters.startDate);
    }
    if (filters.endDate) {
        query += ' AND DATE(t.transfer_date) <= ?';
        params.push(filters.endDate);
    }
    if (filters.search) {
        query += ` AND (t.transfer_code LIKE ? OR t.note LIKE ? OR t.created_by LIKE ? OR EXISTS (SELECT 1 FROM \`${dbName}\`.inventory_transfer_items ti WHERE ti.transfer_id = t.id AND ti.product_name LIKE ?))`;
        const like = `%${filters.search}%`;
        params.push(like, like, like, like);
    }
    return paginateQuery(masterPool, query, params, 't.transfer_date DESC, t.id DESC', filters);
};

const getTransferDetail = async (tenantId, id, userRole) => {
    assertManager(userRole);
    const dbName = await getTenantDbName(tenantId);
    const trfId = toNumber(id, 'id', { min: 1, integer: true });
    const [rows] = await masterPool.query(
        `SELECT t.*, fb.name AS from_branch_name, tb.name AS to_branch_name
         FROM \`${dbName}\`.inventory_transfers t
         INNER JOIN \`${dbName}\`.branches fb ON fb.id = t.from_branch_id
         INNER JOIN \`${dbName}\`.branches tb ON tb.id = t.to_branch_id
         WHERE t.id = ? AND t.deleted_at IS NULL`,
        [trfId]
    );
    if (!rows.length) throw new Error('Phiếu chuyển kho không tồn tại.');
    const [items] = await masterPool.query(
        `SELECT * FROM \`${dbName}\`.inventory_transfer_items WHERE transfer_id = ? AND deleted_at IS NULL ORDER BY id`,
        [trfId]
    );
    return { ...rows[0], items };
};

module.exports = {
    createAdjustment,
    getAdjustments,
    getAdjustmentDetail,
    createTransfer,
    getTransfers,
    getTransferDetail,
};
