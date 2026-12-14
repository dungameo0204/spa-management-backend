const mysql = require('mysql2/promise');

// 1. Cấu hình cơ bản (Lấy từ file .env)
const dbConfig = {
    host: process.env.DB_HOST,
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    // pool settings để tối ưu hiệu suất, tái sử dụng kết nối
    waitForConnections: true,
    connectionLimit: 20,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
};

// 2. Tạo kết nối CỐ ĐỊNH đến Database Hệ Thống (Master)
// Nơi chứa bảng `tenants` và `users`
const masterPool = mysql.createPool({
    ...dbConfig,
    database: process.env.DB_SYSTEM_NAME
});

// 3. Cache tên database theo tenantId (TTL 60 giây) để tránh truy vấn lặp bảng tenants trên mọi API
const TENANT_DB_CACHE_TTL_MS = 60 * 1000;
const tenantDbCache = new Map();
let tenantDbCacheVersion = 0;

const invalidateTenantDbCache = (tenantId) => {
    tenantDbCacheVersion += 1;
    if (tenantId === undefined || tenantId === null) {
        tenantDbCache.clear();
        return;
    }
    tenantDbCache.delete(Number(tenantId));
};

// HÀM MỚI: Lấy tên Database của từng Spa (có cache 60 giây)
const getTenantDbName = async (tenantId) => {
    const key = Number(tenantId);
    const now = Date.now();
    const cached = tenantDbCache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.dbName;
    }

    const versionBeforeQuery = tenantDbCacheVersion;
    // Chỉ định rõ db_system_master.tenants để không bao giờ bị nhầm
    const [tenants] = await masterPool.query(
        'SELECT database_name FROM db_system_master.tenants WHERE id = ? AND deleted_at IS NULL',
        [tenantId]
    );

    if (tenants.length === 0) {
        tenantDbCache.delete(key);
        throw new Error('Spa không tồn tại hoặc đã bị khóa!');
    }

    const dbName = tenants[0].database_name; // Ví dụ trả về: "db_spa_1234_abcd"
    if (versionBeforeQuery === tenantDbCacheVersion) {
        tenantDbCache.set(key, { dbName, expiresAt: Date.now() + TENANT_DB_CACHE_TTL_MS });
    }
    return dbName;
};

module.exports = {
    masterPool,
    getTenantDbName,
    invalidateTenantDbCache
};