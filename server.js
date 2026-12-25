require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

function getDistanceInMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Exact Addis Ababa Time (UTC + 3 hours) formatted as 'YYYY-MM-DD HH:MM:SS'
function getAddisTimestampString() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const addis = new Date(utcMs + 3 * 3600000);
  const y = addis.getFullYear();
  const m = String(addis.getMonth() + 1).padStart(2, '0');
  const d = String(addis.getDate()).padStart(2, '0');
  const hh = String(addis.getHours()).padStart(2, '0');
  const mm = String(addis.getMinutes()).padStart(2, '0');
  const ss = String(addis.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

function getAddisDateString() {
  return getAddisTimestampString().split(' ')[0];
}

function getPunctualityStatus(shiftStartStr = '08:30') {
  const [shiftHour, shiftMin] = shiftStartStr.split(':').map(Number);
  const timePart = getAddisTimestampString().split(' ')[1];
  const [currentHour, currentMin] = timePart.split(':').map(Number);

  if (currentHour > shiftHour || (currentHour === shiftHour && currentMin > shiftMin)) {
    return 'Late';
  }
  return 'On Time';
}

// 1. Login
app.post('/api/login', async (req, res) => {
  const { full_name, password } = req.body;
  try {
    const result = await pool.query(
      'SELECT id, full_name, email, role FROM users WHERE LOWER(full_name) = LOWER($1) AND password = $2',
      [full_name, password]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid full name or password.' });
    }
    res.json({ user: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error during login.' });
  }
});

// 2. Admin: Employees CRUD
app.post('/api/admin/employees', async (req, res) => {
  const { full_name, email, password } = req.body;
  if (!full_name || !email || !password) {
    return res.status(400).json({ error: 'All fields are required.' });
  }
  try {
    await pool.query(
      'INSERT INTO users (full_name, email, password, role) VALUES ($1, $2, $3, $4)',
      [full_name, email, password, 'employee']
    );
    res.json({ message: 'Employee registered successfully.' });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Email already exists.' });
    }
    res.status(500).json({ error: 'Failed to register employee.' });
  }
});

app.get('/api/admin/employees', async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT id, full_name, email FROM users WHERE role = 'employee' ORDER BY id DESC"
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load employees.' });
  }
});

app.delete('/api/admin/employees/:id', async (req, res) => {
  try {
    await pool.query("DELETE FROM users WHERE id = $1 AND role = 'employee'", [req.params.id]);
    res.json({ message: 'Employee deleted.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete employee.' });
  }
});

// 3. Admin: Summary Stats
app.get('/api/admin/stats', async (req, res) => {
  try {
    const todayStr = getAddisDateString();
    const totalEmpRes = await pool.query("SELECT COUNT(*) FROM users WHERE role = 'employee'");
    const todayPresentRes = await pool.query(
      'SELECT COUNT(DISTINCT user_id) FROM attendance WHERE DATE(check_in_time) = $1',
      [todayStr]
    );
    const todayLateRes = await pool.query(
      "SELECT COUNT(DISTINCT user_id) FROM attendance WHERE status = 'Late' AND DATE(check_in_time) = $1",
      [todayStr]
    );

    const totalEmployees = parseInt(totalEmpRes.rows[0].count);
    const presentToday = parseInt(todayPresentRes.rows[0].count);
    const lateToday = parseInt(todayLateRes.rows[0].count);
    const absentToday = Math.max(0, totalEmployees - presentToday);

    res.json({ totalEmployees, presentToday, lateToday, absentToday });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load summary stats.' });
  }
});

// 4. Office & Shift Settings
app.get('/api/office', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM office_locations LIMIT 1');
    res.json(result.rows[0] || {});
  } catch (err) {
    res.status(500).json({ error: 'Failed to load office location.' });
  }
});

app.put('/api/admin/office', async (req, res) => {
  const { branch_name, latitude, longitude, allowed_radius, shift_start_time } = req.body;
  try {
    await pool.query(
      'UPDATE office_locations SET branch_name = $1, latitude = $2, longitude = $3, allowed_radius = $4, shift_start_time = $5 WHERE id = (SELECT id FROM office_locations LIMIT 1)',
      [branch_name, latitude, longitude, allowed_radius, shift_start_time || '08:30']
    );
    res.json({ message: 'Office geofence & shift settings updated.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update office settings.' });
  }
});

// 5. Admin: Active & Archived Attendance Logs
app.get('/api/admin/attendance', async (req, res) => {
  const showArchived = req.query.archived === 'true';
  try {
    const result = await pool.query(`
      SELECT a.id, u.full_name, u.email, a.check_in_time, a.check_out_time, a.distance_meters, a.status, COALESCE(a.is_archived, FALSE) AS is_archived
      FROM attendance a
      JOIN users u ON a.user_id = u.id
      WHERE COALESCE(a.is_archived, FALSE) = $1
      ORDER BY a.check_in_time DESC
    `, [showArchived]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch attendance logs.' });
  }
});

app.delete('/api/admin/attendance', async (req, res) => {
  const { beforeDate } = req.query;
  try {
    if (beforeDate) {
      const result = await pool.query(
        'UPDATE attendance SET is_archived = TRUE WHERE COALESCE(is_archived, FALSE) = FALSE AND DATE(check_in_time) < $1',
        [beforeDate]
      );
      return res.json({ message: `Cleared ${result.rowCount} record(s) from dashboard & saved to Excel Archive.` });
    } else {
      await pool.query('UPDATE attendance SET is_archived = TRUE WHERE COALESCE(is_archived, FALSE) = FALSE');
      return res.json({ message: 'Dashboard logs cleared & saved to Permanent Excel Archive!' });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to archive attendance records.' });
  }
});

// 6. Employee: Check-In & Check-Out
app.post('/api/employee/checkin', async (req, res) => {
  const { user_id, userLat, userLng } = req.body;
  if (!user_id || !userLat || !userLng) {
    return res.status(400).json({ error: 'Location data is required.' });
  }

  try {
    const todayStr = getAddisDateString();
    const existingCheck = await pool.query(
      'SELECT id FROM attendance WHERE user_id = $1 AND DATE(check_in_time) = $2',
      [user_id, todayStr]
    );
    if (existingCheck.rows.length > 0) {
      return res.status(400).json({ error: 'You have already checked in today!' });
    }

    const officeRes = await pool.query('SELECT * FROM office_locations LIMIT 1');
    const office = officeRes.rows[0];
    const distance = getDistanceInMeters(userLat, userLng, office.latitude, office.longitude);

    if (distance > office.allowed_radius) {
      return res.status(403).json({
        error: `Out of office range! Distance: ${Math.round(distance)}m (Allowed: ${office.allowed_radius}m).`
      });
    }

    const status = getPunctualityStatus(office.shift_start_time || '08:30');
    const addisNow = getAddisTimestampString();

    await pool.query(
      'INSERT INTO attendance (user_id, check_in_time, check_in_lat, check_in_lng, distance_meters, status, is_archived) VALUES ($1, $2, $3, $4, $5, $6, FALSE)',
      [user_id, addisNow, userLat, userLng, Math.round(distance), status]
    );

    res.json({ message: `Check-in successful! Status: ${status} (Distance: ${Math.round(distance)}m).` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Check-in failed due to server error.' });
  }
});

app.post('/api/employee/checkout', async (req, res) => {
  const { user_id, userLat, userLng } = req.body;
  try {
    const officeRes = await pool.query('SELECT * FROM office_locations LIMIT 1');
    const office = officeRes.rows[0];
    const distance = getDistanceInMeters(userLat, userLng, office.latitude, office.longitude);

    if (distance > office.allowed_radius) {
      return res.status(403).json({
        error: `Must be within office range to check out! Distance: ${Math.round(distance)}m.`
      });
    }

    const addisNow = getAddisTimestampString();
    const result = await pool.query(
      `UPDATE attendance SET check_out_time = $1 
       WHERE id = (SELECT id FROM attendance WHERE user_id = $2 AND check_out_time IS NULL ORDER BY check_in_time DESC LIMIT 1)`,
      [addisNow, user_id]
    );

    if (result.rowCount === 0) {
      return res.status(400).json({ error: 'No active check-in found to check out.' });
    }

    res.json({ message: 'Check-out successful!' });
  } catch (err) {
    res.status(500).json({ error: 'Check-out failed.' });
  }
});

app.get('/api/employee/attendance/:userId', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT check_in_time, check_out_time, distance_meters, status FROM attendance WHERE user_id = $1 ORDER BY check_in_time DESC',
      [req.params.userId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load history.' });
  }
});

// 7. Change Password (Employee & Admin)
app.put('/api/employee/change-password', async (req, res) => {
  const { user_id, oldPassword, newPassword } = req.body;
  if (!user_id || !oldPassword || !newPassword) {
    return res.status(400).json({ error: 'All password fields are required.' });
  }
  if (newPassword.length < 4) {
    return res.status(400).json({ error: 'New password must be at least 4 characters.' });
  }

  try {
    const userRes = await pool.query('SELECT password FROM users WHERE id = $1', [user_id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if (userRes.rows[0].password !== oldPassword) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    await pool.query('UPDATE users SET password = $1 WHERE id = $2', [newPassword, user_id]);
    res.json({ message: 'Password updated successfully!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update password.' });
  }
});

app.put('/api/admin/change-password', async (req, res) => {
  const { user_id, oldPassword, newPassword } = req.body;
  if (!user_id || !oldPassword || !newPassword) {
    return res.status(400).json({ error: 'All password fields are required.' });
  }
  if (newPassword.length < 4) {
    return res.status(400).json({ error: 'New password must be at least 4 characters.' });
  }

  try {
    const adminRes = await pool.query("SELECT password FROM users WHERE id = $1 AND role = 'admin'", [user_id]);
    if (adminRes.rows.length === 0) {
      return res.status(404).json({ error: 'Admin account not found.' });
    }
    if (adminRes.rows[0].password !== oldPassword) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    await pool.query('UPDATE users SET password = $1 WHERE id = $2', [newPassword, user_id]);
    res.json({ message: 'Admin password updated successfully!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update admin password.' });
  }
});

// 8. Leave / Permission Requests & Notifications
app.post('/api/employee/leaves', async (req, res) => {
  const { user_id, leave_type, start_date, end_date, reason } = req.body;
  if (!user_id || !leave_type || !start_date || !end_date || !reason) {
    return res.status(400).json({ error: 'All leave fields are required.' });
  }
  try {
    await pool.query(
      'INSERT INTO leave_requests (user_id, leave_type, start_date, end_date, reason, is_read_by_emp) VALUES ($1, $2, $3, $4, $5, FALSE)',
      [user_id, leave_type, start_date, end_date, reason]
    );
    res.json({ message: 'Leave request submitted successfully!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to submit leave request.' });
  }
});

app.get('/api/employee/leaves/:userId', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, leave_type, start_date, end_date, reason, status, admin_reply, is_read_by_emp, created_at FROM leave_requests WHERE user_id = $1 ORDER BY created_at DESC',
      [req.params.userId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load leave requests.' });
  }
});

app.put('/api/employee/leaves/mark-read/:userId', async (req, res) => {
  try {
    await pool.query(
      "UPDATE leave_requests SET is_read_by_emp = TRUE WHERE user_id = $1 AND status != 'Pending'",
      [req.params.userId]
    );
    res.json({ message: 'Notifications marked as read.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notifications.' });
  }
});

app.get('/api/admin/leaves', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT l.id, u.full_name, u.email, l.leave_type, l.start_date, l.end_date, l.reason, l.status, l.admin_reply
      FROM leave_requests l
      JOIN users u ON l.user_id = u.id
      ORDER BY l.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load all leave requests.' });
  }
});

app.put('/api/admin/leaves/:id', async (req, res) => {
  const { status, admin_reply } = req.body;
  try {
    await pool.query(
      'UPDATE leave_requests SET status = $1, admin_reply = $2, is_read_by_emp = FALSE WHERE id = $3',
      [status, admin_reply || '-', req.params.id]
    );
    res.json({ message: `Leave request ${status.toLowerCase()}.` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update leave status.' });
  }
});

app.delete('/api/leaves/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM leave_requests WHERE id = $1', [req.params.id]);
    res.json({ message: 'Message deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete message.' });
  }
});

// 9. Admin Announcements & Direct Messages
app.post('/api/admin/announcements', async (req, res) => {
  const { recipient_id, title, message } = req.body;
  if (!title || !message) {
    return res.status(400).json({ error: 'Title and message are required.' });
  }
  const targetId = recipient_id === 'all' || !recipient_id ? null : parseInt(recipient_id);
  try {
    await pool.query(
      'INSERT INTO announcements (recipient_id, title, message) VALUES ($1, $2, $3)',
      [targetId, title, message]
    );
    res.json({ message: targetId ? 'Direct message sent!' : 'Announcement sent to all employees!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to send message.' });
  }
});

app.get('/api/admin/announcements', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT a.id, a.title, a.message, a.created_at, u.full_name AS recipient_name
      FROM announcements a
      LEFT JOIN users u ON a.recipient_id = u.id
      ORDER BY a.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load announcements.' });
  }
});

app.delete('/api/admin/announcements/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM announcements WHERE id = $1', [req.params.id]);
    res.json({ message: 'Announcement deleted.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete announcement.' });
  }
});

app.get('/api/employee/announcements/:userId', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, recipient_id, title, message, created_at FROM announcements WHERE recipient_id IS NULL OR recipient_id = $1 ORDER BY created_at DESC',
      [req.params.userId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load announcements.' });
  }
});
// Admin: Update Profile Name
app.put('/api/admin/update-profile', async (req, res) => {
  const { user_id, newFullName } = req.body;
  if (!user_id || !newFullName) {
    return res.status(400).json({ error: 'New full name is required.' });
  }
  try {
    await pool.query("UPDATE users SET full_name = $1 WHERE id = $2 AND role = 'admin'", [newFullName.trim(), user_id]);
    res.json({ message: 'Admin name updated successfully!', full_name: newFullName.trim() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update admin name.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
