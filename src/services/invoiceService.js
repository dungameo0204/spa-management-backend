const { masterPool, getTenantDbName } = require('../config/database');
const { paginateQuery } = require('../utils/pagination');
const { recalculateTreatmentCommissions } = require('./commissionService');
const { normalizeInvoiceNote, appendInvoiceCustomerNote } = require('./customerNoteService');
const groups = require('./treatmentGroupService');
const treatmentUpdates = require('./invoiceTreatmentUpdateService');
const purchases = require('./treatmentPurchaseService');

const toNumber = (value, fieldName, { min = 0, integer = false } = {}) => {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue < min || (integer && !Number.isInteger(numberValue))) {
        throw new Error(`${fieldName} không hợp lệ.`);
    }
    return numberValue;
};

const getWalletUsedFromInvoice = (invoice) => {
    if (invoice.wallet_used !== undefined && invoice.wallet_used !== null) {
        return Number(invoice.wallet_used);
    }
    const match = invoice.payment_method ? invoice.payment_method.match(/\[WALLET:([0-9]+(?:\.[0-9]+)?)\]/) : null;
    return match ? Number(match[1]) : 0;
};

const calculateDebtAmount = (totalAmount, paidAmount, walletUsed) => {
    const paymentTotal = paidAmount + walletUsed;
    const epsilon = 0.000001;

    if (walletUsed > totalAmount + epsilon) {
        throw new Error('Số tiền dùng ví không được vượt quá tổng tiền hóa đơn.');
    }
    if (paymentTotal > totalAmount + epsilon) {
        throw new Error('Tổng tiền dùng ví và tiền khách trả không được vượt quá tổng tiền hóa đơn.');
    }

    return Math.max(totalAmount - paymentTotal, 0);
};

const ensureInvoiceHasNoDebtPayments = async (connection, dbName, invoiceId, action) => {
    const [debtPayments] = await connection.query(
        `SELECT id FROM \`${dbName}\`.debt_payments WHERE invoice_id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
        [invoiceId]
    );
    if (debtPayments.length > 0) {
        throw new Error(`Không thể ${action} hóa đơn đã có phiếu thu nợ.`);
    }
};

const validateConsultants = async (connection, dbName, consultants, itemFinalPrice, userRole, userBranchId, existingStaffIds = null) => {
    if (consultants === undefined || consultants === null) return [];
    if (!Array.isArray(consultants)) throw new Error('Danh sách nhân viên tư vấn không hợp lệ.');

    const normalizedRole = String(userRole).toUpperCase();
    const normalizedConsultants = [];
    let totalRevenueAmount = 0;
    for (const consultant of consultants) {
        const staffId = toNumber(consultant.staff_id, 'consultant.staff_id', { min: 1, integer: true });
        const revenueAmount = toNumber(consultant.revenue_amount ?? 0, 'consultant.revenue_amount', { min: 0 });
        const allowHistorical = Boolean(existingStaffIds && existingStaffIds.has(staffId));
        const [staffs] = await connection.query(
            allowHistorical
                ? `SELECT id, branch_id FROM \`${dbName}\`.staffs WHERE id = ?`
                : `SELECT id, branch_id FROM \`${dbName}\`.staffs WHERE id = ? AND deleted_at IS NULL`,
            [staffId]
        );
        if (staffs.length === 0) throw new Error(`Nhân viên tư vấn ID ${staffId} không tồn tại.`);
        if (!allowHistorical && normalizedRole === 'STAFF' && Number(staffs[0].branch_id) !== Number(userBranchId)) {
            throw new Error(`Nhân viên tư vấn ID ${staffId} không thuộc cơ sở lập hóa đơn.`);
        }

        totalRevenueAmount += revenueAmount;
        normalizedConsultants.push({
            staff_id: staffId,
            revenue_amount: revenueAmount,
            role_type: consultant.role_type || null
        });
    }

    if (totalRevenueAmount > Number(itemFinalPrice) + 0.000001) {
        throw new Error('Tổng doanh số tư vấn không được vượt quá thành tiền của sản phẩm/dịch vụ.');
    }

    return normalizedConsultants;
};

const adjustInventory = async (connection, dbName, branchId, productId, quantityDelta, executorName) => {
    await connection.query(
        `INSERT INTO \`${dbName}\`.inventory (branch_id, product_id, quantity, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
             quantity = quantity + VALUES(quantity),
             updated_at = NOW(),
             updated_by = VALUES(updated_by)`,
        [branchId, productId, quantityDelta, executorName, executorName]
    );
};

const deductInventoryNoNegative = async (connection, dbName, branchId, productId, productName, quantityToDeduct, executorName, existingNegativeFloor = null) => {
    const [rows] = await connection.query(
        `SELECT quantity FROM \`${dbName}\`.inventory WHERE branch_id = ? AND product_id = ? FOR UPDATE`,
        [branchId, productId]
    );
    const currentQty = rows.length ? Number(rows[0].quantity || 0) : 0;
    const nextQty = currentQty - Number(quantityToDeduct);
    if (nextQty < 0 && !(existingNegativeFloor !== null && nextQty >= existingNegativeFloor)) {
        throw new Error(`Sản phẩm "${productName}" chỉ còn ${currentQty} trong kho, không đủ để bán ${quantityToDeduct}.`);
    }
    await adjustInventory(connection, dbName, branchId, productId, -Number(quantityToDeduct), executorName);
};

const treatmentDetails = item => {
    if (item.is_product !== 0 && item.is_treatment_combo !== 1) return;

    const isCombo = item.is_treatment_combo === 1;
    const totalSessions = isCombo ? Number(item.default_sessions) * item.quantity : 1;
    if (totalSessions <= 0) return;

    const unit = String(item.unit ?? '').trim();
    const note = isCombo ? null : `${item.quantity}${unit ? ` ${unit}` : ''}`;
    return { totalSessions, note };
};

const createInvoiceTreatment = async (connection, dbName, customerId, invoiceId, invoiceItemId, item, executorName, createdAt) => {
    if (item.treatmentConfig) {
        if (!item.treatmentConfig.children?.length) {
            const current = await purchases.findMergeable(connection, dbName, customerId, item.product_id);
            if (current) return purchases.merge(connection, dbName, current, item.treatmentConfig.total_sessions, executorName, { invoiceId, invoiceItemId });
        }
        const result = await groups.create(connection, dbName, {
            customerId, productId: item.product_id, invoiceId, invoiceItemId,
            basePrice: item.snapshot_price, quantity: item.quantity, createdAt
        }, item.treatmentConfig, executorName);
        await purchases.insert(connection, dbName, { treatmentId: result.treatmentId, invoiceId, invoiceItemId,
            totalSessions: item.treatmentConfig.total_sessions, actor: executorName });
        for (const child of result.children) await purchases.insert(connection, dbName, { treatmentId: child.id, invoiceId, invoiceItemId,
            totalSessions: child.total_sessions, actor: executorName });
        item.createdChildren = result.children;
        return result.treatmentId;
    }
    const details = treatmentDetails(item);
    if (!details) return null;
    const { totalSessions, note } = details;
    const current = await purchases.findMergeable(connection, dbName, customerId, item.product_id);
    if (current) return purchases.merge(connection, dbName, current, totalSessions, executorName, { invoiceId, invoiceItemId });
    const [result] = await connection.query(
        `INSERT INTO \`${dbName}\`.treatments (customer_id, product_id, invoice_id, invoice_item_id, total_sessions, remaining_sessions, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()))`,
        [customerId, item.product_id, invoiceId, invoiceItemId, totalSessions, totalSessions, note, executorName, createdAt ?? null]
    );
    await purchases.insert(connection, dbName, { treatmentId: result.insertId, invoiceId, invoiceItemId, totalSessions, actor: executorName });
    return result.insertId;
};

const createInvoice = async (tenantId, invoiceData, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();

    try {
        let { customer_id, branch_id, discount_percent = 0, discount_amount = 0, paid_amount = 0, wallet_used, payment_method, note, invoice_date, items } = invoiceData;
        note = normalizeInvoiceNote(note);

        // 1. Cơ sở lập hóa đơn (STAFF mặc định theo cơ sở trong token nhưng có thể chọn cơ sở khác)
        if (!branch_id && String(userRole).toUpperCase() !== 'MANAGER') branch_id = userBranchId;
        if (!branch_id) throw new Error('Bắt buộc phải truyền branch_id để chọn cơ sở.');

        const branchId = toNumber(branch_id, 'branch_id', { min: 1, integer: true });
        const customerId = toNumber(customer_id, 'customer_id', { min: 1, integer: true });
        const walletUsed = toNumber(wallet_used ?? 0, 'wallet_used', { min: 0 });

        if (!Array.isArray(items) || items.length === 0) throw new Error('Hóa đơn phải có ít nhất một sản phẩm/dịch vụ.');

        await connection.beginTransaction();

        // Kiểm tra Khách hàng & Số dư ví
        const [customers] = await connection.query(`SELECT id, wallet_balance FROM \`${dbName}\`.customers WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [customerId]);
        if (customers.length === 0) throw new Error('Khách hàng không tồn tại.');
        
        // 2. Tính tiền Items
        let grossAmount = 0;
        const normalizedItems = [];

        for (const [requestIndex, item] of items.entries()) {
            const productId = toNumber(item.product_id, 'product_id', { min: 1, integer: true });
            const quantity = toNumber(item.quantity, 'quantity', { min: 1, integer: true });
            const itemDiscountPercent = toNumber(item.discount_percent ?? 0, 'discount_percent');
            const itemDiscountAmount = toNumber(item.discount_amount ?? 0, 'discount_amount');

            const [products] = await connection.query(`SELECT name, price, unit, is_product, is_treatment_combo, default_sessions FROM \`${dbName}\`.products WHERE id = ? AND deleted_at IS NULL`, [productId]);
            if (products.length === 0) throw new Error(`Sản phẩm/Dịch vụ ID ${productId} không tồn tại.`);
            const product = products[0];
            const treatmentConfig = item.treatment === undefined ? undefined : await groups.prepare(connection, dbName, productId, item.treatment, quantity);
            const unitPrice = item.unit_price !== undefined
                ? toNumber(item.unit_price, 'unit_price')
                : item.price !== undefined
                    ? toNumber(item.price, 'price')
                    : Number(product.price);

            const itemGross = quantity * unitPrice;
            const itemFinalPrice = itemGross - (itemGross * itemDiscountPercent / 100) - itemDiscountAmount;
            if (itemFinalPrice < 0) throw new Error(`Chiết khấu của '${product.name}' vượt quá thành tiền.`);
            const consultants = await validateConsultants(connection, dbName, item.consultants, itemFinalPrice, userRole, branchId);

            grossAmount += itemFinalPrice;

            normalizedItems.push({
                requestIndex,
                treatmentConfig,
                product_id: productId, snapshot_name: product.name, snapshot_price: unitPrice, quantity,
                unit: product.unit, is_product: product.is_product, is_treatment_combo: product.is_treatment_combo, default_sessions: product.default_sessions,
                discount_percent: itemDiscountPercent, discount_amount: itemDiscountAmount, final_price: itemFinalPrice, consultants
            });
        }

        // Tính tổng tiền Header
        const invDiscountPercent = toNumber(discount_percent, 'discount_percent');
        const invDiscountAmount = toNumber(discount_amount, 'discount_amount');
        const totalAmount = grossAmount - (grossAmount * invDiscountPercent / 100) - invDiscountAmount;
        if (totalAmount < 0) throw new Error('Chiết khấu tổng vượt quá giá trị hóa đơn.');

        const paid = toNumber(paid_amount, 'paid_amount', { min: 0 });
        const debtAmount = calculateDebtAmount(totalAmount, paid, walletUsed);
        const customerWallet = Number(customers[0].wallet_balance);
        if (walletUsed > 0 && customerWallet < walletUsed) {
            throw new Error(`Số dư ví (${customerWallet.toLocaleString()}đ) không đủ để trích ${walletUsed.toLocaleString()}đ. Vui lòng thanh toán phần còn thiếu bằng hình thức khác.`);
        }

        const finalPaymentMethod = payment_method || 'Tiền mặt';

        // 3. Insert Database
        const [invResult] = await connection.query(
            `INSERT INTO \`${dbName}\`.invoices (customer_id, branch_id, total_amount, discount_percent, discount_amount, paid_amount, wallet_used, debt_amount, payment_method, note, invoice_date, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?)`,
            [customerId, branchId, totalAmount, invDiscountPercent, invDiscountAmount, paid, walletUsed, debtAmount, finalPaymentMethod, note || null, invoice_date || null, executorName]
        );
        const invoiceId = invResult.insertId;
        const [[createdInvoice]] = await connection.query(`SELECT DATE_FORMAT(invoice_date, '%Y-%m-%d %H:%i:%s') AS invoice_date FROM \`${dbName}\`.invoices WHERE id=?`, [invoiceId]);
        const invoiceDate = createdInvoice.invoice_date;
        const itemMappings = [];

        for (const item of normalizedItems) {
            const [itemResult] = await connection.query(
                `INSERT INTO \`${dbName}\`.invoice_items (invoice_id, product_id, snapshot_name, snapshot_price, quantity, discount_percent, discount_amount, final_price, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [invoiceId, item.product_id, item.snapshot_name, item.snapshot_price, item.quantity, item.discount_percent, item.discount_amount, item.final_price, executorName]
            );
            const invoiceItemId = itemResult.insertId;

            if (item.consultants && item.consultants.length > 0) {
                for (const consultant of item.consultants) {
                    await connection.query(
                        `INSERT INTO \`${dbName}\`.invoice_item_consultants (invoice_item_id, staff_id, revenue_amount, role_type, created_by) VALUES (?, ?, ?, ?, ?)`,
                        [invoiceItemId, consultant.staff_id, consultant.revenue_amount, consultant.role_type, executorName]
                    );
                }
            }

            const treatmentId = await createInvoiceTreatment(connection, dbName, customerId, invoiceId, invoiceItemId, item, executorName, invoiceDate);
            let treatmentMapping = { treatment_id: treatmentId, parent_treatment_id: null, root_treatment_id: treatmentId };
            if (treatmentId !== null) {
                const [cards] = await connection.query(`SELECT id,parent_treatment_id FROM \`${dbName}\`.treatments WHERE id=? AND deleted_at IS NULL`, [treatmentId]);
                if (!cards.length) throw new Error('Không thể xác định thẻ liệu trình vừa tạo hoặc nối.');
                const card = cards[0];
                treatmentMapping = { treatment_id: Number(card.id), parent_treatment_id: card.parent_treatment_id == null ? null : Number(card.parent_treatment_id),
                    root_treatment_id: card.parent_treatment_id == null ? Number(card.id) : Number(card.parent_treatment_id) };
            }
            itemMappings.push({ request_index: item.requestIndex, invoice_item_id: invoiceItemId, ...treatmentMapping,
                ...(item.createdChildren ? { children: item.createdChildren } : {}) });

            if (item.is_product === 1) {
                await deductInventoryNoNegative(connection, dbName, branchId, item.product_id, item.snapshot_name, item.quantity, executorName);
            }
        }

        // 4. Trừ Ví và Tăng Công nợ
        if (debtAmount > 0 || walletUsed > 0) {
            await connection.query(
                `UPDATE \`${dbName}\`.customers SET total_debt = total_debt + ?, wallet_balance = wallet_balance - ?, updated_by = ? WHERE id = ?`,
                [debtAmount, walletUsed, executorName, customerId]
            );
        }

        if (note) {
            await appendInvoiceCustomerNote(connection, dbName, customerId, invoiceId, 'Tạo', note, executorName);
        }
        await connection.commit();
        return { invoiceId, invoiceDate, totalAmount, debtAmount, walletUsed, itemMappings };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

// Avoid selecting i.* alongside a formatted invoice_date: pagination wraps this
// SELECT in a derived table, where MySQL rejects duplicate column names.
const invoiceHeaderColumns = `i.id, i.customer_id, i.branch_id, i.total_amount,
               i.discount_percent, i.discount_amount, i.paid_amount, i.wallet_used,
               i.debt_amount, i.payment_method, i.note,
               DATE_FORMAT(i.invoice_date, '%Y-%m-%d %H:%i:%s') AS invoice_date,
               i.created_at, i.updated_at, i.deleted_at, i.created_by, i.updated_by, i.deleted_by`;

const getInvoices = async (tenantId, filters, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const paidDebtExpr = `(SELECT COALESCE(SUM(dp.amount), 0) FROM \`${dbName}\`.debt_payments dp WHERE dp.invoice_id = i.id AND dp.deleted_at IS NULL)`;
    const remainingDebtExpr = `GREATEST(0, i.debt_amount - ${paidDebtExpr})`;
    const codStatus = String(filters.codStatus || '').trim().toLowerCase();
    const deletedClause = codStatus === 'cancelled'
        ? "i.deleted_at IS NOT NULL AND UPPER(TRIM(COALESCE(i.payment_method, ''))) = 'COD'"
        : 'i.deleted_at IS NULL';
    let query = `
        SELECT ${invoiceHeaderColumns},
               b.name AS branch_name, b.address AS branch_address, c.fullname AS customer_name, c.phone_number,
               ${paidDebtExpr} AS paid_debt_amount,
               ${remainingDebtExpr} AS remaining_debt
        FROM \`${dbName}\`.invoices i
        INNER JOIN \`${dbName}\`.branches b ON i.branch_id = b.id
        INNER JOIN \`${dbName}\`.customers c ON i.customer_id = c.id
        WHERE ${deletedClause}
    `;
    const params = [];

    if (codStatus === 'pending') {
        query += ` AND UPPER(TRIM(COALESCE(i.payment_method, ''))) = 'COD' AND ${remainingDebtExpr} > 0`;
    }

    if (filters.branchId !== undefined && filters.branchId !== '') {
        query += ' AND i.branch_id = ?'; params.push(toNumber(filters.branchId, 'branchId', { min: 1, integer: true }));
    }

    if (filters.customerId !== undefined) {
        query += ' AND i.customer_id = ?'; params.push(toNumber(filters.customerId, 'customerId', { min: 1, integer: true }));
    }

    if (filters.searchKeyword) {
        query += ' AND (c.fullname LIKE ? OR c.phone_number LIKE ?)';
        params.push(`%${filters.searchKeyword}%`, `%${filters.searchKeyword}%`);
    }
    if (filters.startDate) { query += ' AND DATE(i.invoice_date) >= ?'; params.push(filters.startDate); }
    if (filters.endDate) { query += ' AND DATE(i.invoice_date) <= ?'; params.push(filters.endDate); }
    
    if (filters.minAmount !== undefined) { query += ' AND i.total_amount >= ?'; params.push(toNumber(filters.minAmount, 'minAmount', { min: 0 })); }
    if (filters.maxAmount !== undefined) { query += ' AND i.total_amount <= ?'; params.push(toNumber(filters.maxAmount, 'maxAmount', { min: 0 })); }

    if (filters.hasDebt !== undefined && filters.hasDebt !== '') {
        const hasDebt = String(filters.hasDebt).trim().toLowerCase();
        if (['true', '1'].includes(hasDebt)) {
            query += ' AND i.debt_amount > 0';
        } else if (['false', '0'].includes(hasDebt)) {
            query += ' AND i.debt_amount = 0';
        } else {
            throw new Error('hasDebt chỉ nhận true/false hoặc 1/0.');
        }
    }
    
    if (filters.productName) {
        query += ` AND EXISTS (SELECT 1 FROM \`${dbName}\`.invoice_items ii WHERE ii.invoice_id = i.id AND ii.snapshot_name LIKE ? AND ii.deleted_at IS NULL)`;
        params.push(`%${filters.productName}%`);
    }

    const result = await paginateQuery(masterPool, query, params, 'i.invoice_date DESC, i.created_at DESC, i.id DESC', filters);
    
    const invoiceIds = result.data.map(row => row.id);
    const consultantsByInvoice = new Map();
    if (invoiceIds.length > 0) {
        const [consultantRows] = await masterPool.query(
            `SELECT ii.invoice_id, s.fullname AS staff_name, ic.revenue_amount, ii.snapshot_name AS product_name
             FROM \`${dbName}\`.invoice_item_consultants ic
             INNER JOIN \`${dbName}\`.invoice_items ii ON ii.id = ic.invoice_item_id
             LEFT JOIN \`${dbName}\`.staffs s ON s.id = ic.staff_id
             WHERE ii.invoice_id IN (?) AND ic.deleted_at IS NULL AND ii.deleted_at IS NULL
             ORDER BY ii.id ASC, ic.id ASC`,
            [invoiceIds]
        );
        for (const c of consultantRows) {
            const list = consultantsByInvoice.get(c.invoice_id) || [];
            list.push({ staff_name: c.staff_name || 'NV', revenue_amount: Number(c.revenue_amount || 0), product_name: c.product_name || '' });
            consultantsByInvoice.set(c.invoice_id, list);
        }
    }

    // Tương thích dữ liệu cũ từng lưu wallet vào payment_method.
    result.data = result.data.map(row => ({
        ...row,
        payment_method: row.payment_method ? row.payment_method.replace(/\s*\[WALLET:\d+\]/, '') : '',
        consultants: consultantsByInvoice.get(row.id) || []
    }));
    return result;
};

const getInvoiceDetail = async (tenantId, invoiceId, userRole, userBranchId, includeDeleted = false) => {
    const dbName = await getTenantDbName(tenantId);
    const paidDebtExpr = `(SELECT COALESCE(SUM(dp.amount), 0) FROM \`${dbName}\`.debt_payments dp WHERE dp.invoice_id = i.id AND dp.deleted_at IS NULL)`;
    let query = `
        SELECT ${invoiceHeaderColumns},
               b.name AS branch_name, b.address AS branch_address, c.fullname AS customer_name, c.phone_number,
               ${paidDebtExpr} AS paid_debt_amount,
               GREATEST(0, i.debt_amount - ${paidDebtExpr}) AS remaining_debt
        FROM \`${dbName}\`.invoices i
        INNER JOIN \`${dbName}\`.branches b ON i.branch_id = b.id
        INNER JOIN \`${dbName}\`.customers c ON i.customer_id = c.id
        WHERE i.id = ? ${includeDeleted ? '' : 'AND i.deleted_at IS NULL'}
    `;
    const params = [invoiceId];

    const [headers] = await masterPool.query(query, params);
    if (headers.length === 0) throw new Error('Hóa đơn không tồn tại hoặc đã bị xóa.');
    const invoice = headers[0];
    invoice.payment_method = invoice.payment_method ? invoice.payment_method.replace(/\s*\[WALLET:\d+\]/, '') : '';

    const [items] = await masterPool.query(`SELECT * FROM \`${dbName}\`.invoice_items WHERE invoice_id = ? ${invoice.deleted_at ? '' : 'AND deleted_at IS NULL'}`, [invoiceId]);

    if (items.length > 0) {
        const itemIds = items.map(item => item.id);
        const [consultants] = await masterPool.query(
            `SELECT c.*, s.fullname AS staff_name FROM \`${dbName}\`.invoice_item_consultants c LEFT JOIN \`${dbName}\`.staffs s ON c.staff_id = s.id WHERE c.invoice_item_id IN (?) AND c.deleted_at IS NULL`, [itemIds]
        );
        items.forEach(item => { item.consultants = consultants.filter(c => c.invoice_item_id === item.id); });
    }

    const [allCards] = await masterPool.query(`SELECT DISTINCT t.*,p.name AS product_name FROM \`${dbName}\`.treatment_purchases tp
        JOIN \`${dbName}\`.treatments t ON t.id=tp.treatment_id
        JOIN \`${dbName}\`.products p ON p.id=t.product_id
        WHERE tp.invoice_id=? AND tp.deleted_at IS NULL AND t.deleted_at IS NULL ORDER BY t.id`, [invoiceId]);
    const cardIds = new Set(allCards.map(card => Number(card.id)));
    const topLevelCards = allCards.filter(card => card.parent_treatment_id == null || !cardIds.has(Number(card.parent_treatment_id)));
    const roots = await groups.attach(masterPool, dbName, topLevelCards);
    const [links] = items.length ? await masterPool.query(`SELECT treatment_id,invoice_item_id,total_sessions FROM \`${dbName}\`.treatment_purchases
        WHERE invoice_item_id IN (?) AND deleted_at IS NULL`, [items.map(item => item.id)]) : [[]];
    for (const item of items) {
        const purchase = links.find(link => Number(link.invoice_item_id) === Number(item.id));
        const card = purchase && roots.find(root => Number(root.id) === Number(purchase.treatment_id));
        // A merged card's total_sessions is the aggregate entitlement. The invoice edit form must
        // use this invoice item's ledger contribution instead.
        item.treatment = card ? { ...card, purchased_total_sessions: purchase.total_sessions } : null;
    }
    invoice.items = items;
    return invoice;
};

const updateInvoice = async (tenantId, invoiceId, updateData, executorName, userRole, userBranchId) => {
    if (!Array.isArray(updateData.items) || updateData.items.length === 0) throw new Error('items phải là mảng không rỗng.');
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();

    try {
        await connection.beginTransaction();

        const [headers] = await connection.query(`SELECT * FROM \`${dbName}\`.invoices WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [invoiceId]);
        if (headers.length === 0) throw new Error('Hóa đơn không tồn tại hoặc đã bị xóa.');
        
        const oldInvoice = headers[0];
        const oldNote = normalizeInvoiceNote(oldInvoice.note);
        const newNote = updateData.note === undefined ? oldNote : normalizeInvoiceNote(updateData.note);
        await ensureInvoiceHasNoDebtPayments(connection, dbName, invoiceId, 'sửa');
        const [oldTreatments] = await connection.query(
            `SELECT t.*,product.name AS product_name,tp.invoice_item_id AS purchase_invoice_item_id,tp.total_sessions AS purchase_total_sessions FROM \`${dbName}\`.treatment_purchases tp JOIN \`${dbName}\`.treatments t ON t.id=tp.treatment_id
             LEFT JOIN \`${dbName}\`.products product ON product.id=t.product_id
             WHERE tp.invoice_id = ? AND tp.deleted_at IS NULL AND t.deleted_at IS NULL ORDER BY t.id FOR UPDATE`,
            [invoiceId]
        );

        const oldWalletUsed = getWalletUsedFromInvoice(oldInvoice);

        // 1. Hoàn trả Công nợ & Ví cho KH cũ
        if (oldInvoice.debt_amount > 0 || oldWalletUsed > 0) {
            await connection.query(
                `UPDATE \`${dbName}\`.customers SET total_debt = total_debt - ?, wallet_balance = wallet_balance + ?, updated_by = ? WHERE id = ?`,
                [oldInvoice.debt_amount, oldWalletUsed, executorName, oldInvoice.customer_id]
            );
        }

        // Thẻ liệu trình được đối chiếu sau khi chuẩn hóa items mới. Dòng bán được giữ lại
        // phải giữ nguyên id: liên kết treatment/commission phụ thuộc vào identity này.
        const [oldItems] = await connection.query(`SELECT id, product_id, quantity FROM \`${dbName}\`.invoice_items WHERE invoice_id = ? AND deleted_at IS NULL ORDER BY id`, [invoiceId]);
        for (const card of oldTreatments) {
            if (card.purchase_invoice_item_id == null && card.invoice_item_id == null && oldItems.filter(i => Number(i.product_id) === Number(card.product_id)).length > 1) {
                throw new Error('Thẻ cũ có nhiều dòng bán cùng dịch vụ; cần đối soát invoice_item_id trước khi sửa hóa đơn.');
            }
        }
        const preEditNegativeFloors = new Map();
        if (oldItems.length > 0) {
            for (const item of oldItems) {
                const [products] = await connection.query(`SELECT is_product FROM \`${dbName}\`.products WHERE id = ?`, [item.product_id]);
                if (products.length > 0 && products[0].is_product === 1) {
                    const key = `${oldInvoice.branch_id}:${item.product_id}`;
                    if (!preEditNegativeFloors.has(key)) {
                        const [invRows] = await connection.query(
                            `SELECT quantity FROM \`${dbName}\`.inventory WHERE branch_id = ? AND product_id = ? FOR UPDATE`,
                            [oldInvoice.branch_id, item.product_id]
                        );
                        const qty = invRows.length ? Number(invRows[0].quantity || 0) : 0;
                        if (qty < 0) preEditNegativeFloors.set(key, qty);
                    }
                    await adjustInventory(connection, dbName, oldInvoice.branch_id, item.product_id, item.quantity, executorName);
                }
            }
        }

        // 2. Tính toán Hóa đơn mới
        const newCustomerId = updateData.customer_id ? toNumber(updateData.customer_id, 'customer_id', { min: 1, integer: true }) : oldInvoice.customer_id;
        const newBranchId = updateData.branch_id !== undefined && updateData.branch_id !== null && updateData.branch_id !== ''
            ? toNumber(updateData.branch_id, 'branch_id', { min: 1, integer: true })
            : Number(oldInvoice.branch_id);
        if (newBranchId !== Number(oldInvoice.branch_id)) {
            const [branches] = await connection.query(`SELECT id FROM \`${dbName}\`.branches WHERE id = ? AND deleted_at IS NULL`, [newBranchId]);
            if (branches.length === 0) throw new Error('Chi nhánh mới không tồn tại hoặc đã bị xóa.');
        }
        const [newCustomers] = await connection.query(`SELECT id, wallet_balance FROM \`${dbName}\`.customers WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [newCustomerId]);
        if (newCustomers.length === 0) throw new Error('Khách hàng mới không tồn tại.');
        
        const newWalletUsed = updateData.wallet_used !== undefined ? toNumber(updateData.wallet_used, 'wallet_used', { min: 0 }) : oldWalletUsed;

        const hasConsultants = updateData.items.some(item => Array.isArray(item.consultants) && item.consultants.length > 0);
        const existingConsultantStaffIds = new Set();
        if (hasConsultants && oldItems.length > 0) {
            const [oldConsultants] = await connection.query(
                `SELECT DISTINCT staff_id FROM \`${dbName}\`.invoice_item_consultants WHERE invoice_item_id IN (?) AND deleted_at IS NULL`,
                [oldItems.map(i => i.id)]
            );
            for (const row of oldConsultants) existingConsultantStaffIds.add(Number(row.staff_id));
        }

        let grossAmount = 0;
        const normalizedItems = [];
        for (const item of updateData.items) {
            const productId = toNumber(item.product_id, 'product_id', { min: 1, integer: true });
            const quantity = toNumber(item.quantity, 'quantity', { min: 1, integer: true });
            const [products] = await connection.query(`SELECT name, price, unit, is_product, is_treatment_combo, default_sessions FROM \`${dbName}\`.products WHERE id = ?`, [productId]);
            if (products.length === 0) throw new Error(`Sản phẩm/Dịch vụ ID ${productId} không tồn tại.`);
            const unitPrice = item.unit_price !== undefined
                ? toNumber(item.unit_price, 'unit_price')
                : item.price !== undefined
                    ? toNumber(item.price, 'price')
                    : Number(products[0].price);
            const itemDiscountPercent = toNumber(item.discount_percent ?? 0, 'discount_percent');
            const itemDiscountAmount = toNumber(item.discount_amount ?? 0, 'discount_amount');
            const itemGross = quantity * unitPrice;
            const itemFinalPrice = itemGross - (itemGross * itemDiscountPercent / 100) - itemDiscountAmount;
            if (itemFinalPrice < 0) throw new Error(`Chiết khấu của '${products[0].name}' vượt quá thành tiền.`);
            const consultants = await validateConsultants(connection, dbName, item.consultants, itemFinalPrice, userRole, newBranchId, existingConsultantStaffIds);
            grossAmount += itemFinalPrice;

            normalizedItems.push({
                product_id: productId, snapshot_name: products[0].name, snapshot_price: unitPrice, quantity,
                previous_invoice_item_id: item.invoice_item_id === undefined ? null : toNumber(item.invoice_item_id, 'invoice_item_id', { min: 1, integer: true }),
                unit: products[0].unit, is_product: products[0].is_product, is_treatment_combo: products[0].is_treatment_combo, default_sessions: products[0].default_sessions,
                discount_percent: itemDiscountPercent, discount_amount: itemDiscountAmount, final_price: itemFinalPrice, consultants,
                requestedTreatment: item.treatment
            });
        }

        // Ghép thẻ theo dòng gốc khi có liên kết; legacy chỉ ghép theo thứ tự nếu không mơ hồ.
        // Chỉ bỏ qua thẻ con thuộc nhóm do chính hóa đơn này tạo (thẻ cha cũng có trong oldTreatments).
        // Nếu hóa đơn chỉ mua lẻ và gộp vào thẻ con của hóa đơn khác, thẻ đó phải được đối chiếu bình thường.
        const oldTreatmentIds = new Set(oldTreatments.map(card => Number(card.id)));
        const isInvoiceGroupChild = card => card.parent_treatment_id != null && oldTreatmentIds.has(Number(card.parent_treatment_id));
        const purchaseSessionsOf = card => (Object.hasOwn(card, 'purchase_total_sessions') ? card.purchase_total_sessions : card.total_sessions);
        const availableTreatments = new Map();
        for (const treatment of oldTreatments) {
            if (isInvoiceGroupChild(treatment)) continue;
            const cards = availableTreatments.get(Number(treatment.product_id)) || [];
            cards.push(treatment);
            availableTreatments.set(Number(treatment.product_id), cards);
        }
        const availableItems = new Map();
        const claimedItems = new Set();
        for (const oldItem of oldItems) {
            const ids = availableItems.get(Number(oldItem.product_id)) || [];
            ids.push(oldItem.id);
            availableItems.set(Number(oldItem.product_id), ids);
        }
        const retainedTreatmentIds = new Set();
        const treatmentChanges = [];
        for (const item of normalizedItems) {
            if (item.previous_invoice_item_id != null) {
                const previous = oldItems.find(i => Number(i.id) === item.previous_invoice_item_id);
                if (!previous || Number(previous.product_id) !== item.product_id || claimedItems.has(previous.id)) {
                    throw new Error('invoice_item_id không thuộc hóa đơn, không đúng dịch vụ hoặc bị trùng.');
                }
                claimedItems.add(previous.id);
            }
        }
        if (oldItems.some(oldItem => oldItems.filter(i => Number(i.product_id) === Number(oldItem.product_id)).length > 1 &&
            normalizedItems.some(item => item.product_id === Number(oldItem.product_id) && item.previous_invoice_item_id == null))) {
            throw new Error('Nhiều dòng cùng dịch vụ: cần gửi invoice_item_id cho mỗi dòng cũ để giữ đúng thẻ.');
        }
        for (const item of normalizedItems) {
            const existingSpecial = oldTreatments.some(card => !isInvoiceGroupChild(card) && Number(card.product_id) === item.product_id &&
                (purchaseSessionsOf(card) === null || card.closed_at || oldTreatments.some(child => Number(child.parent_treatment_id) === Number(card.id))));
            const details = item.requestedTreatment !== undefined ? { totalSessions: groups.normalizeConfig(item.requestedTreatment).total_sessions, note: null } :
                treatmentDetails(item) || (existingSpecial ? { totalSessions: null, note: null } : undefined);
            if (!details) continue;
            const candidates = availableTreatments.get(item.product_id) || [];
            const ids = availableItems.get(item.product_id) || [];
            const oldItemId = item.previous_invoice_item_id ?? ids.find(id => !claimedItems.has(id));
            if (oldItemId != null) {
                item.previous_invoice_item_id = oldItemId;
                claimedItems.add(oldItemId);
            }
            const index = candidates.findIndex(card => Number(card.purchase_invoice_item_id ?? card.invoice_item_id) === Number(oldItemId) && (card.purchase_invoice_item_id ?? card.invoice_item_id) != null);
            const oldTreatment = index >= 0 ? candidates.splice(index, 1)[0] :
                (candidates.some(card => (card.purchase_invoice_item_id ?? card.invoice_item_id) != null) ? undefined : candidates.shift());
            if (!oldTreatment) {
                if (item.requestedTreatment !== undefined) item.treatmentConfig = await groups.prepare(connection, dbName, item.product_id, item.requestedTreatment, item.quantity);
                treatmentChanges.push({ item });
                continue;
            }
            const purchaseSessions = purchaseSessionsOf(oldTreatment);
            const specialized = item.requestedTreatment !== undefined || purchaseSessions === null || oldTreatment.closed_at ||
                oldTreatments.some(card => Number(card.parent_treatment_id) === Number(oldTreatment.id)) ||
                (item.is_treatment_combo !== 1 && item.quantity === 1);
            if (specialized) {
                const quantityConfig = item.requestedTreatment === undefined
                    ? { total_sessions: purchaseSessions, children: oldTreatments.filter(card => Number(card.parent_treatment_id) === Number(oldTreatment.id)) }
                    : groups.normalizeConfig(item.requestedTreatment);
                groups.validateInvoiceQuantity(quantityConfig, item.quantity);
                const ids = await treatmentUpdates.reconcileGroup(connection, dbName, oldTreatment, oldTreatments,
                    item.requestedTreatment, newCustomerId, executorName, { invoiceId, invoiceItemId: oldItemId });
                for (const id of ids) retainedTreatmentIds.add(id);
                treatmentChanges.push({ item, oldTreatment, oldItemId, groupIds: ids });
                continue;
            }
            if (Number(oldTreatment.customer_id) !== Number(newCustomerId)) {
                const isSharedOrForeign = oldTreatment.parent_treatment_id != null ||
                    (oldTreatment.invoice_id != null && Number(oldTreatment.invoice_id) !== Number(invoiceId)) ||
                    (await purchases.activePurchaseCount(connection, dbName, oldTreatment.id)) > 1;
                if (isSharedOrForeign) {
                    throw new Error('Không thể chuyển khách hàng cho hóa đơn có liệu trình đang gộp chung với thẻ khác.');
                }
                const usedSessions = await purchases.usedSessions(connection, dbName, oldTreatment);
                if (usedSessions > 0) {
                    throw new Error('Không thể chuyển liệu trình đã sử dụng sang khách hàng khác.');
                }
            }
            retainedTreatmentIds.add(oldTreatment.id);
            treatmentChanges.push({ item, details, oldTreatment, oldItemId });
        }
        // Legacy callers that omit invoice_item_id remain supported only for an unambiguous
        // remaining line of the same product. The client always sends the ID when editing.
        for (const item of normalizedItems) {
            if (item.previous_invoice_item_id != null) continue;
            const candidates = (availableItems.get(item.product_id) || []).filter(id => !claimedItems.has(id));
            if (candidates.length === 1) {
                item.previous_invoice_item_id = candidates[0];
                claimedItems.add(candidates[0]);
            }
        }
        for (const change of treatmentChanges) {
            if (change.groupIds) continue;
            if (!change.oldTreatment) continue;
            await purchases.replaceInvoiceItemContribution(connection, dbName, change.oldTreatment, invoiceId,
                change.oldItemId, change.details.totalSessions, executorName);
            const ownsCard = change.oldTreatment.parent_treatment_id == null &&
                (change.oldTreatment.invoice_id == null || Number(change.oldTreatment.invoice_id) === Number(invoiceId));
            if (ownsCard) {
                await connection.query(`UPDATE \`${dbName}\`.treatments SET customer_id=?,note=?,updated_by=?
                    WHERE id=? AND deleted_at IS NULL`, [newCustomerId, change.details.note, executorName, change.oldTreatment.id]);
            }
        }

        const invDiscountPercent = updateData.discount_percent !== undefined ? toNumber(updateData.discount_percent, 'discount_percent') : oldInvoice.discount_percent;
        const invDiscountAmount = updateData.discount_amount !== undefined ? toNumber(updateData.discount_amount, 'discount_amount') : oldInvoice.discount_amount;
        const totalAmount = grossAmount - (grossAmount * invDiscountPercent / 100) - invDiscountAmount;
        if (totalAmount < 0) throw new Error('Chiết khấu tổng vượt quá giá trị hóa đơn.');
        const paid = updateData.paid_amount !== undefined ? toNumber(updateData.paid_amount, 'paid_amount', { min: 0 }) : oldInvoice.paid_amount;
        const debtAmount = calculateDebtAmount(totalAmount, paid, newWalletUsed);
        if (newWalletUsed > 0 && Number(newCustomers[0].wallet_balance) < newWalletUsed) {
            throw new Error(`Số dư ví không đủ để trích ${newWalletUsed.toLocaleString()}đ.`);
        }

        const basePaymentMethod = updateData.payment_method ? updateData.payment_method : (oldInvoice.payment_method ? oldInvoice.payment_method.replace(/\s*\[WALLET:[0-9]+(?:\.[0-9]+)?\]/, '') : 'Tiền mặt');

        // 3. Update retained lines in place; insert only genuinely new lines.
        await connection.query(
            `UPDATE \`${dbName}\`.invoices SET customer_id = ?, branch_id = ?, total_amount = ?, discount_percent = ?, discount_amount = ?, paid_amount = ?, wallet_used = ?, debt_amount = ?, payment_method = ?, note = ?, invoice_date = COALESCE(?, invoice_date), updated_by = ? WHERE id = ?`,
            [newCustomerId, newBranchId, totalAmount, invDiscountPercent, invDiscountAmount, paid, newWalletUsed, debtAmount, basePaymentMethod, newNote, updateData.invoice_date || null, executorName, invoiceId]
        );

        for (const item of normalizedItems) {
            let itemId = item.previous_invoice_item_id;
            if (itemId != null) {
                await connection.query(`UPDATE \`${dbName}\`.invoice_items SET snapshot_name=?,snapshot_price=?,quantity=?,discount_percent=?,discount_amount=?,final_price=?,updated_by=?
                    WHERE id=? AND invoice_id=? AND deleted_at IS NULL`,
                [item.snapshot_name, item.snapshot_price, item.quantity, item.discount_percent, item.discount_amount, item.final_price, executorName, itemId, invoiceId]);
                await connection.query(`UPDATE \`${dbName}\`.invoice_item_consultants SET deleted_at=NOW(),deleted_by=?
                    WHERE invoice_item_id=? AND deleted_at IS NULL`, [executorName, itemId]);
            } else {
                const [itemResult] = await connection.query(
                    `INSERT INTO \`${dbName}\`.invoice_items (invoice_id, product_id, snapshot_name, snapshot_price, quantity, discount_percent, discount_amount, final_price, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [invoiceId, item.product_id, item.snapshot_name, item.snapshot_price, item.quantity, item.discount_percent, item.discount_amount, item.final_price, executorName]
                );
                itemId = itemResult.insertId;
            }
            if (item.consultants.length > 0) {
                for (const c of item.consultants) await connection.query(`INSERT INTO \`${dbName}\`.invoice_item_consultants (invoice_item_id, staff_id, revenue_amount, role_type, created_by) VALUES (?, ?, ?, ?, ?)`, [itemId, c.staff_id, c.revenue_amount, c.role_type, executorName]);
            }
            // Chỉ tạo thẻ cho dòng mới; thẻ cũ giữ nguyên id, created_at và lịch sử.
            const change = treatmentChanges.find(c => c.item === item);
            if (change && !change.oldTreatment) {
                await createInvoiceTreatment(connection, dbName, newCustomerId, invoiceId, itemId, item, executorName, oldInvoice.created_at);
            } else if (change) {
                if (change.groupIds) {
                    await connection.query(`UPDATE \`${dbName}\`.treatment_purchases tp
                        JOIN \`${dbName}\`.treatments t ON t.id=tp.treatment_id
                        SET tp.invoice_item_id=?,tp.updated_by=?
                        WHERE tp.invoice_id=? AND tp.invoice_item_id=? AND tp.treatment_id IN (?) AND tp.deleted_at IS NULL`,
                    [itemId, executorName, invoiceId, change.oldItemId, change.groupIds]);
                    await connection.query(`UPDATE \`${dbName}\`.treatments SET invoice_item_id=?,commission_base_price=?,commission_quantity=? WHERE id IN (?) AND invoice_id=? AND deleted_at IS NULL`, [itemId, item.snapshot_price, item.quantity, change.groupIds, invoiceId]);
                } else {
                    await connection.query(`UPDATE \`${dbName}\`.treatment_purchases SET invoice_item_id=?,updated_by=? WHERE invoice_id=? AND invoice_item_id=? AND treatment_id=? AND deleted_at IS NULL`,
                        [itemId, executorName, invoiceId, change.oldItemId, change.oldTreatment.id]);
                    await connection.query(`UPDATE \`${dbName}\`.treatments SET invoice_item_id=? WHERE id=? AND invoice_id=? AND deleted_at IS NULL`, [itemId, change.oldTreatment.id, invoiceId]);
                }
                await recalculateTreatmentCommissions(connection, dbName, change.oldTreatment.id, executorName);
            }
            if (item.is_product === 1) {
                const floorKey = `${newBranchId}:${item.product_id}`;
                const floor = preEditNegativeFloors.has(floorKey) ? preEditNegativeFloors.get(floorKey) : null;
                await deductInventoryNoNegative(connection, dbName, newBranchId, item.product_id, item.snapshot_name, item.quantity, executorName, floor);
            }
        }
        const retainedOldItemIds = new Set(normalizedItems.filter(item => item.previous_invoice_item_id != null).map(item => Number(item.previous_invoice_item_id)));
        for (const oldItem of oldItems) {
            if (!retainedOldItemIds.has(Number(oldItem.id))) {
                await purchases.revokeInvoiceItem(connection, dbName, oldItem.id, executorName);
                await connection.query(`UPDATE \`${dbName}\`.invoice_item_consultants SET deleted_at=NOW(),deleted_by=?
                    WHERE invoice_item_id=? AND deleted_at IS NULL`, [executorName, oldItem.id]);
                await connection.query(`UPDATE \`${dbName}\`.invoice_items SET deleted_at=NOW(),deleted_by=?
                    WHERE id=? AND invoice_id=? AND deleted_at IS NULL`, [executorName, oldItem.id, invoiceId]);
            }
        }

        if (debtAmount > 0 || newWalletUsed > 0) {
            await connection.query(`UPDATE \`${dbName}\`.customers SET total_debt = total_debt + ?, wallet_balance = wallet_balance - ?, updated_by = ? WHERE id = ?`, [debtAmount, newWalletUsed, executorName, newCustomerId]);
        }

        const noteTime = new Date();
        if (Number(newCustomerId) !== Number(oldInvoice.customer_id)) {
            await appendInvoiceCustomerNote(connection, dbName, oldInvoice.customer_id, invoiceId,
                `Chuyển sang khách #${newCustomerId}`, null, executorName, noteTime);
            await appendInvoiceCustomerNote(connection, dbName, newCustomerId, invoiceId,
                `Chuyển từ khách #${oldInvoice.customer_id}`, newNote, executorName, noteTime);
        } else if (newNote !== oldNote) {
            await appendInvoiceCustomerNote(connection, dbName, newCustomerId, invoiceId,
                newNote ? 'Sửa ghi chú' : 'Đã xóa ghi chú', newNote, executorName, noteTime);
        }
        await connection.commit();
        return { message: 'Cập nhật hóa đơn thành công', totalAmount, debtAmount };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

const deleteInvoice = async (tenantId, invoiceId, executorName, userRole, userBranchId, cancelReason = null) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();

    try {
        await connection.beginTransaction();

        const [headers] = await connection.query(`SELECT * FROM \`${dbName}\`.invoices WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [invoiceId]);
        if (headers.length === 0) throw new Error('Hóa đơn không tồn tại hoặc đã bị xóa.');

        const oldInvoice = headers[0];
        await ensureInvoiceHasNoDebtPayments(connection, dbName, invoiceId, 'xóa');
        await purchases.revokeInvoice(connection, dbName, invoiceId, executorName);

        const oldWalletUsed = getWalletUsedFromInvoice(oldInvoice);

        if (oldInvoice.debt_amount > 0 || oldWalletUsed > 0) {
            await connection.query(
                `UPDATE \`${dbName}\`.customers SET total_debt = total_debt - ?, wallet_balance = wallet_balance + ?, updated_by = ? WHERE id = ?`,
                [oldInvoice.debt_amount, oldWalletUsed, executorName, oldInvoice.customer_id]
            );
        }

        const trimmedReason = cancelReason ? String(cancelReason).trim() : '';
        const isCod = String(oldInvoice.payment_method || '').trim().toUpperCase() === 'COD';
        const nextNote = trimmedReason
            ? [oldInvoice.note, `[Hoàn đơn COD: ${trimmedReason}]`].filter(Boolean).join('\n')
            : oldInvoice.note;
        await connection.query(`UPDATE \`${dbName}\`.invoices SET note = ?, deleted_at = NOW(), deleted_by = ? WHERE id = ?`, [nextNote || null, executorName, invoiceId]);
        
        const [oldItems] = await connection.query(`SELECT id, product_id, snapshot_name, quantity FROM \`${dbName}\`.invoice_items WHERE invoice_id = ? AND deleted_at IS NULL`, [invoiceId]);
        if (oldItems.length > 0) {
            for (const item of oldItems) {
                const [products] = await connection.query(`SELECT is_product FROM \`${dbName}\`.products WHERE id = ?`, [item.product_id]);
                if (products.length > 0 && products[0].is_product === 1) {
                    await adjustInventory(connection, dbName, oldInvoice.branch_id, item.product_id, item.quantity, executorName);
                }
            }
            await connection.query(`UPDATE \`${dbName}\`.invoice_item_consultants SET deleted_at = NOW(), deleted_by = ? WHERE invoice_item_id IN (?)`, [executorName, oldItems.map(i => i.id)]);
            await connection.query(`UPDATE \`${dbName}\`.invoice_items SET deleted_at = NOW(), deleted_by = ? WHERE invoice_id = ?`, [executorName, invoiceId]);
        }

        if (isCod) {
            if (trimmedReason) {
                const itemSummary = oldItems.map(item => `${item.snapshot_name || 'Sản phẩm'} × ${item.quantity}`).join(', ');
                const logNote = [itemSummary ? `(${itemSummary})` : '', trimmedReason].filter(Boolean).join(' — ');
                await appendInvoiceCustomerNote(connection, dbName, oldInvoice.customer_id, invoiceId, 'Hoàn đơn Ship COD', logNote, executorName);
            }
        } else {
            await appendInvoiceCustomerNote(connection, dbName, oldInvoice.customer_id, invoiceId, 'Đã xóa', null, executorName);
        }
        await connection.commit();
        return { message: 'Xóa hóa đơn thành công (Đã hoàn trả công nợ, ví tiền và thu hồi liệu trình)' };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

module.exports = { createInvoice, getInvoices, getInvoiceDetail, updateInvoice, deleteInvoice };
