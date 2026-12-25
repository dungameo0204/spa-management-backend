const { masterPool, getTenantDbName } = require('../config/database');
const { paginateQuery } = require('../utils/pagination');
const { invoiceDebtSql } = require('../utils/customerDebt');

const toNumber = (value, fieldName, { min = 0, integer = false } = {}) => {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue < min || (integer && !Number.isInteger(numberValue))) {
        throw new Error(`${fieldName} không hợp lệ.`);
    }
    return numberValue;
};

const hasValue = (value) => value !== undefined && value !== null && value !== '';

const toMoneyCents = (value, fieldName) => {
    const amount = toNumber(value, fieldName, { min: 0 });
    const cents = Math.round(amount * 100);
    if (!Number.isSafeInteger(cents) || Math.abs(amount * 100 - cents) > 0.000001) {
        throw new Error(`${fieldName} không hợp lệ (tối đa 2 chữ số thập phân).`);
    }
    return cents;
};

const getCollectionBranchId = (branchId, userRole, userBranchId) => {
    if (String(userRole).toUpperCase() === 'STAFF') {
        return toNumber(userBranchId, 'collection_branch_id', { min: 1, integer: true });
    }
    if (!hasValue(branchId)) throw new Error('Quản lý bắt buộc phải truyền collection_branch_id để ghi nhận thu nợ.');
    return toNumber(branchId, 'collection_branch_id', { min: 1, integer: true });
};

const normalizePaymentMethod = (paymentMethod) => {
    const normalizedPaymentMethod = String(paymentMethod || 'CASH').trim().toUpperCase();
    if (!['CASH', 'TRANSFER', 'CARD'].includes(normalizedPaymentMethod)) {
        throw new Error('payment_method chỉ nhận CASH, TRANSFER hoặc CARD.');
    }
    return normalizedPaymentMethod;
};

const ensureBranchExists = async (connection, dbName, branchId) => {
    const [branches] = await connection.query(
        `SELECT id FROM \`${dbName}\`.branches WHERE id = ? AND deleted_at IS NULL`,
        [branchId]
    );
    if (branches.length === 0) throw new Error('Chi nhánh không tồn tại hoặc đã bị xóa.');
};

const getLockedCustomers = async (connection, dbName, customerIds) => {
    const uniqueCustomerIds = [...new Set(customerIds)].sort((a, b) => a - b);
    const [customers] = await connection.query(
        `SELECT id, total_debt
         FROM \`${dbName}\`.customers
         WHERE id IN (?) AND deleted_at IS NULL
         ORDER BY id
         FOR UPDATE`,
        [uniqueCustomerIds]
    );
    if (customers.length !== uniqueCustomerIds.length) throw new Error('Khách hàng không tồn tại hoặc đã bị xóa.');
    return new Map(customers.map(customer => [Number(customer.id), customer]));
};

const validateInvoice = async (connection, dbName, invoiceId, paymentIdToExclude = null) => {
    if (!hasValue(invoiceId)) throw new Error('invoice_id là bắt buộc khi thu nợ.');
    const normalizedInvoiceId = toNumber(invoiceId, 'invoice_id', { min: 1, integer: true });
    const [invoices] = await connection.query(
        `SELECT id, customer_id, branch_id, debt_amount
         FROM \`${dbName}\`.invoices
         WHERE id = ? AND deleted_at IS NULL
         FOR UPDATE`,
        [normalizedInvoiceId]
    );
    if (invoices.length === 0) throw new Error('Hóa đơn không tồn tại hoặc đã bị xóa.');
    const invoice = invoices[0];

    let query = `SELECT COALESCE(SUM(amount), 0) AS paid_debt_amount FROM \`${dbName}\`.debt_payments WHERE invoice_id = ? AND deleted_at IS NULL`;
    const params = [normalizedInvoiceId];
    if (paymentIdToExclude !== null) {
        query += ' AND id != ?';
        params.push(paymentIdToExclude);
    }
    const [payments] = await connection.query(query, params);
    return { invoiceId: normalizedInvoiceId, customerId: Number(invoice.customer_id), branchId: Number(invoice.branch_id), invoiceDebtAmount: Number(invoice.debt_amount), paidDebtAmount: Number(payments[0].paid_debt_amount) };
};

const ensureDerivedFieldsMatch = (data, invoice) => {
    if (hasValue(data.customer_id) && toNumber(data.customer_id, 'customer_id', { min: 1, integer: true }) !== invoice.customerId) {
        throw new Error('customer_id phải khớp với khách hàng của invoice_id.');
    }
    if (hasValue(data.branch_id) && toNumber(data.branch_id, 'branch_id', { min: 1, integer: true }) !== invoice.branchId) {
        throw new Error('branch_id phải khớp với chi nhánh của invoice_id.');
    }
};

const ensureInvoicePaymentDoesNotExceedDebt = (invoice, amount) => {
    if (toMoneyCents(invoice.paidDebtAmount, 'Tổng tiền đã thu') + toMoneyCents(amount, 'amount') > toMoneyCents(invoice.invoiceDebtAmount, 'debt_amount')) {
        throw new Error('Tổng tiền thu nợ của hóa đơn không được vượt debt_amount của hóa đơn.');
    }
};

const getInvoiceRemainingDebt = async (tenantId, invoiceId) => {
    const normalizedInvoiceId = toNumber(invoiceId, 'invoiceId', { min: 1, integer: true });
    const dbName = await getTenantDbName(tenantId);
    // Cùng quy tắc với thu nợ: STAFF có thể thu hóa đơn thuộc chi nhánh khác trong tenant.
    const [rows] = await masterPool.query(
        `SELECT i.id, i.customer_id, i.branch_id, i.debt_amount,
                (SELECT COALESCE(SUM(dp.amount), 0)
                 FROM \`${dbName}\`.debt_payments dp
                 WHERE dp.invoice_id = i.id AND dp.deleted_at IS NULL) AS paid_debt_amount
         FROM \`${dbName}\`.invoices i
         WHERE i.id = ? AND i.deleted_at IS NULL`,
        [normalizedInvoiceId]
    );
    if (rows.length === 0) throw new Error('Hóa đơn không tồn tại hoặc đã bị xóa.');
    const invoice = rows[0];
    const invoiceDebtCents = toMoneyCents(invoice.debt_amount, 'debt_amount');
    const paidDebtCents = toMoneyCents(invoice.paid_debt_amount, 'paid_debt_amount');
    return {
        invoiceId: normalizedInvoiceId,
        customerId: Number(invoice.customer_id),
        branchId: Number(invoice.branch_id),
        invoiceDebtAmount: invoiceDebtCents / 100,
        paidDebtAmount: paidDebtCents / 100,
        remainingDebtAmount: Math.max(0, invoiceDebtCents - paidDebtCents) / 100
    };
};

const createDebtPayment = async (tenantId, paymentData, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();
    try {
        const collectionBranchId = getCollectionBranchId(paymentData.collection_branch_id, userRole, userBranchId);
        const amount = toMoneyCents(paymentData.amount, 'amount') / 100;
        if (amount <= 0) throw new Error('amount phải lớn hơn 0.');
        const paymentMethod = normalizePaymentMethod(paymentData.payment_method);

        await connection.beginTransaction();
        const invoice = await validateInvoice(connection, dbName, paymentData.invoice_id);
        ensureDerivedFieldsMatch(paymentData, invoice);
        const { customerId, branchId } = invoice;
        await ensureBranchExists(connection, dbName, collectionBranchId);
        const customersById = await getLockedCustomers(connection, dbName, [customerId]);
        const customer = customersById.get(customerId);
        ensureInvoicePaymentDoesNotExceedDebt(invoice, amount);
        if (Number(customer.total_debt) + 0.000001 < amount) throw new Error('Số tiền thu nợ vượt quá tổng công nợ hiện tại của khách hàng.');

        const [result] = await connection.query(
            `INSERT INTO \`${dbName}\`.debt_payments
             (customer_id, branch_id, collection_branch_id, invoice_id, amount, payment_method, payment_date, note, created_by)
             VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?, ?)`,
            [customerId, branchId, collectionBranchId, invoice.invoiceId, amount, paymentMethod, paymentData.payment_date || null, paymentData.note || null, executorName]
        );
        await connection.query(
            `UPDATE \`${dbName}\`.customers SET total_debt = total_debt - ?, updated_by = ? WHERE id = ?`,
            [amount, executorName, customerId]
        );
        await connection.commit();
        return { debtPaymentId: result.insertId, customerId, branchId, collectionBranchId, invoiceId: invoice.invoiceId, amount, totalDebt: Number(customer.total_debt) - amount };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

// Call after locking the customer and before any consistent (nonlocking) read.
// This keeps the aggregate snapshot current after waiting for concurrent customer writes.
const ensureLegacyPaymentDoesNotExceedDebt = async (connection, dbName, customerId, totalDebt, amount) => {
    const [rows] = await connection.query(
        invoiceDebtSql(dbName, '?'), [customerId]
    );
    const available = toMoneyCents(totalDebt, 'total_debt') - toMoneyCents(rows[0].invoice_debt, 'invoice_debt');
    if (toMoneyCents(amount, 'amount') > available) {
        throw new Error('Số tiền thu vượt quá phần nợ cũ không gắn hóa đơn của khách hàng.');
    }
};

const validateLegacyInput = (data, userRole, userBranchId) => {
    if (!['MANAGER', 'STAFF'].includes(String(userRole).toUpperCase())) throw new Error('Bạn không có quyền thu nợ cũ.');
    if (hasValue(data.invoice_id)) throw new Error('Phiếu thu nợ cũ không được gắn mã hóa đơn.');
    if (String(userRole).toUpperCase() === 'STAFF' && hasValue(data.collection_branch_id) && Number(data.collection_branch_id) !== Number(userBranchId)) {
        throw new Error('Bạn không có quyền thu nợ tại cơ sở khác.');
    }
};

const createLegacyDebtPayment = async (tenantId, paymentData, executorName, userRole, userBranchId) => {
    validateLegacyInput(paymentData, userRole, userBranchId);
    const customerId = toNumber(paymentData.customer_id, 'customer_id', { min: 1, integer: true });
    const collectionBranchId = getCollectionBranchId(paymentData.collection_branch_id, userRole, userBranchId);
    if (hasValue(paymentData.branch_id) && Number(paymentData.branch_id) !== collectionBranchId) throw new Error('Cơ sở ghi nhận phải trùng với cơ sở thu nợ cũ.');
    const amount = toMoneyCents(paymentData.amount, 'Số tiền thu') / 100;
    if (amount <= 0) throw new Error('Số tiền thu phải lớn hơn 0.');
    const paymentMethod = normalizePaymentMethod(paymentData.payment_method);
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();
    try {
        await connection.beginTransaction();
        const customers = await getLockedCustomers(connection, dbName, [customerId]);
        const customer = customers.get(customerId);
        await ensureLegacyPaymentDoesNotExceedDebt(connection, dbName, customerId, customer.total_debt, amount);
        await ensureBranchExists(connection, dbName, collectionBranchId);
        const [result] = await connection.query(
            `INSERT INTO \`${dbName}\`.debt_payments
             (customer_id, branch_id, collection_branch_id, invoice_id, amount, payment_method, payment_date, note, created_by)
             VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?, ?)`,
            [customerId, collectionBranchId, collectionBranchId, null, amount, paymentMethod, paymentData.payment_date || null, paymentData.note || null, executorName]
        );
        await connection.query(`UPDATE \`${dbName}\`.customers SET total_debt = total_debt - ?, updated_by = ? WHERE id = ?`, [amount, executorName, customerId]);
        await connection.commit();
        return { debtPaymentId: result.insertId, customerId, branchId: collectionBranchId, collectionBranchId, invoiceId: null, amount, totalDebt: (toMoneyCents(customer.total_debt, 'total_debt') - toMoneyCents(amount, 'amount')) / 100 };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

const getDebtPayments = async (tenantId, filters, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    let query = `
        SELECT dp.*, c.fullname AS customer_name, c.phone_number, b.name AS branch_name, cb.name AS collection_branch_name
        FROM \`${dbName}\`.debt_payments dp
        INNER JOIN \`${dbName}\`.customers c ON dp.customer_id = c.id
        INNER JOIN \`${dbName}\`.branches b ON dp.branch_id = b.id
        INNER JOIN \`${dbName}\`.branches cb ON dp.collection_branch_id = cb.id
        WHERE dp.deleted_at IS NULL
    `;
    const params = [];
    if (String(userRole).toUpperCase() === 'STAFF') {
        query += ' AND dp.collection_branch_id = ?';
        params.push(toNumber(userBranchId, 'collection_branch_id', { min: 1, integer: true }));
    } else if (hasValue(filters.branchId)) {
        query += ' AND dp.branch_id = ?';
        params.push(toNumber(filters.branchId, 'branchId', { min: 1, integer: true }));
    }
    if (hasValue(filters.collectionBranchId)) {
        query += ' AND dp.collection_branch_id = ?';
        params.push(toNumber(filters.collectionBranchId, 'collectionBranchId', { min: 1, integer: true }));
    }
    if (hasValue(filters.customerId)) {
        query += ' AND dp.customer_id = ?';
        params.push(toNumber(filters.customerId, 'customerId', { min: 1, integer: true }));
    }
    if (hasValue(filters.invoiceId)) {
        query += ' AND dp.invoice_id = ?';
        params.push(toNumber(filters.invoiceId, 'invoiceId', { min: 1, integer: true }));
    }
    if (filters.paymentMethod) {
        query += ' AND dp.payment_method = ?';
        params.push(normalizePaymentMethod(filters.paymentMethod));
    }
    if (filters.search) {
        query += ' AND (c.fullname LIKE ? OR c.phone_number LIKE ? OR dp.note LIKE ?)';
        params.push(`%${filters.search}%`, `%${filters.search}%`, `%${filters.search}%`);
    }
    if (filters.startDate) { query += ' AND DATE(dp.payment_date) >= ?'; params.push(filters.startDate); }
    if (filters.endDate) { query += ' AND DATE(dp.payment_date) <= ?'; params.push(filters.endDate); }
    return paginateQuery(masterPool, query, params, 'dp.payment_date DESC, dp.id DESC', filters);
};

const getDebtPaymentDetail = async (tenantId, paymentId, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    let query = `
        SELECT dp.*, c.fullname AS customer_name, c.phone_number, b.name AS branch_name, cb.name AS collection_branch_name,
               i.total_amount AS invoice_total_amount, i.debt_amount AS invoice_debt_amount
        FROM \`${dbName}\`.debt_payments dp
        INNER JOIN \`${dbName}\`.customers c ON dp.customer_id = c.id
        INNER JOIN \`${dbName}\`.branches b ON dp.branch_id = b.id
        INNER JOIN \`${dbName}\`.branches cb ON dp.collection_branch_id = cb.id
        LEFT JOIN \`${dbName}\`.invoices i ON dp.invoice_id = i.id
        WHERE dp.id = ? AND dp.deleted_at IS NULL
    `;
    const params = [toNumber(paymentId, 'paymentId', { min: 1, integer: true })];
    if (String(userRole).toUpperCase() === 'STAFF') {
        query += ' AND dp.collection_branch_id = ?';
        params.push(toNumber(userBranchId, 'collection_branch_id', { min: 1, integer: true }));
    }
    const [rows] = await masterPool.query(query, params);
    if (rows.length === 0) throw new Error('Phiếu thu nợ không tồn tại, đã bị xóa hoặc bạn không có quyền xem.');
    return rows[0];
};

const updateDebtPayment = async (tenantId, paymentId, updateData, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();
    try {
        const normalizedPaymentId = toNumber(paymentId, 'paymentId', { min: 1, integer: true });
        await connection.beginTransaction();
        const [payments] = await connection.query(`SELECT * FROM \`${dbName}\`.debt_payments WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [normalizedPaymentId]);
        if (payments.length === 0) throw new Error('Phiếu thu nợ không tồn tại hoặc đã bị xóa.');
        const oldPayment = payments[0];
        const normalizedRole = String(userRole).toUpperCase();
        if (normalizedRole === 'STAFF' && Number(oldPayment.collection_branch_id) !== Number(userBranchId)) throw new Error('Bạn không có quyền sửa phiếu thu nợ của cơ sở khác.');

        const invoiceInput = Object.prototype.hasOwnProperty.call(updateData, 'invoice_id') ? updateData.invoice_id : oldPayment.invoice_id;
        const isLegacy = oldPayment.invoice_id === null;
        if (isLegacy) {
            validateLegacyInput(updateData, userRole, userBranchId);
            if (hasValue(updateData.customer_id) && Number(updateData.customer_id) !== Number(oldPayment.customer_id)) {
                throw new Error('Không được thay đổi khách hàng của phiếu thu nợ cũ.');
            }
        }
        const invoice = isLegacy
            ? { invoiceId: null, customerId: Number(oldPayment.customer_id), branchId: Number(oldPayment.branch_id) }
            : await validateInvoice(connection, dbName, invoiceInput, normalizedPaymentId);
        if (!isLegacy) ensureDerivedFieldsMatch(updateData, invoice);
        const { customerId } = invoice;
        const collectionBranchId = normalizedRole === 'STAFF'
            ? getCollectionBranchId(null, userRole, userBranchId)
            : hasValue(updateData.collection_branch_id)
                ? getCollectionBranchId(updateData.collection_branch_id, userRole, userBranchId)
                : Number(oldPayment.collection_branch_id);
        const branchId = isLegacy ? collectionBranchId : invoice.branchId;
        if (isLegacy && hasValue(updateData.branch_id) && Number(updateData.branch_id) !== branchId) throw new Error('Cơ sở ghi nhận phải trùng với cơ sở thu nợ cũ.');
        const amount = hasValue(updateData.amount) ? toMoneyCents(updateData.amount, 'Số tiền thu') / 100 : Number(oldPayment.amount);
        if (amount <= 0) throw new Error('Số tiền thu phải lớn hơn 0.');
        const paymentMethod = hasValue(updateData.payment_method) ? normalizePaymentMethod(updateData.payment_method) : oldPayment.payment_method;
        const paymentDate = Object.prototype.hasOwnProperty.call(updateData, 'payment_date') ? updateData.payment_date : oldPayment.payment_date;
        const note = Object.prototype.hasOwnProperty.call(updateData, 'note') ? (updateData.note || null) : oldPayment.note;

        if (!isLegacy) await ensureBranchExists(connection, dbName, collectionBranchId);
        const customersById = await getLockedCustomers(connection, dbName, [Number(oldPayment.customer_id), customerId]);
        const newCustomer = customersById.get(customerId);
        const debtAvailableForNewPayment = Number(oldPayment.customer_id) === customerId ? Number(newCustomer.total_debt) + Number(oldPayment.amount) : Number(newCustomer.total_debt);
        if (isLegacy) {
            await ensureLegacyPaymentDoesNotExceedDebt(connection, dbName, customerId, debtAvailableForNewPayment, amount);
            await ensureBranchExists(connection, dbName, collectionBranchId);
        } else ensureInvoicePaymentDoesNotExceedDebt(invoice, amount);
        if (debtAvailableForNewPayment + 0.000001 < amount) throw new Error('Số tiền thu nợ vượt quá tổng công nợ hiện tại của khách hàng.');

        if (Number(oldPayment.customer_id) === customerId) {
            await connection.query(`UPDATE \`${dbName}\`.customers SET total_debt = total_debt + ? - ?, updated_by = ? WHERE id = ?`, [oldPayment.amount, amount, executorName, customerId]);
        } else {
            await connection.query(`UPDATE \`${dbName}\`.customers SET total_debt = total_debt + ?, updated_by = ? WHERE id = ?`, [oldPayment.amount, executorName, oldPayment.customer_id]);
            await connection.query(`UPDATE \`${dbName}\`.customers SET total_debt = total_debt - ?, updated_by = ? WHERE id = ?`, [amount, executorName, customerId]);
        }
        await connection.query(
            `UPDATE \`${dbName}\`.debt_payments
             SET customer_id = ?, branch_id = ?, collection_branch_id = ?, invoice_id = ?, amount = ?, payment_method = ?, payment_date = ?, note = ?, updated_by = ?
             WHERE id = ?`,
            [customerId, branchId, collectionBranchId, invoice.invoiceId, amount, paymentMethod, paymentDate, note, executorName, normalizedPaymentId]
        );
        await connection.commit();
        return { message: 'Cập nhật phiếu thu nợ thành công', debtPaymentId: normalizedPaymentId, customerId, branchId, collectionBranchId, invoiceId: invoice.invoiceId, amount, totalDebt: debtAvailableForNewPayment - amount };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

const deleteDebtPayment = async (tenantId, paymentId, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();
    try {
        const normalizedPaymentId = toNumber(paymentId, 'paymentId', { min: 1, integer: true });
        await connection.beginTransaction();
        const [payments] = await connection.query(`SELECT * FROM \`${dbName}\`.debt_payments WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [normalizedPaymentId]);
        if (payments.length === 0) throw new Error('Phiếu thu nợ không tồn tại hoặc đã bị xóa.');
        const payment = payments[0];
        if (String(userRole).toUpperCase() === 'STAFF' && Number(payment.collection_branch_id) !== Number(userBranchId)) throw new Error('Bạn không có quyền xóa phiếu thu nợ của cơ sở khác.');
        const customersById = await getLockedCustomers(connection, dbName, [Number(payment.customer_id)]);
        const customer = customersById.get(Number(payment.customer_id));
        await connection.query(`UPDATE \`${dbName}\`.customers SET total_debt = total_debt + ?, updated_by = ? WHERE id = ?`, [payment.amount, executorName, payment.customer_id]);
        await connection.query(`UPDATE \`${dbName}\`.debt_payments SET deleted_at = NOW(), deleted_by = ? WHERE id = ?`, [executorName, normalizedPaymentId]);
        await connection.commit();
        return { message: 'Xóa phiếu thu nợ thành công', debtPaymentId: normalizedPaymentId, totalDebt: Number(customer.total_debt) + Number(payment.amount) };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

module.exports = { createDebtPayment, createLegacyDebtPayment, getDebtPayments, getDebtPaymentDetail, getInvoiceRemainingDebt, updateDebtPayment, deleteDebtPayment };