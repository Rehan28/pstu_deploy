import fs from 'node:fs';
import db from '../db/odm.js';

// Where MySQL usually puts its local socket on cPanel and Linux hosts.
const SOCKET_PATHS = ['/var/lib/mysql/mysql.sock', '/var/run/mysqld/mysqld.sock', '/tmp/mysql.sock'];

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

// Ways to reach the server, best first. For a local server: the socket
// file (what MySQL's own "localhost" means), then 127.0.0.1 — Node resolves
// "localhost" to IPv6 ::1 first, where cPanel's MySQL does not listen.
export function connectionTargets(config, socketExists = fs.existsSync) {
    if (typeof config === 'string') return [{ config, label: 'DATABASE_URL' }];
    const socket = env('DB_SOCKET', 'MYSQL_SOCKET');
    if (socket) return [{ config: { ...config, socketPath: socket }, label: `socket ${socket}` }];
    if (!['localhost', '127.0.0.1', '::1'].includes(config.host)) {
        return [{ config, label: `${config.host}:${config.port}` }];
    }
    const targets = SOCKET_PATHS.filter((p) => socketExists(p)).map((p) => ({
        config: { ...config, socketPath: p },
        label: `socket ${p}`,
    }));
    targets.push({ config: { ...config, host: '127.0.0.1' }, label: `127.0.0.1:${config.port}` });
    return targets;
}

const connectDB = async () => {
    const config = mysqlConfig();
    if (!config) {
        throw new Error(
            'MySQL settings are required. Set DATABASE_URL, or DB_NAME, DB_USER and DB_PASSWORD (and DB_HOST if not localhost).'
        );
    }
    // Driver messages can name the user, so log only the error code: it
    // tells a wrong password (ER_ACCESS_DENIED_ERROR) from a missing
    // database (ER_BAD_DB_ERROR) or an unreachable server (ECONNREFUSED,
    // ENOENT for a socket) without exposing credentials.
    const failures = [];
    for (const { config: target, label } of connectionTargets(config)) {
        try {
            await db.connect(target);
            console.log(`MySQL connected (${label})`);
            return;
        } catch (error) {
            const detail = [error?.code, error?.errno].filter(Boolean).join(' / ') || 'unknown error';
            failures.push(`${label}: ${detail}`);
            // Wrong credentials or database name will not improve elsewhere.
            if (/^ER_/.test(error?.code || '')) break;
        }
    }
    throw new Error(`MySQL connection failed (${failures.join('; ')}). Check the database name, user, password and host.`);
};

export default connectDB;
