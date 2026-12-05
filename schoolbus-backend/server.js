
const express = require('express');
const cors = require('cors');
const http = require('http');
const socketio = require('socket.io');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');

dotenv.config();

const pool = require('./db');

// ============================================================
// ROUTES
// ============================================================
const authRoutes = require('./routes/authRoutes');
const busRoutes = require('./routes/busRoutes');
const studentRoutes = require('./routes/studentRoutes');
const stopRoutes = require('./routes/stopRoutes');
const alertRoutes = require('./routes/alertRoutes');
const driverRoutes = require('./routes/driverRoutes');
const adminRoutes = require('./routes/adminRoutes');
const tripRoutes = require('./routes/tripRoutes');
const parentRoutes = require('./routes/parentRoutes');
const locationRoutes = require('./routes/locationRoutes');
const studentEventRoutes = require('./routes/studentEventRoutes');
const aiRoutes = require('./routes/aiRoutes');
const chatRoutes = require('./routes/chatRoutes');

// ============================================================
// EXPRESS + HTTP + SOCKET.IO
// ============================================================
const app = express();
const server = http.createServer(app);

// ============================================================
// CORS — LOCALHOST + PRODUCTION URL(S)
// ============================================================
const ALLOWED_ORIGINS = [
    'http://localhost:5173',
    'http://localhost:3000',
    'http://localhost:5000',
    process.env.CLIENT_URL,
    process.env.CLIENT_URL_2,
].filter(Boolean);

const corsOptions = {
    origin: (origin, callback) => {
        // Allow non-browser requests (curl, Postman, mobile)
        if (!origin) return callback(null, true);

        if (ALLOWED_ORIGINS.includes(origin)) {
            return callback(null, true);
        }

        // Allow Vercel preview deployments
        if (origin.endsWith('.vercel.app')) {
            return callback(null, true);
        }

        console.warn(`⚠️ Blocked CORS origin: ${origin}`);
        return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
};

const io = socketio(server, {
    cors: corsOptions,
});

app.set('io', io);

// ============================================================
// STARTUP CLEANUP — RETRY ON DATABASE FAILURE
// ============================================================
(async () => {
    let attempts = 0;
    const maxAttempts = 5;

    while (attempts < maxAttempts) {
        try {
            const { rowCount } = await pool.query(`
                UPDATE buses
                SET status = 'active'
                WHERE status = 'on_route'
                  AND id NOT IN (
                    SELECT DISTINCT bus_id
                    FROM trips
                    WHERE status = 'in_progress'
                      AND bus_id IS NOT NULL
                  )
            `);

            if (rowCount > 0) {
                console.log(
                    `🔄 Reset ${rowCount} stale bus(es) to 'active'`
                );
            } else {
                console.log('✅ Bus statuses are in sync');
            }

            break;
        } catch (err) {
            attempts++;

            console.error(
                `❌ Bus reset failed (attempt ${attempts}/${maxAttempts}):`,
                err.message
            );

            if (attempts >= maxAttempts) {
                console.error('⛔ Giving up on bus reset');
                break;
            }

            await new Promise(resolve => setTimeout(resolve, 3000));
        }
    }
})();

// ============================================================
// MIDDLEWARE
// ============================================================
app.use(cors(corsOptions));

app.use(express.json({ limit: '10mb' }));

app.use(express.urlencoded({
    extended: true,
    limit: '10mb',
}));

// ============================================================
// API ROUTES
// ============================================================
app.use('/api/auth', authRoutes);
app.use('/api/buses', busRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/stops', stopRoutes);
app.use('/api/alerts', alertRoutes);
app.use('/api/drivers', driverRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/trips', tripRoutes);
app.use('/api/parent', parentRoutes);
app.use('/api/buses', locationRoutes);
app.use('/api/students', studentEventRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/chat', chatRoutes);

// ============================================================
// HEALTH CHECK
// ============================================================
app.get('/api/health', (req, res) => {
    const rooms = Array.from(
        io.sockets.adapter.rooms.keys()
    ).filter(room => room.length > 0);

    res.json({
        status: 'OK',
        message: 'SchoolBus Shield API is running',
        timestamp: new Date().toISOString(),
        websocket: 'connected',
        clients: io.engine?.clientsCount || 0,

        // Return room count instead of exposing room names
        rooms: rooms.length,
    });
});

// ============================================================
// ROOT ROUTE
// ============================================================
app.get('/', (req, res) => {
    res.status(200).json({
        status: 'ok',
        name: 'SchoolBus Shield API',
        version: '3.1.0',
        timestamp: new Date().toISOString(),
    });
});

// ============================================================
// 404 HANDLER
// ============================================================
app.use((req, res) => {
    res.status(404).json({
        message: 'Route not found',
        path: req.originalUrl,
    });
});

// ============================================================
// GLOBAL ERROR HANDLER
// ============================================================
app.use((err, req, res, next) => {
    console.error('❌ Error:', err.message);

    res.status(err.status || 500).json({
        message: err.message || 'Internal server error',
        ...(process.env.NODE_ENV === 'development' && {
            stack: err.stack,
        }),
    });
});

// ============================================================
// HELPER FUNCTIONS
// ============================================================

// Validate a positive integer ID
const isValidId = (value) => {
    const id = Number(value);

    return Number.isSafeInteger(id) && id > 0;
};

// Check whether a room is reserved for privileged system use
const isReservedRoom = (room) => {
    return (
        room === 'admin' ||
        room === 'police' ||
        room.startsWith('bus-') ||
        room.startsWith('user-')
    );
};

// ============================================================
// SOCKET.IO AUTHENTICATION MIDDLEWARE
// ============================================================
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth?.token;

        // Reject connections without a token
        if (!token) {
            console.warn('⚠️ Socket connection rejected: missing token');

            return next(new Error('Authentication required'));
        }

        if (!process.env.JWT_SECRET) {
            console.error('❌ JWT_SECRET is missing');

            return next(new Error('Server authentication configuration error'));
        }

        // Verify JWT
        const decoded = jwt.verify(
            token,
            process.env.JWT_SECRET
        );

        if (!decoded?.id || !isValidId(decoded.id)) {
            return next(new Error('Invalid authentication token'));
        }

        // Load authenticated user and assigned bus
        const result = await pool.query(
            `SELECT
                u.id,
                u.full_name,
                u.email,
                u.role,
                b.id AS bus_id
             FROM users u
             LEFT JOIN buses b
                ON b.driver_id = u.id
             WHERE u.id = $1`,
            [decoded.id]
        );

        if (result.rows.length === 0) {
            return next(new Error('User not found'));
        }

        socket.user = result.rows[0];

        console.log(
            `🔐 Authenticated socket: ${socket.user.full_name} ` +
            `(${socket.user.role})` +
            `${socket.user.bus_id ? ` [bus ${socket.user.bus_id}]` : ''}`
        );

        return next();

    } catch (err) {
        console.error('❌ Socket authentication failed:', err.message);

        return next(new Error('Invalid or expired authentication token'));
    }
});

// ============================================================
// SOCKET.IO CONNECTION HANDLER
// ============================================================
io.on('connection', async (socket) => {
    const user = socket.user;

    console.log(
        `🔌 Client connected: ${socket.id} | ` +
        `${user.full_name} | ${user.role}`
    );

    // ========================================================
    // AUTOMATIC ROOM JOINING BY USER ROLE
    // ========================================================
    try {
        // Every authenticated user joins their personal room
        socket.join(`user-${user.id}`);

        console.log(
            `💬 User ${user.full_name} joined user-${user.id}`
        );

        // ----------------------------------------------------
        // ADMIN
        // ----------------------------------------------------
        if (user.role === 'admin') {
            socket.join('admin');

            console.log(
                `🔧 Admin ${user.full_name} joined admin room`
            );
        }

        // ----------------------------------------------------
        // POLICE
        // ----------------------------------------------------
        else if (user.role === 'police') {
            socket.join('police');

            console.log(
                `👮 Police ${user.full_name} joined police room`
            );
        }

        // ----------------------------------------------------
        // DRIVER
        // ----------------------------------------------------
        else if (user.role === 'driver') {
            if (user.bus_id) {
                socket.join(`bus-${user.bus_id}`);

                console.log(
                    `🚌 Driver ${user.full_name} joined bus-${user.bus_id}`
                );
            } else {
                console.log(
                    `⚠️ Driver ${user.full_name} has no bus assigned`
                );
            }
        }

        // ----------------------------------------------------
        // PARENT — JOIN ALL BUSES OF THEIR CHILDREN
        // ----------------------------------------------------
        else if (user.role === 'parent') {
            const result = await pool.query(
                `SELECT DISTINCT bus_id
                 FROM students
                 WHERE parent_id = $1
                   AND bus_id IS NOT NULL`,
                [user.id]
            );

            if (result.rows.length === 0) {
                console.log(
                    `⚠️ Parent ${user.full_name} has no children assigned`
                );
            } else {
                result.rows.forEach(row => {
                    socket.join(`bus-${row.bus_id}`);

                    console.log(
                        `👨‍👩‍👧 Parent ${user.full_name} joined bus-${row.bus_id}`
                    );
                });
            }
        }

        // Send authentication confirmation
        socket.emit('authenticated', {
            user: {
                id: user.id,
                full_name: user.full_name,
                role: user.role,
            },
            rooms: Array.from(socket.rooms).filter(
                room => room !== socket.id
            ),
        });

    } catch (err) {
        console.error(
            '❌ Error during automatic room joining:',
            err
        );
    }

    // ========================================================
    // MANUAL PARENT ROOM JOIN
    // ========================================================
    socket.on('join-parent-room', async (parentId) => {
        try {
            // Only a parent can request their own parent room
            if (user.role !== 'parent') {
                return socket.emit('error', {
                    message: 'Only parents can join this room',
                });
            }

            if (
                !isValidId(parentId) ||
                Number(parentId) !== Number(user.id)
            ) {
                return socket.emit('error', {
                    message: 'Unauthorized parent room request',
                });
            }

            const result = await pool.query(
                `SELECT DISTINCT bus_id
                 FROM students
                 WHERE parent_id = $1
                   AND bus_id IS NOT NULL`,
                [user.id]
            );

            const rooms = [];

            result.rows.forEach(row => {
                const roomName = `bus-${row.bus_id}`;

                socket.join(roomName);

                rooms.push(roomName);

                console.log(
                    `👨‍👩‍👧 Parent ${user.id} joined ${roomName}`
                );
            });

            socket.emit('joined-rooms', rooms);

        } catch (err) {
            console.error(
                '❌ Error joining parent rooms:',
                err
            );

            socket.emit('error', {
                message: 'Failed to join parent rooms',
            });
        }
    });

    // ========================================================
    // MANUAL BUS ROOM JOIN — ROLE AUTHORIZATION
    // ========================================================
    socket.on('join-bus-room', async (busId) => {
        try {
            if (!isValidId(busId)) {
                return socket.emit('error', {
                    message: 'Invalid bus ID',
                });
            }

            const requestedBusId = Number(busId);

            let authorized = false;

            // Admin and police can access bus rooms
            if (
                user.role === 'admin' ||
                user.role === 'police'
            ) {
                authorized = true;
            }

            // Driver can access only their assigned bus
            else if (user.role === 'driver') {
                const result = await pool.query(
                    `SELECT id
                     FROM buses
                     WHERE id = $1
                       AND driver_id = $2`,
                    [requestedBusId, user.id]
                );

                authorized = result.rows.length > 0;
            }

            // Parent can access only a bus assigned to their child
            else if (user.role === 'parent') {
                const result = await pool.query(
                    `SELECT id
                     FROM students
                     WHERE parent_id = $1
                       AND bus_id = $2
                     LIMIT 1`,
                    [user.id, requestedBusId]
                );

                authorized = result.rows.length > 0;
            }

            if (!authorized) {
                console.warn(
                    `⚠️ Unauthorized bus room request: ` +
                    `${user.full_name} → bus-${requestedBusId}`
                );

                return socket.emit('error', {
                    message: 'You are not authorized to join this bus room',
                });
            }

            const roomName = `bus-${requestedBusId}`;

            socket.join(roomName);

            console.log(
                `🚌 ${user.full_name} joined ${roomName}`
            );

            socket.emit('joined-bus-room', roomName);

        } catch (err) {
            console.error('❌ Error joining bus room:', err);

            socket.emit('error', {
                message: 'Failed to join bus room',
            });
        }
    });

    // ========================================================
    // POLICE ROOM JOIN
    // ========================================================
    socket.on('join-police-room', () => {
        if (
            user.role !== 'police' &&
            user.role !== 'admin'
        ) {
            return socket.emit('error', {
                message: 'Unauthorized police room access',
            });
        }

        socket.join('police');

        socket.emit('joined-police-room', true);
    });

    // ========================================================
    // ADMIN ROOM JOIN
    // ========================================================
    socket.on('join-admin-room', () => {
        if (user.role !== 'admin') {
            return socket.emit('error', {
                message: 'Unauthorized admin room access',
            });
        }

        socket.join('admin');

        socket.emit('joined-admin-room', true);
    });

    // ========================================================
    // GENERIC CHAT ROOM JOIN
    // ========================================================
    // Kept for compatibility with existing chat clients.
    // Reserved system rooms cannot be joined through this event.
    socket.on('join-room', (room) => {
        if (typeof room !== 'string' || !room.trim()) {
            return;
        }

        const roomName = room.trim();

        if (roomName.length > 150) {
            return;
        }

        if (isReservedRoom(roomName)) {
            console.warn(
                `⚠️ Blocked generic room join: ${user.full_name} → ${roomName}`
            );

            return socket.emit('error', {
                message: 'This room requires authorized access',
            });
        }

        socket.join(roomName);

        console.log(
            `📦 ${user.full_name} joined chat room: ${roomName}`
        );
    });

    // ========================================================
    // GENERIC CHAT ROOM LEAVE
    // ========================================================
    socket.on('leave-room', (room) => {
        if (typeof room !== 'string' || !room.trim()) {
            return;
        }

        const roomName = room.trim();

        if (
            roomName.length > 150 ||
            isReservedRoom(roomName)
        ) {
            return;
        }

        socket.leave(roomName);

        console.log(
            `📦 ${user.full_name} left chat room: ${roomName}`
        );
    });

    // ========================================================
    // SOCKET PING
    // ========================================================
    socket.on('ping', (callback) => {
        if (typeof callback === 'function') {
            callback({
                pong: true,
                timestamp: new Date().toISOString(),
            });
        }
    });

    // ========================================================
    // DRIVER BUS REASSIGNMENT
    // ========================================================
    socket.on('refresh-driver-bus', async () => {
        if (user.role !== 'driver') {
            return;
        }

        try {
            const result = await pool.query(
                `SELECT id
                 FROM buses
                 WHERE driver_id = $1`,
                [user.id]
            );

            // Remove old bus room memberships
            for (const room of socket.rooms) {
                if (room.startsWith('bus-')) {
                    socket.leave(room);
                }
            }

            if (result.rows[0]) {
                const busId = result.rows[0].id;

                socket.join(`bus-${busId}`);

                socket.user.bus_id = busId;

                socket.emit('driver-bus-refreshed', {
                    bus_id: busId,
                });

                console.log(
                    `🔄 Driver ${user.full_name} joined bus-${busId}`
                );
            } else {
                socket.user.bus_id = null;

                socket.emit('driver-bus-refreshed', {
                    bus_id: null,
                });

                console.log(
                    `⚠️ Driver ${user.full_name} has no bus assigned`
                );
            }

        } catch (err) {
            console.error(
                '❌ refresh-driver-bus:',
                err
            );
        }
    });

    // ========================================================
    // POLICE LIVE ACTION RELAY
    // ========================================================

    // --------------------------------------------------------
    // POLICE ACKNOWLEDGE ALERT
    // --------------------------------------------------------
    socket.on('police-acknowledge', (data = {}) => {
        if (
            user.role !== 'police' &&
            user.role !== 'admin'
        ) {
            return;
        }

        if (!isValidId(data.alertId)) {
            return;
        }

        const payload = {
            id: data.alertId,
            alert_id: data.alertId,
            status: 'acknowledged',
            acknowledged_by: user.id,
            acknowledged_by_name: user.full_name,
            acknowledged_at: new Date().toISOString(),
        };

        io.to('admin').emit(
            'alert-acknowledged',
            payload
        );

        io.to('police').emit(
            'alert-acknowledged',
            payload
        );

        console.log(
            `👮✅ ${user.full_name} acknowledged alert ${data.alertId}`
        );
    });

    // --------------------------------------------------------
    // POLICE RESPONDING
    // --------------------------------------------------------
    socket.on('police-responding', (data = {}) => {
        if (
            user.role !== 'police' &&
            user.role !== 'admin'
        ) {
            return;
        }

        if (!isValidId(data.alertId)) {
            return;
        }

        const payload = {
            id: data.alertId,
            alert_id: data.alertId,
            status: 'responding',
            responded_by: user.id,
            responded_by_name: user.full_name,
            eta_minutes: data.eta_minutes || null,
            responded_at: new Date().toISOString(),
        };

        io.to('admin').emit(
            'alert-responding',
            payload
        );

        io.to('police').emit(
            'alert-responding',
            payload
        );

        console.log(
            `👮🚔 ${user.full_name} responding to alert ${data.alertId}`
        );
    });

    // --------------------------------------------------------
    // POLICE RESOLVED ALERT
    // --------------------------------------------------------
    socket.on('police-resolved', (data = {}) => {
        if (
            user.role !== 'police' &&
            user.role !== 'admin'
        ) {
            return;
        }

        if (!isValidId(data.alertId)) {
            return;
        }

        const payload = {
            id: data.alertId,
            alert_id: data.alertId,
            bus_id: data.busId,
            status: 'resolved',
            resolved_by: user.id,
            resolved_by_name: user.full_name,
            outcome: data.outcome || '',
            resolved_at: new Date().toISOString(),
        };

        io.to('admin').emit(
            'alert-resolved',
            payload
        );

        io.to('police').emit(
            'alert-resolved',
            payload
        );

        if (isValidId(data.busId)) {
            io.to(`bus-${Number(data.busId)}`).emit(
                'alert-resolved',
                payload
            );
        }

        console.log(
            `👮🏁 ${user.full_name} resolved alert ${data.alertId}`
        );
    });

    // --------------------------------------------------------
    // POLICE STATUS
    // --------------------------------------------------------
    socket.on('police-status', (data = {}) => {
        if (user.role !== 'police') {
            return;
        }

        if (typeof data.status !== 'string') {
            return;
        }

        io.to('admin').emit('police-status', {
            unitId: user.id,
            officer_name: user.full_name,
            status: data.status,
            timestamp: new Date().toISOString(),
        });
    });

    // --------------------------------------------------------
    // POLICE LOCATION
    // --------------------------------------------------------
    socket.on('police-location', (data = {}) => {
        if (user.role !== 'police') {
            return;
        }

        const latitude = Number(data.latitude);
        const longitude = Number(data.longitude);

        if (
            !Number.isFinite(latitude) ||
            !Number.isFinite(longitude) ||
            latitude < -90 ||
            latitude > 90 ||
            longitude < -180 ||
            longitude > 180
        ) {
            return;
        }

        io.to('admin').emit('police-location', {
            unitId: user.id,
            officer_name: user.full_name,
            latitude,
            longitude,
            timestamp: new Date().toISOString(),
        });
    });

    // ========================================================
    // DISCONNECT
    // ========================================================
    socket.on('disconnect', (reason) => {
        console.log(
            `🔌 Disconnected: ${socket.id} | ` +
            `${user.full_name} | ${reason}`
        );
    });
});

// ============================================================
// START SERVER
// ============================================================
const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log('📡 Health check: /api/health');
    console.log('🔌 WebSocket ready');
    console.log(
        `🌍 Environment: ${process.env.NODE_ENV || 'development'}`
    );
});

// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================
const gracefulShutdown = () => {
    console.log('🛑 Shutting down gracefully...');

    io.close(() => {
        console.log('🔌 WebSocket closed');

        server.close(() => {
            console.log('✅ Server closed');

            pool.end(() => {
                console.log('📦 Database connection closed');
                process.exit(0);
            });
        });
    });
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
