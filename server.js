const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());

// Database connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

// Init database tables
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS employees (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      emp_id VARCHAR(50) UNIQUE NOT NULL,
      department VARCHAR(100),
      role VARCHAR(50) DEFAULT 'employee',
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id SERIAL PRIMARY KEY,
      emp_id VARCHAR(50) NOT NULL,
      name VARCHAR(100),
      type VARCHAR(20) NOT NULL,
      timestamp TIMESTAMP DEFAULT NOW(),
      lat DECIMAL(10,8),
      lng DECIMAL(11,8),
      accuracy DECIMAL(10,2),
      odoo_synced BOOLEAN DEFAULT FALSE
    );

    CREATE TABLE IF NOT EXISTS gps_tracking (
      id SERIAL PRIMARY KEY,
      emp_id VARCHAR(50) NOT NULL,
      lat DECIMAL(10,8) NOT NULL,
      lng DECIMAL(11,8) NOT NULL,
      accuracy DECIMAL(10,2),
      speed DECIMAL(10,2),
      timestamp TIMESTAMP DEFAULT NOW()
    );
  `);
  console.log('✅ Database ready');
}

// ===== ROUTES =====

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Attendance System Server', time: new Date() });
});

// Get all employees
app.get('/api/employees', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM employees ORDER BY name');
    res.json(result.rows);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Add employee
app.post('/api/employees', async (req, res) => {
  const { name, emp_id, department, role } = req.body;
  try {
    const result = await pool.query(
      'INSERT INTO employees (name, emp_id, department, role) VALUES ($1,$2,$3,$4) RETURNING *',
      [name, emp_id, department || 'عام', role || 'employee']
    );
    res.json(result.rows[0]);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Record attendance (check in/out)
app.post('/api/attendance', async (req, res) => {
  const { emp_id, name, type, lat, lng, accuracy } = req.body;
  try {
    const result = await pool.query(
      'INSERT INTO attendance (emp_id, name, type, lat, lng, accuracy) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [emp_id, name, type, lat, lng, accuracy]
    );
    const record = result.rows[0];

    // Broadcast to HR dashboard via WebSocket
    io.emit('attendance_update', record);

    // Try Odoo sync
    if (process.env.ODOO_URL) {
      syncToOdoo(record);
    }

    res.json({ success: true, record });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Get attendance records
app.get('/api/attendance', async (req, res) => {
  const { date, emp_id } = req.query;
  try {
    let query = 'SELECT * FROM attendance';
    let params = [];
    let conditions = [];

    if (date) {
      params.push(date);
      conditions.push(`DATE(timestamp) = $${params.length}`);
    }
    if (emp_id) {
      params.push(emp_id);
      conditions.push(`emp_id = $${params.length}`);
    }

    if (conditions.length) query += ' WHERE ' + conditions.join(' AND ');
    query += ' ORDER BY timestamp DESC LIMIT 200';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Save GPS location (for delivery employees)
app.post('/api/gps', async (req, res) => {
  const { emp_id, lat, lng, accuracy, speed } = req.body;
  try {
    await pool.query(
      'INSERT INTO gps_tracking (emp_id, lat, lng, accuracy, speed) VALUES ($1,$2,$3,$4,$5)',
      [emp_id, lat, lng, accuracy, speed || 0]
    );
    // Broadcast live location to HR dashboard
    io.emit('location_update', { emp_id, lat, lng, accuracy, speed, timestamp: new Date() });
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Get live locations (last known position for each employee)
app.get('/api/gps/live', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT DISTINCT ON (emp_id) emp_id, lat, lng, accuracy, speed, timestamp
      FROM gps_tracking
      WHERE timestamp > NOW() - INTERVAL '1 hour'
      ORDER BY emp_id, timestamp DESC
    `);
    res.json(result.rows);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Get GPS trail for employee (last 8 hours)
app.get('/api/gps/trail/:emp_id', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT lat, lng, speed, timestamp FROM gps_tracking
       WHERE emp_id = $1 AND timestamp > NOW() - INTERVAL '8 hours'
       ORDER BY timestamp ASC`,
      [req.params.emp_id]
    );
    res.json(result.rows);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== ODOO 13 SYNC =====
async function syncToOdoo(record) {
  try {
    const fetch = (await import('node-fetch')).default;
    // Odoo 13 JSON-RPC
    const loginRes = await fetch(`${process.env.ODOO_URL}/web/session/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', method: 'call', id: 1,
        params: {
          db: process.env.ODOO_DB,
          login: process.env.ODOO_USER,
          password: process.env.ODOO_PASS
        }
      })
    });

    const session = await loginRes.json();
    if (!session.result || !session.result.uid) return;

    const checkTime = new Date(record.timestamp).toISOString().replace('T', ' ').split('.')[0];

    await fetch(`${process.env.ODOO_URL}/web/dataset/call_kw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': loginRes.headers.get('set-cookie')
      },
      body: JSON.stringify({
        jsonrpc: '2.0', method: 'call', id: 2,
        params: {
          model: 'hr.attendance',
          method: record.type === 'checkin' ? 'create' : 'write',
          args: [{ check_in: checkTime }],
          kwargs: { context: {} }
        }
      })
    });

    await pool.query('UPDATE attendance SET odoo_synced = TRUE WHERE id = $1', [record.id]);
    console.log('✅ Synced to Odoo:', record.id);
  } catch(e) {
    console.log('⚠️ Odoo sync failed:', e.message);
  }
}

// ===== WEBSOCKET =====
io.on('connection', (socket) => {
  console.log('HR Dashboard connected:', socket.id);
  socket.on('disconnect', () => console.log('Dashboard disconnected:', socket.id));
});

// ===== START =====
const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  await initDB();
  console.log(`🚀 Server running on port ${PORT}`);
});
