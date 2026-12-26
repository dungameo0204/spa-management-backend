const { masterPool, getTenantDbName } = require('../config/database');
const { paginateQuery } = require('../utils/pagination');
const { buildTokenLikeCondition } = require('../utils/search');
const { normalizeDateOfBirth } = require('../utils/dateOfBirth');
const { invoiceDebtSql, withDebtBalances } = require('../utils/customerDebt');
const bcrypt = require('bcryptjs'); // Đừng quên import thư viện mã hóa

const createCustomer = async (tenantId, customerData, executorName) => {
    const dateOfBirth = normalizeDateOfBirth(customerData.date_of_birth);
    const dbName = await getTenantDbName(tenantId);
    
    // Bóc tách tất cả các trường từ bảng mới
    const { fullname, phone_number, password, avatar, address, note } = customerData;

    // Kiểm tra trùng số điện thoại
    const [existing] = await masterPool.query(
        `SELECT id FROM \`${dbName}\`.customers WHERE phone_number = ? AND deleted_at IS NULL`,
        [phone_number]
    );
    if (existing.length > 0) {
        throw new Error(`Khách hàng với số điện thoại '${phone_number}' đã tồn tại trong hệ thống!`);
    }

    // Mã hóa mật khẩu nếu có (Khi khách tự đăng ký qua MiniApp)
    let hashedPassword = null;
    if (password) {
        const salt = await bcrypt.genSalt(10);
        hashedPassword = await bcrypt.hash(password, salt);
    }

    let result;
    try {
        [result] = await masterPool.query(
            `INSERT INTO \`${dbName}\`.customers
            (fullname, phone_number, password, avatar, address, note, created_by, date_of_birth)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [fullname, phone_number, hashedPassword, avatar || null, address || null, note || null, executorName, dateOfBirth]
        );
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw new Error(`Khách hàng với số điện thoại '${phone_number}' đã tồn tại trong hệ thống!`);
        throw error;
    }

    return result.insertId;
};

const getCustomers = async (tenantId, searchKeyword = '', pagination) => {
    const dbName = await getTenantDbName(tenantId);
    
    // Lưu ý: Tuyệt đối không Select trả về cột password cho Frontend
    let query = `
        SELECT id, fullname, phone_number, DATE_FORMAT(date_of_birth, '%Y-%m-%d') AS date_of_birth, avatar, address, wallet_balance, total_debt, note, created_at, updated_at
        FROM \`${dbName}\`.customers 
        WHERE deleted_at IS NULL
    `;
    const params = [];

    if (searchKeyword) {
        const cond = buildTokenLikeCondition(['fullname', 'phone_number'], searchKeyword);
        if (cond.sql) {
            query += ` AND ${cond.sql}`;
            params.push(...cond.params);
        }
    }
    
    return paginateQuery(masterPool, query, params, 'created_at DESC, id DESC', pagination);
};

const getCustomerById = async (tenantId, customerId) => {
    const dbName = await getTenantDbName(tenantId);
    const [rows] = await masterPool.query(
        `SELECT id, fullname, phone_number, DATE_FORMAT(date_of_birth, '%Y-%m-%d') AS date_of_birth, avatar, address, wallet_balance, total_debt, note, created_at, updated_at, created_by, updated_by,
                (${invoiceDebtSql(dbName, 'customers.id')}) AS invoice_debt
         FROM \`${dbName}\`.customers
         WHERE id = ? AND deleted_at IS NULL`,
        [customerId]
    );
    if (rows.length === 0) throw new Error('Khách hàng không tồn tại hoặc đã bị xóa.');
    return withDebtBalances(rows[0]);
};

// One customer, all sold lines and all non-deleted cards, including exhausted cards.
const getCustomerOverview = async (tenantId, customerId) => {
    const id = Number(customerId);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== String(customerId)) {
        const error = new Error('customerId không hợp lệ.'); error.status = 400; throw error;
    }
    const dbName = await getTenantDbName(tenantId);
    const [customers] = await masterPool.query(
        `SELECT id, fullname, phone_number, DATE_FORMAT(date_of_birth, '%Y-%m-%d') AS date_of_birth, avatar, address, wallet_balance, total_debt, note,
                created_at, updated_at, deleted_at, created_by, updated_by, deleted_by,
                (${invoiceDebtSql(dbName, 'customers.id')}) AS invoice_debt
         FROM \`${dbName}\`.customers WHERE id = ? AND deleted_at IS NULL`, [id]);
    if (!customers.length) { const error = new Error('Khách hàng không tồn tại hoặc đã bị xóa.'); error.status = 404; throw error; }

    const [purchases] = await masterPool.query(
        `SELECT ii.id AS invoice_item_id, ii.invoice_id, ii.product_id, ii.snapshot_name AS product_name,
                ii.snapshot_price AS unit_price, ii.quantity, ii.discount_percent, ii.discount_amount,
                ii.final_price, p.is_product, i.invoice_date AS purchase_date, i.branch_id
         FROM \`${dbName}\`.invoices i
         JOIN \`${dbName}\`.invoice_items ii ON ii.invoice_id = i.id AND ii.deleted_at IS NULL
         JOIN \`${dbName}\`.products p ON p.id = ii.product_id
         WHERE i.customer_id = ? AND i.deleted_at IS NULL
         ORDER BY i.invoice_date DESC, i.id DESC, ii.id DESC`, [id]);
    const [cards] = await masterPool.query(
        `SELECT t.*, p.name AS product_name, i.invoice_date AS purchase_date, i.branch_id,
                 (SELECT ii.snapshot_price FROM \`${dbName}\`.invoice_items ii
                  WHERE ii.id = t.invoice_item_id AND ii.deleted_at IS NULL) AS unit_price
         FROM \`${dbName}\`.treatments t
         JOIN \`${dbName}\`.products p ON p.id = t.product_id
         LEFT JOIN \`${dbName}\`.invoices i ON i.id = t.invoice_id AND i.deleted_at IS NULL
         WHERE t.customer_id = ? AND t.deleted_at IS NULL AND (t.invoice_id IS NULL OR i.id IS NOT NULL)
         ORDER BY COALESCE(i.invoice_date, t.created_at) DESC, t.id DESC`, [id]);
    if (cards.length) {
        const [histories] = await masterPool.query(
            `SELECT th.*, b.name AS branch_name FROM \`${dbName}\`.treatment_history th
             LEFT JOIN \`${dbName}\`.branches b ON b.id = th.branch_id
             WHERE th.treatment_id IN (?) AND th.deleted_at IS NULL
             ORDER BY th.execution_date DESC, th.id DESC`, [cards.map(card => card.id)]);
        if (histories.length) {
            const [staffs] = await masterPool.query(
                `SELECT ths.*, s.fullname AS staff_name FROM \`${dbName}\`.treatment_history_staffs ths
                 JOIN \`${dbName}\`.staffs s ON s.id = ths.staff_id
                 WHERE ths.treatment_history_id IN (?) AND ths.deleted_at IS NULL ORDER BY ths.id`, [histories.map(history => history.id)]);
            const historyById = new Map(histories.map(history => [Number(history.id), { ...history, staffs: staffs.filter(staff => Number(staff.treatment_history_id) === Number(history.id)), children: [] }]));
            for (const history of historyById.values()) {
                if (history.parent_history_id == null) continue;
                const parent = historyById.get(Number(history.parent_history_id));
                if (parent) parent.children.push(history);
            }
            histories.splice(0, histories.length, ...historyById.values());
        }
        cards.forEach(card => {
            card.histories = histories.filter(history => history.parent_history_id == null && history.treatment_id === card.id);
            card.completed_sessions = card.total_sessions === null || card.closed_at
                ? card.histories.length
                : card.total_sessions - card.remaining_sessions;
        });
    }
    const [invoiceRows, debtPaymentRows, walletLogRows, appointmentRows] = await Promise.all([
        masterPool.query(
            `SELECT i.id, i.branch_id, b.name AS branch_name, i.invoice_date, i.total_amount,
                    i.paid_amount, i.wallet_used, i.debt_amount, i.discount_percent, i.discount_amount,
                    i.payment_method, i.note,
                    GREATEST(0, COALESCE(i.debt_amount, 0) - COALESCE((
                        SELECT SUM(dp.amount) FROM \`${dbName}\`.debt_payments dp
                        WHERE dp.invoice_id = i.id AND dp.deleted_at IS NULL
                    ), 0)) AS remaining_debt
             FROM \`${dbName}\`.invoices i
             LEFT JOIN \`${dbName}\`.branches b ON b.id = i.branch_id
             WHERE i.customer_id = ? AND i.deleted_at IS NULL
             ORDER BY i.invoice_date DESC, i.id DESC`, [id]
        ).then(([rows]) => rows),
        masterPool.query(
            `SELECT dp.id, dp.invoice_id, dp.branch_id, b.name AS branch_name,
                    dp.collection_branch_id, cb.name AS collection_branch_name,
                    dp.payment_date, dp.amount, dp.payment_method, dp.note
             FROM \`${dbName}\`.debt_payments dp
             LEFT JOIN \`${dbName}\`.branches b ON b.id = dp.branch_id
             LEFT JOIN \`${dbName}\`.branches cb ON cb.id = dp.collection_branch_id
             WHERE dp.customer_id = ? AND dp.deleted_at IS NULL
             ORDER BY dp.payment_date DESC, dp.id DESC`, [id]
        ).then(([rows]) => rows),
        masterPool.query(
            `SELECT w.id, w.branch_id, b.name AS branch_name, w.created_at,
                    w.paid_amount, w.bonus_amount, w.total_received, w.payment_method, w.note
             FROM \`${dbName}\`.customer_wallet_logs w
             LEFT JOIN \`${dbName}\`.branches b ON b.id = w.branch_id
             WHERE w.customer_id = ? AND w.deleted_at IS NULL
             ORDER BY w.created_at DESC, w.id DESC`, [id]
        ).then(([rows]) => rows),
        masterPool.query(
            `SELECT a.id, a.branch_id, b.name AS branch_name, a.appointment_date,
                    a.status, a.note, a.created_at
             FROM \`${dbName}\`.appointments a
             LEFT JOIN \`${dbName}\`.branches b ON b.id = a.branch_id
             WHERE a.customer_id = ? AND a.deleted_at IS NULL
             ORDER BY a.appointment_date DESC, a.id DESC`, [id]
        ).then(([rows]) => rows)
    ]);
    const matchedCardIds = new Set();
    const cardMap = new Map(cards.map(card => [Number(card.id), card]));
    cards.forEach(card => { card.children = []; });
    cards.forEach(card => {
        if (card.parent_treatment_id != null) {
            const parent = cardMap.get(Number(card.parent_treatment_id));
            if (parent && Number(parent.customer_id) === Number(card.customer_id)) parent.children.push(card);
        }
    });
    const rootCards = cards.filter(card => card.parent_treatment_id == null);
    const purchasesWithTreatments = purchases.map(item => {
        const treatment = rootCards.find(card => card.invoice_item_id != null && Number(card.invoice_item_id) === Number(item.invoice_item_id)) || null;
        if (treatment) matchedCardIds.add(treatment.id);
        return { ...item, treatment };
    });
    const itemsByInvoice = new Map();
    for (const item of purchasesWithTreatments) {
        const list = itemsByInvoice.get(item.invoice_id) || [];
        list.push(item);
        itemsByInvoice.set(item.invoice_id, list);
    }
    const invoices = invoiceRows.map(inv => ({
        ...inv,
        remaining_debt: Number(inv.remaining_debt || 0),
        items: itemsByInvoice.get(inv.id) || []
    }));
    const timeline = [
        ...purchasesWithTreatments.map(item => ({ type: 'purchase', date: item.purchase_date, item })),
        ...rootCards.filter(card => !matchedCardIds.has(card.id))
            .map(treatment => ({ type: 'treatment', date: treatment.purchase_date || treatment.created_at, treatment }))
    ].sort((a, b) => new Date(b.date) - new Date(a.date) || a.type.localeCompare(b.type));
    return {
        customer: withDebtBalances(customers[0]),
        purchases: purchasesWithTreatments,
        treatments: rootCards,
        timeline,
        invoices,
        debt_payments: debtPaymentRows,
        wallet_logs: walletLogRows,
        appointments: appointmentRows
    };
};

const updateCustomer = async (tenantId, customerId, updateData, executorName) => {
    const dateOfBirth = updateData.date_of_birth !== undefined ? normalizeDateOfBirth(updateData.date_of_birth) : undefined;
    const dbName = await getTenantDbName(tenantId);
    
    const [check] = await masterPool.query(`SELECT id FROM \`${dbName}\`.customers WHERE id = ? AND deleted_at IS NULL`, [customerId]);
    if (check.length === 0) throw new Error('Khách hàng không tồn tại hoặc đã bị xóa!');

    let updateFields = [];
    let params = [];

    if (dateOfBirth !== undefined) {
        updateFields.push('date_of_birth = ?');
        params.push(dateOfBirth);
    }

    // 1. Xử lý Phone Number để check trùng
    if (updateData.phone_number !== undefined) { 
        const [existing] = await masterPool.query(
            `SELECT id FROM \`${dbName}\`.customers WHERE phone_number = ? AND id != ? AND deleted_at IS NULL`,
            [updateData.phone_number, customerId]
        );
        if (existing.length > 0) throw new Error('Số điện thoại này đã được khách hàng khác sử dụng!');
        
        updateFields.push('phone_number = ?'); 
        params.push(updateData.phone_number); 
    }
    
    // 2. Xử lý Password (Nếu có gửi lên thì phải mã hóa lại)
    if (updateData.password !== undefined && updateData.password !== '') {
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(updateData.password, salt);
        updateFields.push('password = ?');
        params.push(hashedPassword);
    }

    // 3. Xử lý các trường cơ bản khác
    const allowedFields = ['fullname', 'avatar', 'address', 'note'];
    allowedFields.forEach(field => {
        if (updateData[field] !== undefined) {
            updateFields.push(`${field} = ?`);
            params.push(updateData[field] || null); 
        }
    });

    if (updateFields.length > 0) {
        updateFields.push('updated_by = ?'); 
        params.push(executorName);
        params.push(customerId);

        const query = `UPDATE \`${dbName}\`.customers SET ${updateFields.join(', ')} WHERE id = ?`;
        try {
            await masterPool.query(query, params);
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY') throw new Error('Số điện thoại này đã được khách hàng khác sử dụng!');
            throw error;
        }
    }
};

// MANAGER đặt lại mật khẩu MiniApp cho khách thuộc tenant của mình.
const updatePasswordByPhone = async (tenantId, phone_number, newPassword, executorName) => {
    const dbName = await getTenantDbName(tenantId);
    
    const [check] = await masterPool.query(`SELECT id FROM \`${dbName}\`.customers WHERE phone_number = ? AND deleted_at IS NULL`, [phone_number]);
    if (check.length === 0) throw new Error('Số điện thoại không tồn tại trong hệ thống!');

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await masterPool.query(
        `UPDATE \`${dbName}\`.customers SET password = ?, updated_by = ? WHERE phone_number = ? AND deleted_at IS NULL`,
        [hashedPassword, executorName, phone_number]
    );
};

const deleteCustomer = async (tenantId, customerId, executorName) => {
    const dbName = await getTenantDbName(tenantId);
    
    const [check] = await masterPool.query(`SELECT id FROM \`${dbName}\`.customers WHERE id = ? AND deleted_at IS NULL`, [customerId]);
    if (check.length === 0) throw new Error('Khách hàng không tồn tại hoặc đã bị xóa.');

    const now = new Date();
    await masterPool.query(
        `UPDATE \`${dbName}\`.customers SET deleted_at = ?, deleted_by = ? WHERE id = ?`,
        [now, executorName, customerId]
    );
};

const restoreCustomer = async (tenantId, customerId, executorName) => {
    const dbName = await getTenantDbName(tenantId);
    
    const [check] = await masterPool.query(`SELECT id FROM \`${dbName}\`.customers WHERE id = ? AND deleted_at IS NOT NULL`, [customerId]);
    if (check.length === 0) throw new Error('Khách hàng chưa bị xóa, không thể khôi phục.');

    try {
        await masterPool.query(
            `UPDATE \`${dbName}\`.customers SET deleted_at = NULL, deleted_by = NULL, updated_by = ? WHERE id = ?`,
            [executorName, customerId]
        );
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw customerDuplicateError(error);
        throw error;
    }
};

module.exports = { 
    createCustomer, 
    getCustomers, 
    getCustomerById,
    getCustomerOverview,
    updateCustomer, 
    deleteCustomer, 
    restoreCustomer,
    updatePasswordByPhone // Xuất thêm hàm mới
};