import bcrypt from 'bcryptjs';
import { User } from '../models.js';

// Creates the first admin account from ADMIN_EMAIL and ADMIN_PASSWORD when no
// admin exists yet, so a fresh database can be logged into. Creating users
// needs an admin login, so the first admin cannot be made through the API.
// Once any admin exists this does nothing, and the variables can be removed.
export default async function ensureInitialAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return null;

  try {
    if (await User.findOne({ role: 'admin' })) {
      console.log('Initial admin: an admin already exists; ADMIN_EMAIL and ADMIN_PASSWORD can be removed.');
      return null;
    }
    if (await User.findOne({ email })) {
      console.error(`Initial admin: ${email} already belongs to a non-admin user; no admin was created.`);
      return null;
    }
    const admin = new User({
      name: process.env.ADMIN_NAME?.trim() || 'Admin',
      email,
      password: await bcrypt.hash(password, 10),
      role: 'admin',
      phone_number: process.env.ADMIN_PHONE?.trim() || 'N/A',
    });
    await admin.save();
    console.log(`Initial admin created: ${email}`);
    return admin;
  } catch (error) {
    // Never block startup over this; report it and carry on.
    console.error(`Initial admin could not be created: ${error.message}`);
    return null;
  }
}
