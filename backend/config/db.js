import db from '../db/odm.js';

// First non-blank value among the given environment variables.
function env(...names) {
    for (const name of names) {
        const value = process.env[name]?.trim();
        if (value) return value;
    }
    return undefined;
}

// MySQL settings, from either a single URL (DATABASE_URL / MYSQL_URL,
// mysql://user:password@host:port/database) or separate variables
// (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, or their MYSQL_* forms).
export function mysqlConfig() {
    const url = env('DATABASE_URL', 'MYSQL_URL');
    if (url) return url;

    const database = env('DB_NAME', 'DB_DATABASE', 'MYSQL_DATABASE');
    const user = env('DB_USER', 'DB_USERNAME', 'MYSQL_USER');
    if (!database || !user) return null;

    return {
        host: env('DB_HOST', 'MYSQL_HOST') || 'localhost',
        port: Number(env('DB_PORT', 'MYSQL_PORT') || 3306),
        user,
        password: env('DB_PASSWORD', 'DB_PASS', 'MYSQL_PASSWORD') ?? '',
        database,
    };
}

const connectDB = async () => {
    const config = mysqlConfig();
    if (!config) {
        throw new Error(
            'MySQL settings are required. Set DATABASE_URL, or DB_NAME, DB_USER and DB_PASSWORD (and DB_HOST if not localhost).'
        );
    }
    try {
        await db.connect(config);
        console.log('MySQL connected');
    } catch (error) {
        // Driver messages can name the user and host, so log only the error
        // code: it tells a wrong password (ER_ACCESS_DENIED_ERROR) from a
        // missing database (ER_BAD_DB_ERROR) or an unreachable server
        // (ECONNREFUSED / ETIMEDOUT) without exposing credentials.
        const detail = [error?.code, error?.errno].filter(Boolean).join(' / ');
        throw new Error(`MySQL connection failed (${detail || 'unknown error'}). Check the database name, user, password and host.`);
    }
};

export default connectDB;
