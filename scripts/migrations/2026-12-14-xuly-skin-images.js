const id = '2026-12-14-xuly-skin-images';

const quote = (database, table) => `\`${database.replace(/`/g, '``')}\`.\`${table.replace(/`/g, '``')}\``;
const count = async (connection, sql, params) => Number((await connection.query(sql, params))[0][0].present);
const tableExists = (connection, database, table) => count(connection,
    'SELECT COUNT(*) AS present FROM information_schema.tables WHERE table_schema=? AND table_name=?', [database, table]);
const columnExists = (connection, database, table, column) => count(connection,
    'SELECT COUNT(*) AS present FROM information_schema.columns WHERE table_schema=? AND table_name=? AND column_name=?', [database, table, column]);
const indexExists = (connection, database, table, index) => count(connection,
    'SELECT COUNT(*) AS present FROM information_schema.statistics WHERE table_schema=? AND table_name=? AND index_name=?', [database, table, index]);
const constraintExists = (connection, database, table, constraint) => count(connection,
    'SELECT COUNT(*) AS present FROM information_schema.table_constraints WHERE constraint_schema=? AND table_name=? AND constraint_name=?', [database, table, constraint]);

const up = async (connection, { database }) => {
    const sessionsTable = quote(database, 'customer_skin_image_sessions');
    const imagesTable = quote(database, 'customer_skin_images');
    const customersTable = quote(database, 'customers');

    if (!await tableExists(connection, database, 'customer_skin_image_sessions')) {
        await connection.query(`CREATE TABLE ${sessionsTable} (
            id INT NOT NULL AUTO_INCREMENT,
            customer_id INT NOT NULL,
            captured_date DATE NOT NULL,
            note TEXT COLLATE utf8mb4_unicode_ci,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            deleted_at DATETIME DEFAULT NULL,
            created_by VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            updated_by VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            deleted_by VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            PRIMARY KEY (id),
            KEY idx_skin_session_customer_date (customer_id, captured_date, id),
            CONSTRAINT fk_skin_session_customer FOREIGN KEY (customer_id) REFERENCES ${customersTable} (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }

    if (!await tableExists(connection, database, 'customer_skin_images')) {
        await connection.query(`CREATE TABLE ${imagesTable} (
            id INT NOT NULL AUTO_INCREMENT,
            session_id INT NOT NULL,
            file_path VARCHAR(1000) COLLATE utf8mb4_unicode_ci NOT NULL,
            original_filename VARCHAR(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            mime_type VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            file_size BIGINT UNSIGNED DEFAULT NULL,
            sort_order INT UNSIGNED NOT NULL DEFAULT '0',
            note TEXT COLLATE utf8mb4_unicode_ci,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            deleted_at DATETIME DEFAULT NULL,
            created_by VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            updated_by VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            deleted_by VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
            PRIMARY KEY (id),
            KEY idx_skin_image_session_order (session_id, sort_order, id),
            CONSTRAINT fk_skin_image_session FOREIGN KEY (session_id) REFERENCES ${sessionsTable} (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
};

const verify = async (connection, { database }) => {
    for (const table of ['customer_skin_image_sessions', 'customer_skin_images']) {
        if (!await tableExists(connection, database, table)) throw new Error(`Missing table ${table} after migration.`);
    }
    for (const col of ['id', 'customer_id', 'captured_date', 'note', 'created_at', 'updated_at', 'deleted_at', 'created_by', 'updated_by', 'deleted_by']) {
        if (!await columnExists(connection, database, 'customer_skin_image_sessions', col)) {
            throw new Error(`Missing customer_skin_image_sessions.${col} after migration.`);
        }
    }
    for (const col of ['id', 'session_id', 'file_path', 'original_filename', 'mime_type', 'file_size', 'sort_order', 'note', 'created_at', 'updated_at', 'deleted_at', 'created_by', 'updated_by', 'deleted_by']) {
        if (!await columnExists(connection, database, 'customer_skin_images', col)) {
            throw new Error(`Missing customer_skin_images.${col} after migration.`);
        }
    }
    if (!await indexExists(connection, database, 'customer_skin_image_sessions', 'idx_skin_session_customer_date')) {
        throw new Error('Missing idx_skin_session_customer_date after migration.');
    }
    if (!await indexExists(connection, database, 'customer_skin_images', 'idx_skin_image_session_order')) {
        throw new Error('Missing idx_skin_image_session_order after migration.');
    }
    if (!await constraintExists(connection, database, 'customer_skin_image_sessions', 'fk_skin_session_customer')) {
        throw new Error('Missing fk_skin_session_customer after migration.');
    }
    if (!await constraintExists(connection, database, 'customer_skin_images', 'fk_skin_image_session')) {
        throw new Error('Missing fk_skin_image_session after migration.');
    }
};

module.exports = { id, up, verify };
