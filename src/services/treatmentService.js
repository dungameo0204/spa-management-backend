const { masterPool, getTenantDbName } = require('../config/database');
const { paginateQuery, parsePagination } = require('../utils/pagination');
const { isToday } = require('../utils/staffDatePolicy');
const { loadCommissionBase, calculateCommission } = require('./commissionService');

const toNumber = (value, fieldName, { min = 0, integer = false } = {}) => {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue < min || (integer && !Number.isInteger(numberValue))) {
        throw new Error(`${fieldName} không hợp lệ.`);
    }
    return numberValue;
};

const optionalDate = (value, fieldName) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const error = new Error(`${fieldName} phải là ngày YYYY-MM-DD hợp lệ.`);
        error.status = 400;
        throw error;
    }
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        const error = new Error(`${fieldName} phải là ngày YYYY-MM-DD hợp lệ.`);
        error.status = 400;
        throw error;
    }
    return value;
};

const executionDateFilters = filters => {
    const start = optionalDate(filters.executionStartDate, 'executionStartDate');
    const end = optionalDate(filters.executionEndDate, 'executionEndDate');
    if (start && end && start > end) {
        const error = new Error('executionStartDate không được sau executionEndDate.');
        error.status = 400;
        throw error;
    }
    return { start, end };
};

// ==========================
// 1. QUẢN LÝ THẺ LIỆU TRÌNH
// ==========================

const createTreatment = async (tenantId, treatmentData, executorName) => {
    const dbName = await getTenantDbName(tenantId);
    const { customer_id, product_id, total_sessions, remaining_sessions, note, commission_base_price, commission_quantity } = treatmentData;

    const customerId = toNumber(customer_id, 'customer_id', { min: 1, integer: true });
    const productId = toNumber(product_id, 'product_id', { min: 1, integer: true });
    // Keep numeric form strings compatible, but reject coercions such as null/false/[] -> 0.
    const sessionCount = (value, field, min) => {
        if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) > 2147483647) {
            throw new Error(`${field} không hợp lệ.`);
        }
        return toNumber(value, field, { min, integer: true });
    };
    const totalSessions = sessionCount(total_sessions, 'total_sessions', 1);
    const remainingSessions = remaining_sessions !== undefined ? sessionCount(remaining_sessions, 'remaining_sessions', 0) : totalSessions;
    if (treatmentData.invoice_id != null) throw new Error('Thẻ thủ công không nhận invoice_id; thẻ từ hóa đơn phải tạo qua API hóa đơn.');
    if (commission_base_price === undefined || commission_base_price === null || commission_base_price === '') throw new Error('commission_base_price bắt buộc.');
    const basePrice = toNumber(commission_base_price, 'commission_base_price');
    const quantity = toNumber(commission_quantity ?? 1, 'commission_quantity', { min: 1, integer: true });

    if (remainingSessions > totalSessions) {
        throw new Error('Số buổi còn lại không được lớn hơn tổng số buổi.');
    }

    const [result] = await masterPool.query(
        `INSERT INTO \`${dbName}\`.treatments 
            (customer_id, product_id, total_sessions, remaining_sessions, commission_base_price, commission_quantity, note, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [customerId, productId, totalSessions, remainingSessions, basePrice, quantity, note || null, executorName]
    );

    return { treatmentId: result.insertId };
};

// ==========================
// 2. LỊCH SỬ THỰC HIỆN BẤM BUỔI (TREATMENT HISTORY)
// ==========================

const executeTreatmentSession = async (tenantId, historyData, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();

    try {
        const { treatment_id, branch_id, execution_date, staffs } = historyData;

        const treatmentId = toNumber(treatment_id, 'treatment_id', { min: 1, integer: true });
        const normalizedRole = String(userRole).toUpperCase();
        const branchId = normalizedRole === 'STAFF'
            ? toNumber(userBranchId, 'branch_id', { min: 1, integer: true })
            : toNumber(branch_id, 'branch_id', { min: 1, integer: true });

        if (normalizedRole === 'MANAGER' && branch_id === undefined) {
            throw new Error('Tài khoản MANAGER bắt buộc phải truyền branch_id.');
        }
        if (normalizedRole === 'STAFF' && branch_id !== undefined && Number(branch_id) !== branchId) {
            throw new Error('Tài khoản STAFF chỉ được thực hiện liệu trình tại cơ sở trong token.');
        }

        await connection.beginTransaction();

        // 1. Kiểm tra thẻ liệu trình & Lấy thông tin Dịch vụ (Để tính hoa hồng + Lịch hẹn)
        const [treatments] = await connection.query(
            `SELECT t.customer_id, t.remaining_sessions, t.product_id, p.name AS product_name, p.price, p.next_appointment_days 
             FROM \`${dbName}\`.treatments t
             INNER JOIN \`${dbName}\`.products p ON t.product_id = p.id
             WHERE t.id = ? AND t.deleted_at IS NULL FOR UPDATE`, 
            [treatmentId]
        );
        if (treatments.length === 0) throw new Error('Thẻ liệu trình không tồn tại hoặc đã bị xóa.');
        
        const treatment = treatments[0];
        if (treatment.remaining_sessions <= 0) throw new Error('Thẻ liệu trình này đã hết số buổi.');

        // 2. Trừ buổi
        await connection.query(
            `UPDATE \`${dbName}\`.treatments SET remaining_sessions = remaining_sessions - 1, updated_by = ? WHERE id = ?`,
            [executorName, treatmentId]
        );

        // 3. Lưu lịch sử làm dịch vụ
        const [historyResult] = await connection.query(
            `INSERT INTO \`${dbName}\`.treatment_history (treatment_id, branch_id, execution_date, created_by) VALUES (?, ?, COALESCE(?, NOW()), ?)`,
            [treatmentId, branchId, execution_date || null, executorName]
        );
        const treatmentHistoryId = historyResult.insertId;

        // 4. TỰ ĐỘNG TẠO LỊCH HẸN (Nếu dịch vụ có cài đặt số ngày quay lại và thẻ liệu trình vẫn còn buổi)
        const nextDays = Number(treatment.next_appointment_days || 0);
        if (nextDays > 0 && treatment.remaining_sessions - 1 > 0) {
            // Tính toán ngày hẹn tiếp theo
            const baseDate = execution_date ? new Date(execution_date) : new Date();
            baseDate.setDate(baseDate.getDate() + nextDays);

            const [appointmentResult] = await connection.query(
                `INSERT INTO \`${dbName}\`.appointments 
                    (customer_id, branch_id, appointment_date, note, status, created_by) 
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [treatment.customer_id, branchId, baseDate, `Lịch hẹn tự động từ liệu trình: ${treatment.product_name}`, 'Khách chưa đến', executorName]
            );
            await connection.query(
                `UPDATE \`${dbName}\`.treatment_history SET appointment_id = ? WHERE id = ?`,
                [appointmentResult.insertId, treatmentHistoryId]
            );
        }

        // 5. Lưu tiền công dựa trên giá bán của thẻ.
        if (Array.isArray(staffs) && staffs.length > 0) {
            const base = await loadCommissionBase(connection, dbName, treatmentId);
            for (const staff of staffs) {
                const staffId = toNumber(staff.staff_id, 'staff_id', { min: 1, integer: true });
                
                // Lấy role_id của nhân viên đó
                const [staffInfo] = await connection.query(`SELECT role_id, branch_id FROM \`${dbName}\`.staffs WHERE id = ? AND deleted_at IS NULL`, [staffId]);
                if (staffInfo.length === 0) throw new Error(`Nhân viên ID ${staffId} không tồn tại.`);
                if (normalizedRole === 'STAFF' && Number(staffInfo[0].branch_id) !== branchId) {
                    throw new Error(`Nhân viên ID ${staffId} không thuộc cơ sở của tài khoản STAFF.`);
                }
                await connection.query(
                    `INSERT INTO \`${dbName}\`.treatment_history_staffs (treatment_history_id, staff_id, commission_amount_snapshot, created_by) VALUES (?, ?, ?, ?)`,
                    [treatmentHistoryId, staffId, await calculateCommission(connection, dbName, base, staffInfo[0].role_id), executorName]
                );
            }
        }

        await connection.commit();
        return { treatmentHistoryId, message: 'Đã trừ 1 buổi liệu trình thành công' };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

// ==========================
// 3. GÁN BỔ SUNG NHÂN VIÊN VÀO LỊCH SỬ CŨ
// ==========================

const assignStaffToHistory = async (tenantId, historyId, staffData, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    
    const { staffs } = staffData;
    if (!Array.isArray(staffs)) throw new Error('staffs phải là một mảng.');

    const connection = await masterPool.getConnection();
    try {
        await connection.beginTransaction();
        const [histories] = await connection.query(
            `SELECT th.branch_id, th.treatment_id FROM \`${dbName}\`.treatment_history th
             WHERE th.id = ? AND th.deleted_at IS NULL FOR UPDATE`, [historyId]
        );
        if (histories.length === 0) throw new Error('Lịch sử thực hiện không tồn tại.');
        const history = histories[0];
        const normalizedRole = String(userRole).toUpperCase();
        if (normalizedRole === 'STAFF' && Number(history.branch_id) !== Number(userBranchId)) {
            throw new Error('Bạn không có quyền thao tác trên lịch sử của cơ sở khác.');
        }
        const base = staffs.length ? await loadCommissionBase(connection, dbName, history.treatment_id) : null;

        // Cơ chế Ghi đè: Xóa mềm các nhân viên cũ đã gán (nếu có)
        await connection.query(
            `UPDATE \`${dbName}\`.treatment_history_staffs SET deleted_at = NOW(), deleted_by = ? WHERE treatment_history_id = ?`,
            [executorName, historyId]
        );

        // staffs: [] hợp lệ để xóa toàn bộ assignment của history.
        for (const staff of staffs) {
            const staffId = toNumber(staff.staff_id, 'staff_id', { min: 1, integer: true });
            
            // Lấy role_id của nhân viên
            const [staffInfo] = await connection.query(`SELECT role_id, branch_id FROM \`${dbName}\`.staffs WHERE id = ? AND deleted_at IS NULL`, [staffId]);
            if (staffInfo.length === 0) throw new Error(`Nhân viên ID ${staffId} không tồn tại.`);
            if (normalizedRole === 'STAFF' && Number(staffInfo[0].branch_id) !== Number(userBranchId)) {
                throw new Error(`Nhân viên ID ${staffId} không thuộc cơ sở của tài khoản STAFF.`);
            }
            await connection.query(
                `INSERT INTO \`${dbName}\`.treatment_history_staffs (treatment_history_id, staff_id, commission_amount_snapshot, created_by) VALUES (?, ?, ?, ?)`,
                [historyId, staffId, await calculateCommission(connection, dbName, base, staffInfo[0].role_id), executorName]
            );
        }

        await connection.commit();
        return { message: 'Đã cập nhật danh sách nhân viên thực hiện thành công' };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};

// ==========================
// 4. TÌM KIẾM HOA HỒNG NHÂN VIÊN (TÍNH LƯƠNG)
// ==========================

const getStaffCommissions = async (tenantId, filters, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    let query = `
         SELECT ths.id, ths.treatment_history_id, ths.commission_amount_snapshot AS commission_amount, ths.created_at,
               th.execution_date, th.branch_id, b.name AS branch_name,
               s.id AS staff_id, s.fullname AS staff_name, r.name AS role_name,
               t.product_id, p.name AS product_name, c.fullname AS customer_name
        FROM \`${dbName}\`.treatment_history_staffs ths
        INNER JOIN \`${dbName}\`.treatment_history th ON ths.treatment_history_id = th.id
        INNER JOIN \`${dbName}\`.treatments t ON th.treatment_id = t.id
        INNER JOIN \`${dbName}\`.staffs s ON ths.staff_id = s.id
        LEFT JOIN \`${dbName}\`.roles r ON s.role_id = r.id
        INNER JOIN \`${dbName}\`.branches b ON th.branch_id = b.id
        LEFT JOIN \`${dbName}\`.products p ON t.product_id = p.id
        LEFT JOIN \`${dbName}\`.customers c ON t.customer_id = c.id
        WHERE ths.deleted_at IS NULL AND th.deleted_at IS NULL
    `;
    const params = [];
    const normalizedRole = String(userRole).toUpperCase();

    if (normalizedRole === 'STAFF') {
        query += ' AND th.branch_id = ? AND s.branch_id = ?';
        params.push(toNumber(userBranchId, 'branch_id', { min: 1, integer: true }), toNumber(userBranchId, 'branch_id', { min: 1, integer: true }));
    } else if (filters.branchId !== undefined) {
        query += ' AND th.branch_id = ?'; params.push(toNumber(filters.branchId, 'branchId', { min: 1, integer: true }));
    }

    if (filters.staffName) {
        query += ' AND s.fullname LIKE ?'; params.push(`%${filters.staffName}%`);
    }
    if (filters.roleName) {
        query += ' AND r.name = ?'; params.push(filters.roleName);
    }
    if (filters.productId !== undefined) {
        query += ' AND t.product_id = ?'; params.push(toNumber(filters.productId, 'productId', { min: 1, integer: true }));
    }
    if (filters.startDate) { 
        query += ' AND DATE(th.execution_date) >= ?'; params.push(filters.startDate); 
    }
    if (filters.endDate) { 
        query += ' AND DATE(th.execution_date) <= ?'; params.push(filters.endDate); 
    }

    return paginateQuery(masterPool, query, params, 'th.branch_id ASC, s.fullname ASC, s.id ASC, commission_amount ASC, ths.id ASC', filters);
};

// ==========================
// 5. HOÀN TÁC TRỪ BUỔI (XÓA HISTORY)
// ==========================

const deleteTreatmentHistory = async (tenantId, historyId, executorName, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const connection = await masterPool.getConnection();

    try {
        await connection.beginTransaction();

        const [histories] = await connection.query(`SELECT treatment_id, branch_id, appointment_id, execution_date, created_at FROM \`${dbName}\`.treatment_history WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [historyId]);
        if (histories.length === 0) throw new Error('Lịch sử không tồn tại hoặc đã bị xóa.');
        
        const history = histories[0];
        if (String(userRole).toUpperCase() === 'STAFF' && Number(history.branch_id) !== Number(userBranchId)) {
            throw new Error('Bạn không có quyền thao tác trên lịch sử của cơ sở khác.');
        }

        const now = new Date();
        if (String(userRole).toUpperCase() === 'STAFF' &&
            (!isToday(history.execution_date, now) || !isToday(history.created_at, now))) {
            throw new Error('Nhân viên chỉ được xóa lịch sử có ngày thực hiện và ngày tạo đều là hôm nay.');
        }

        // Hoàn lại 1 buổi cho thẻ liệu trình
        await connection.query(
            `UPDATE \`${dbName}\`.treatments SET remaining_sessions = remaining_sessions + 1, updated_by = ? WHERE id = ?`,
            [executorName, history.treatment_id]
        );

        // Xóa mềm
        await connection.query(`UPDATE \`${dbName}\`.treatment_history SET deleted_at = NOW(), deleted_by = ? WHERE id = ?`, [executorName, historyId]);
        await connection.query(`UPDATE \`${dbName}\`.treatment_history_staffs SET deleted_at = NOW(), deleted_by = ? WHERE treatment_history_id = ?`, [executorName, historyId]);
        // Chỉ xóa lịch do chính lần thực hiện này tạo, không đụng lịch thủ công/lịch cũ không có liên kết.
        if (history.appointment_id != null) {
            await connection.query(
                `UPDATE \`${dbName}\`.appointments SET deleted_at = NOW(), deleted_by = ? WHERE id = ? AND deleted_at IS NULL`,
                [executorName, history.appointment_id]
            );
        }

        await connection.commit();
        return { message: 'Xóa lịch sử thực hiện và cộng lại 1 buổi thành công' };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
};


const getTreatments = async (tenantId, filters) => {
    const dbName = await getTenantDbName(tenantId);
    const executionDates = executionDateFilters(filters);
    let query = `
        SELECT t.*, c.fullname as customer_name, c.phone_number, p.name as product_name, i.branch_id
        FROM \`${dbName}\`.treatments t
        JOIN \`${dbName}\`.customers c ON t.customer_id = c.id
        JOIN \`${dbName}\`.products p ON t.product_id = p.id
        LEFT JOIN \`${dbName}\`.invoices i ON t.invoice_id = i.id
        WHERE t.deleted_at IS NULL
    `;
    const params = [];

    if (filters.customerId) {
        query += ' AND t.customer_id = ?';
        params.push(filters.customerId);
    }
    if (filters.invoiceId) {
        query += ' AND t.invoice_id = ?';
        params.push(toNumber(filters.invoiceId, 'invoiceId', { min: 1, integer: true }));
    }
    if (filters.customerSearch) {
        query += ' AND (c.fullname LIKE ? OR c.phone_number LIKE ?)';
        params.push(`%${filters.customerSearch}%`, `%${filters.customerSearch}%`);
    }
    if (filters.productSearch) {
        query += ' AND p.name LIKE ?';
        params.push(`%${filters.productSearch}%`);
    }
    if (filters.status === 'active') {
        query += ' AND t.remaining_sessions > 0';
    } else if (filters.status === 'completed') {
        query += ' AND t.remaining_sessions = 0';
    }
    
    if (filters.startDate) {
        query += ' AND DATE(t.created_at) >= ?';
        params.push(filters.startDate);
    }
    if (filters.endDate) {
        query += ' AND DATE(t.created_at) <= ?';
        params.push(filters.endDate);
    }

    if (executionDates.start || executionDates.end) {
        query += ` AND EXISTS (
            SELECT 1
            FROM \`${dbName}\`.treatment_history th
            WHERE th.treatment_id = t.id AND th.deleted_at IS NULL`;
        if (executionDates.start) {
            query += ' AND th.execution_date >= ?';
            params.push(executionDates.start);
        }
        if (executionDates.end) {
            query += ' AND th.execution_date < DATE_ADD(?, INTERVAL 1 DAY)';
            params.push(executionDates.end);
        }
        query += ')';
    }

    if (filters.branchId) {
        query += ' AND (i.branch_id = ? OR t.invoice_id IS NULL)';
        params.push(filters.branchId);
    }

    return paginateQuery(masterPool, query, params, 't.created_at DESC, t.id DESC', filters);
};

const getTreatmentDetail = async (tenantId, treatmentId) => {
    const dbName = await getTenantDbName(tenantId);
    
    let query = `
        SELECT t.*, c.fullname as customer_name, c.phone_number, p.name as product_name, i.branch_id
        FROM \`${dbName}\`.treatments t
        JOIN \`${dbName}\`.customers c ON t.customer_id = c.id
        JOIN \`${dbName}\`.products p ON t.product_id = p.id
        LEFT JOIN \`${dbName}\`.invoices i ON t.invoice_id = i.id
        WHERE t.id = ? AND t.deleted_at IS NULL
    `;
    const params = [treatmentId];

    const [treatments] = await masterPool.query(query, params);
    if (treatments.length === 0) {
        throw new Error('Không tìm thấy thẻ liệu trình hoặc thẻ đã bị xóa');
    }
    
    const treatment = treatments[0];

    const [histories] = await masterPool.query(
        `SELECT th.*, b.name AS branch_name
         FROM \`${dbName}\`.treatment_history th
         LEFT JOIN \`${dbName}\`.branches b ON b.id = th.branch_id
         WHERE th.treatment_id = ? AND th.deleted_at IS NULL
         ORDER BY th.execution_date DESC`,
        [treatmentId]
    );

    for (let history of histories) {
        const [staffs] = await masterPool.query(
            `SELECT ths.*, s.fullname as staff_name FROM \`${dbName}\`.treatment_history_staffs ths 
            JOIN \`${dbName}\`.staffs s ON ths.staff_id = s.id
            WHERE ths.treatment_history_id = ? AND ths.deleted_at IS NULL`,
            [history.id]
        );
        history.staffs = staffs;
    }
    
    treatment.histories = histories;
    return treatment;
};

const localDateString = (date = new Date()) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const isValidDateOnly = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const getDailyTreatments = async (tenantId, filters = {}, userRole, userBranchId) => {
    const dbName = await getTenantDbName(tenantId);
    const todayStr = localDateString(new Date());
    const date = filters.date ? String(filters.date).trim() : todayStr;
    if (!isValidDateOnly(date)) {
        const error = new Error('Ngày xem không hợp lệ.');
        error.status = 400;
        throw error;
    }

    const normalizedRole = String(userRole || '').toUpperCase();
    let effectiveBranchId = null;
    if (normalizedRole === 'STAFF') {
        const staffBranch = Number(userBranchId);
        if (!Number.isSafeInteger(staffBranch) || staffBranch < 1) {
            const error = new Error('Tài khoản nhân viên chưa được gán cơ sở làm việc.');
            error.status = 403;
            throw error;
        }
        effectiveBranchId = staffBranch;
    } else if (filters.branchId !== undefined && filters.branchId !== '') {
        effectiveBranchId = toNumber(filters.branchId, 'Cơ sở', { min: 1, integer: true });
    }

    const paging = parsePagination(filters);
    const includeCreatedToday = date === todayStr;

    const historyWhere = ['th.deleted_at IS NULL', 't.deleted_at IS NULL', 'th.execution_date >= ?', 'th.execution_date < DATE_ADD(?, INTERVAL 1 DAY)'];
    const historyParams = [date, date];
    if (effectiveBranchId) {
        historyWhere.push('th.branch_id = ?');
        historyParams.push(effectiveBranchId);
    }

    const historySql = `
        SELECT
            th.id AS history_id,
            th.branch_id AS history_branch_id,
            hb.name AS history_branch_name,
            th.execution_date AS history_execution_date,
            th.created_at AS history_created_at,
            th.created_by AS history_created_by,
            t.id AS treatment_id,
            t.customer_id,
            c.fullname AS customer_name,
            c.phone_number,
            t.product_id,
            p.name AS product_name,
            t.invoice_id,
            t.total_sessions,
            t.remaining_sessions,
            t.created_at AS treatment_created_at,
            i.branch_id AS card_branch_id,
            th.execution_date AS sort_time,
            1 AS has_history
        FROM \`${dbName}\`.treatment_history th
        INNER JOIN \`${dbName}\`.treatments t ON t.id = th.treatment_id
        INNER JOIN \`${dbName}\`.customers c ON c.id = t.customer_id
        INNER JOIN \`${dbName}\`.products p ON p.id = t.product_id
        LEFT JOIN \`${dbName}\`.invoices i ON i.id = t.invoice_id
        LEFT JOIN \`${dbName}\`.branches hb ON hb.id = th.branch_id
        WHERE ${historyWhere.join(' AND ')}
    `;

    let unionSql = historySql;
    const unionParams = [...historyParams];

    if (includeCreatedToday) {
        const createdWhere = [
            't.deleted_at IS NULL',
            't.created_at >= ?',
            't.created_at < DATE_ADD(?, INTERVAL 1 DAY)',
            `NOT EXISTS (
                SELECT 1 FROM \`${dbName}\`.treatment_history th2
                WHERE th2.treatment_id = t.id
                  AND th2.deleted_at IS NULL
                  AND th2.execution_date >= ?
                  AND th2.execution_date < DATE_ADD(?, INTERVAL 1 DAY)
                  ${effectiveBranchId ? 'AND th2.branch_id = ?' : ''}
            )`
        ];
        const createdParams = [date, date, date, date];
        if (effectiveBranchId) {
            createdParams.push(effectiveBranchId);
            createdWhere.push('(i.branch_id = ? OR t.invoice_id IS NULL)');
            createdParams.push(effectiveBranchId);
        }

        const createdSql = `
            SELECT
                NULL AS history_id,
                NULL AS history_branch_id,
                NULL AS history_branch_name,
                NULL AS history_execution_date,
                NULL AS history_created_at,
                NULL AS history_created_by,
                t.id AS treatment_id,
                t.customer_id,
                c.fullname AS customer_name,
                c.phone_number,
                t.product_id,
                p.name AS product_name,
                t.invoice_id,
                t.total_sessions,
                t.remaining_sessions,
                t.created_at AS treatment_created_at,
                i.branch_id AS card_branch_id,
                t.created_at AS sort_time,
                0 AS has_history
            FROM \`${dbName}\`.treatments t
            INNER JOIN \`${dbName}\`.customers c ON c.id = t.customer_id
            INNER JOIN \`${dbName}\`.products p ON p.id = t.product_id
            LEFT JOIN \`${dbName}\`.invoices i ON i.id = t.invoice_id
            WHERE ${createdWhere.join(' AND ')}
        `;

        unionSql = `(${historySql}) UNION ALL (${createdSql})`;
        unionParams.push(...createdParams);
    }

    const [[countRow]] = await masterPool.query(
        `SELECT COUNT(*) AS total, COUNT(DISTINCT customer_id) AS total_customers FROM (${unionSql}) AS daily_rows`,
        unionParams
    );
    const total = Number(countRow.total || 0);
    const totalCustomers = Number(countRow.total_customers || 0);
    const [rows] = await masterPool.query(
        `SELECT * FROM (${unionSql}) AS daily_rows ORDER BY sort_time DESC, customer_id ASC, COALESCE(history_id, 0) DESC, treatment_id DESC LIMIT ? OFFSET ?`,
        [...unionParams, paging.pageSize, paging.offset]
    );

    const historyIds = rows.map(row => row.history_id).filter(Boolean);
    const staffsByHistory = new Map();
    if (historyIds.length) {
        const [staffRows] = await masterPool.query(
            `SELECT ths.*, s.fullname AS staff_name
             FROM \`${dbName}\`.treatment_history_staffs ths
             INNER JOIN \`${dbName}\`.staffs s ON s.id = ths.staff_id
             WHERE ths.treatment_history_id IN (?) AND ths.deleted_at IS NULL
             ORDER BY ths.id ASC`,
            [historyIds]
        );
        for (const staff of staffRows) {
            const list = staffsByHistory.get(staff.treatment_history_id) || [];
            list.push(staff);
            staffsByHistory.set(staff.treatment_history_id, list);
        }
    }

    const countByTreatment = new Map();
    for (const row of rows) {
        if (row.history_id) {
            countByTreatment.set(row.treatment_id, (countByTreatment.get(row.treatment_id) || 0) + 1);
        }
    }

    const data = rows.map(row => ({
        card: {
            id: row.treatment_id,
            customer_id: row.customer_id,
            customer_name: row.customer_name,
            phone_number: row.phone_number,
            product_id: row.product_id,
            product_name: row.product_name,
            invoice_id: row.invoice_id,
            total_sessions: row.total_sessions,
            remaining_sessions: row.remaining_sessions,
            created_at: row.treatment_created_at,
            branch_id: row.card_branch_id
        },
        history: row.history_id ? {
            id: row.history_id,
            treatment_id: row.treatment_id,
            branch_id: row.history_branch_id,
            branch_name: row.history_branch_name,
            execution_date: row.history_execution_date,
            created_at: row.history_created_at,
            created_by: row.history_created_by,
            staffs: staffsByHistory.get(row.history_id) || []
        } : null,
        multiple: row.history_id ? (countByTreatment.get(row.treatment_id) || 0) > 1 : false
    }));

    return {
        date,
        total,
        totalCustomers,
        page: paging.page,
        pageSize: paging.pageSize,
        totalPages: Math.ceil(total / paging.pageSize),
        data
    };
};

module.exports = {
    getTreatments,
    getDailyTreatments,
    getTreatmentDetail, 
    createTreatment, 
    executeTreatmentSession, 
    assignStaffToHistory, 
    getStaffCommissions,
    deleteTreatmentHistory 
};