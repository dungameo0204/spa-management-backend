const id = '2026-12-26-xuly-inventory-adjustments';

const exists = async (connection, sql, params) => Number((await connection.query(sql, params))[0][0].present) > 0;
const tableExists = (connection, database, table) => exists(
    connection,
    'SELECT COUNT(*) AS present FROM information_schema.tables WHERE table_schema=? AND table_name=?',
    [database, table]
);
const quote = database => `\`${database.replace(/`/g, '``')}\``;

const up = async (connection, { database }) => {
    const db = quote(database);

    if (!await tableExists(connection, database, 'inventory_adjustments')) {
        await connection.query(`CREATE TABLE ${db}.inventory_adjustments (
            id INT NOT NULL AUTO_INCREMENT,
            adjustment_code VARCHAR(50) NULL,
            branch_id INT NOT NULL,
            adjusted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            reason VARCHAR(500) NULL,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            deleted_at TIMESTAMP NULL DEFAULT NULL,
            created_by VARCHAR(100) NULL,
            updated_by VARCHAR(100) NULL,
            deleted_by VARCHAR(100) NULL,
            PRIMARY KEY (id),
            KEY idx_inv_adj_branch_date (branch_id, adjusted_at, deleted_at),
            CONSTRAINT fk_inv_adj_branch FOREIGN KEY (branch_id) REFERENCES ${db}.branches (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }

    if (!await tableExists(connection, database, 'inventory_adjustment_items')) {
        await connection.query(`CREATE TABLE ${db}.inventory_adjustment_items (
            id INT NOT NULL AUTO_INCREMENT,
            adjustment_id INT NOT NULL,
            product_id INT NOT NULL,
            product_name VARCHAR(255) NOT NULL,
            old_quantity INT NOT NULL,
            new_quantity INT NOT NULL,
            difference INT NOT NULL,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            deleted_at TIMESTAMP NULL DEFAULT NULL,
            created_by VARCHAR(100) NULL,
            updated_by VARCHAR(100) NULL,
            deleted_by VARCHAR(100) NULL,
            PRIMARY KEY (id),
            KEY idx_inv_adj_items_adj (adjustment_id, deleted_at),
            KEY idx_inv_adj_items_product (product_id),
            CONSTRAINT fk_inv_adj_items_adj FOREIGN KEY (adjustment_id) REFERENCES ${db}.inventory_adjustments (id),
            CONSTRAINT fk_inv_adj_items_product FOREIGN KEY (product_id) REFERENCES ${db}.products (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
};

const verify = async (connection, { database }) => {
    for (const table of ['inventory_adjustments', 'inventory_adjustment_items']) {
        if (!await tableExists(connection, database, table)) {
            throw new Error(`Missing table ${table} after migration.`);
        }
    }
};

module.exports = { id, up, verify };
