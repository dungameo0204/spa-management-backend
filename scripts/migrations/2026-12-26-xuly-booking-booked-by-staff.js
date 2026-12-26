const id = '2026-12-26-xuly-booking-booked-by-staff';

const quote = (database, table) => `\`${database.replace(/`/g, '``')}\`.\`${table.replace(/`/g, '``')}\``;
const columnExists = async (connection, database, table, column) => Number((await connection.query(
    'SELECT COUNT(*) AS present FROM information_schema.columns WHERE table_schema=? AND table_name=? AND column_name=?',
    [database, table, column]
))[0][0].present);

const up = async (connection, { database }) => {
    const bookingsTable = quote(database, 'customer_bookings');
    if (!await columnExists(connection, database, 'customer_bookings', 'booked_by_staff')) {
        await connection.query(
            `ALTER TABLE ${bookingsTable} ADD COLUMN \`booked_by_staff\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL`
        );
    }
};

const verify = async (connection, { database }) => {
    if (!await columnExists(connection, database, 'customer_bookings', 'booked_by_staff')) {
        throw new Error('Missing customer_bookings.booked_by_staff after migration.');
    }
};

module.exports = { id, up, verify };
