
const express = require('express');
const pool = require('../db');
const { verifyToken, checkRole } = require('../middleware/auth');
const router = express.Router();
const { notifyParentsOfBus, notifyOneParent } = require('../utils/notifyParents');

// =============================================
// GET all students
// - admin: sees everyone (can filter by ?bus_id= or ?stop_id=)
// - driver: sees ONLY students on their own bus
// - parent: sees ONLY their own children
// =============================================
router.get('/', verifyToken, checkRole(['admin', 'driver', 'parent']), async (req, res) => {
    try {
        let baseQuery = `
            SELECT s.*,
                   u.full_name AS parent_name,
                   u.email AS parent_email,
                   b.bus_number,
                   st.stop_name
            FROM students s
            LEFT JOIN users u ON s.parent_id = u.id
            LEFT JOIN buses b ON s.bus_id = b.id
            LEFT JOIN stops st ON s.stop_id = st.id
        `;

        const where = [];
        const params = [];

        // DRIVER: only students on their assigned bus
        if (req.user.role === 'driver') {
            const busRes = await pool.query(
                `SELECT id FROM buses WHERE driver_id = $1`,
                [req.user.id]
            );

            if (busRes.rows.length === 0) {
                return res.json([]);
            }

            where.push(`s.bus_id = $${params.length + 1}`);
            params.push(busRes.rows[0].id);
        }

        // PARENT: only their own children
        else if (req.user.role === 'parent') {
            where.push(`s.parent_id = $${params.length + 1}`);
            params.push(req.user.id);
        }

        // ADMIN: optional filters
        else {
            if (req.query.bus_id) {
                where.push(`s.bus_id = $${params.length + 1}`);
                params.push(parseInt(req.query.bus_id));
            }

            if (req.query.stop_id) {
                where.push(`s.stop_id = $${params.length + 1}`);
                params.push(parseInt(req.query.stop_id));
            }
        }

        const finalQuery =
            baseQuery +
            (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
            ` ORDER BY s.created_at DESC`;

        const result = await pool.query(finalQuery, params);
        res.json(result.rows);

    } catch (error) {
        console.error('Error fetching students:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// =============================================
// PARENT: Get my children
// =============================================
router.get('/my-children', verifyToken, checkRole(['parent']), async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT s.*, b.bus_number, st.stop_name
             FROM students s
             LEFT JOIN buses b ON s.bus_id = b.id
             LEFT JOIN stops st ON s.stop_id = st.id
             WHERE s.parent_id = $1
             ORDER BY s.full_name`,
            [req.user.id]
        );

        res.json(result.rows);

    } catch (error) {
        console.error('Error fetching students:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// =============================================
// GET /api/students/:id/qr
// Fetch or generate QR token
// =============================================
router.get('/:id/qr', verifyToken, checkRole(['admin']), async (req, res) => {
    try {
        const { id } = req.params;

        let result = await pool.query(
            `SELECT id, full_name, grade, school_name,
                    student_id_number, qr_token, qr_token_expires
             FROM students WHERE id = $1`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Student not found' });
        }

        let student = result.rows[0];

        if (!student.qr_token) {
            const upd = await pool.query(
                `UPDATE students
                 SET qr_token = md5(random()::text || clock_timestamp()::text || id::text)
                            || md5(random()::text || id::text),
                     qr_token_expires = NOW() + INTERVAL '1 year'
                 WHERE id = $1
                 RETURNING id, full_name, grade, school_name,
                           student_id_number, qr_token, qr_token_expires`,
                [id]
            );

            student = upd.rows[0];
        }

        res.json(student);

    } catch (err) {
        console.error('GET /students/:id/qr error:', err);
        res.status(500).json({ message: 'Server error', error: err.message });
    }
});

// =============================================
// POST /api/students/:id/regenerate-qr
// Generate a new QR token
// =============================================
router.post('/:id/regenerate-qr', verifyToken, checkRole(['admin']), async (req, res) => {
    try {
        const { id } = req.params;

        const result = await pool.query(
            `UPDATE students
             SET qr_token = md5(random()::text || clock_timestamp()::text || id::text)
                        || md5(random()::text || id::text),
                 qr_token_expires = NOW() + INTERVAL '1 year'
             WHERE id = $1
             RETURNING id, full_name, qr_token, qr_token_expires`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Student not found' });
        }

        res.json({ success: true, student: result.rows[0] });

    } catch (err) {
        console.error('POST /students/:id/regenerate-qr error:', err);
        res.status(500).json({ message: 'Server error', error: err.message });
    }
});

// =============================================
// POST create student
// Admin can optionally select an existing parent.
// Parent-created students are linked to that parent.
// =============================================
router.post('/', verifyToken, checkRole(['admin', 'parent']), async (req, res) => {
    const {
        full_name,
        grade,
        school_name,
        bus_id,
        stop_id,
        parent_id,
        student_id_number
    } = req.body;

    if (!full_name) {
        return res.status(400).json({ message: 'Full name is required' });
    }

    try {
        let actualParentId = null;

        if (req.user.role === 'parent') {
            actualParentId = req.user.id;
        } else if (parent_id) {
            const parentResult = await pool.query(
                `SELECT id FROM users
                 WHERE id = $1 AND role = 'parent'`,
                [parent_id]
            );

            if (parentResult.rows.length === 0) {
                return res.status(400).json({
                    message: 'Selected parent account does not exist.'
                });
            }

            actualParentId = parentResult.rows[0].id;
        }

        const finalBusId = bus_id ? parseInt(bus_id) : null;
        const finalStopId = stop_id ? parseInt(stop_id) : null;

        const result = await pool.query(
            `INSERT INTO students
                (full_name, parent_id, bus_id, stop_id, grade,
                 school_name, student_id_number, totp_secret)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING *`,
            [
                full_name,
                actualParentId,
                finalBusId,
                finalStopId,
                grade || null,
                school_name || null,
                student_id_number || null,
                'dummy_secret_' + Date.now()
            ]
        );

        res.status(201).json({
            success: true,
            student: result.rows[0]
        });

    } catch (error) {
        console.error('Error creating student:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// =============================================
// PUT update student
// Supports parent ID assignment by admin.
// Protects parent ownership.
// =============================================
router.put('/:id', verifyToken, checkRole(['admin', 'parent']), async (req, res) => {
    const { id } = req.params;

    const {
        full_name,
        grade,
        school_name,
        bus_id,
        stop_id,
        student_id_number,
        parent_id
    } = req.body;

    try {
        const hasBusId = Object.prototype.hasOwnProperty.call(req.body, 'bus_id');
        const hasStopId = Object.prototype.hasOwnProperty.call(req.body, 'stop_id');

        // Only admins can change the parent link.
        const hasParentId = req.user.role === 'admin' &&
            Object.prototype.hasOwnProperty.call(req.body, 'parent_id');

        const studentId = Number(id);

        if (!Number.isSafeInteger(studentId) || studentId <= 0) {
            return res.status(400).json({
                message: 'Invalid student ID'
            });
        }

        // Parents can only update their own children.
        if (req.user.role === 'parent') {
            const ownershipResult = await pool.query(
                `SELECT id FROM students
                 WHERE id = $1 AND parent_id = $2`,
                [studentId, req.user.id]
            );

            if (ownershipResult.rows.length === 0) {
                return res.status(403).json({
                    message: 'You are not authorized to update this student.'
                });
            }
        }

        // Safely convert optional IDs.
        const parseNullableId = (value, field) => {
            if (value === null || value === undefined || value === '') {
                return null;
            }

            const parsed = Number(value);

            if (!Number.isSafeInteger(parsed) || parsed <= 0) {
                throw new Error(
                    `Invalid ${field}. Expected a positive integer.`
                );
            }

            return parsed;
        };

        const finalBusId = hasBusId
            ? parseNullableId(bus_id, 'bus_id')
            : null;

        const finalStopId = hasStopId
            ? parseNullableId(stop_id, 'stop_id')
            : null;

        const finalParentId = hasParentId
            ? parseNullableId(parent_id, 'parent_id')
            : null;

        // Verify selected parent exists and has parent role.
        if (hasParentId && finalParentId !== null) {
            const parentResult = await pool.query(
                `SELECT id FROM users
                 WHERE id = $1 AND role = 'parent'`,
                [finalParentId]
            );

            if (parentResult.rows.length === 0) {
                return res.status(400).json({
                    message: 'The selected Parent ID does not belong to an existing parent account.'
                });
            }
        }

        const result = await pool.query(
            `UPDATE students
             SET full_name = COALESCE($1, full_name),
                 grade = COALESCE($2, grade),
                 school_name = COALESCE($3, school_name),

                 bus_id = CASE
                     WHEN $4::boolean THEN $5::integer
                     ELSE bus_id
                 END,

                 stop_id = CASE
                     WHEN $6::boolean THEN $7::integer
                     ELSE stop_id
                 END,

                 student_id_number = COALESCE($8, student_id_number),

                 parent_id = CASE
                     WHEN $9::boolean THEN $10::integer
                     ELSE parent_id
                 END,

                 updated_at = NOW()

             WHERE id = $11
             RETURNING *`,

            [
                full_name ?? null,
                grade ?? null,
                school_name ?? null,
                hasBusId,
                finalBusId,
                hasStopId,
                finalStopId,
                student_id_number ?? null,
                hasParentId,
                finalParentId,
                studentId
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: 'Student not found'
            });
        }

        return res.json({
            success: true,
            message: 'Student information updated successfully',
            student: result.rows[0]
        });

    } catch (error) {
        console.error('Error updating student:', error);

        if (
            error.message.startsWith('Invalid bus_id') ||
            error.message.startsWith('Invalid stop_id') ||
            error.message.startsWith('Invalid parent_id')
        ) {
            return res.status(400).json({
                message: error.message
            });
        }

        return res.status(500).json({
            message: 'Server error'
        });
    }
});

// =============================================
// DELETE student
// Delete parent account only when no other
// students remain linked to that parent.
// =============================================
router.delete('/:id', verifyToken, checkRole(['admin']), async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const studentRes = await client.query(
            'SELECT parent_id, full_name FROM students WHERE id = $1',
            [id]
        );

        if (studentRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                message: 'Student not found'
            });
        }

        const parentId = studentRes.rows[0].parent_id;

        // Delete the student first.
        await client.query(
            'DELETE FROM students WHERE id = $1',
            [id]
        );

        // Delete the parent only if no other children remain.
        let parentAccountDeleted = false;

        if (parentId) {
            const deletedParent = await client.query(
                `DELETE FROM users
                 WHERE id = $1
                   AND role = 'parent'
                   AND NOT EXISTS (
                       SELECT 1 FROM students WHERE parent_id = $1
                   )
                 RETURNING id`,
                [parentId]
            );

            parentAccountDeleted = deletedParent.rowCount > 0;

            if (parentAccountDeleted) {
                await client.query(
                    'DELETE FROM parent_registrations WHERE user_id = $1',
                    [parentId]
                );
            }
        }

        await client.query('COMMIT');

        res.json({
            success: true,
            message: parentAccountDeleted
                ? 'Student and unused parent account deleted successfully'
                : 'Student deleted successfully'
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('DELETE /students/:id error:', error);

        res.status(500).json({
            message: 'Server error',
            error: error.message
        });

    } finally {
        client.release();
    }
});

// =============================================
// DRIVER: Scan student QR (LEGACY — OTP-based)
// =============================================
router.post('/:id/scan', verifyToken, checkRole(['driver']), async (req, res) => {
    const { id } = req.params;
    const { otpToken } = req.body;

    if (!otpToken) {
        return res.status(400).json({
            message: 'OTP token is required'
        });
    }

    try {
        const result = await pool.query(
            `SELECT id, full_name, parent_id, bus_id
             FROM students WHERE id = $1`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: 'Student not found'
            });
        }

        const student = result.rows[0];

        if (otpToken.length < 6) {
            return res.status(400).json({
                message: 'Invalid QR code'
            });
        }

        await pool.query(
            `INSERT INTO daily_attendance
                (student_id, bus_id, checked_by_driver)
             VALUES ($1, $2, $3)`,
            [student.id, student.bus_id, req.user.id]
        );

        res.json({
            success: true,
            message: 'Student verified and checked in',
            studentName: student.full_name
        });

    } catch (error) {
        console.error('Error scanning QR:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// =============================================
// DRIVER: Scan student QR via qr_token
// POST /api/students/scan
// Body: { qr_token, scan_type, latitude?, longitude? }
// =============================================
router.post('/scan', verifyToken, checkRole(['driver']), async (req, res) => {
    const {
        qr_token,
        scan_type = 'board',
        latitude,
        longitude
    } = req.body;

    const driver_id = req.user.id;

    if (!qr_token) {
        return res.status(400).json({
            verified: false,
            message: 'Missing qr_token'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const busResult = await client.query(
            `SELECT id, bus_number
             FROM buses WHERE driver_id = $1`,
            [driver_id]
        );

        if (busResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(400).json({
                verified: false,
                message: 'You are not assigned to any bus. Contact admin.'
            });
        }

        const bus = busResult.rows[0];

        const tripResult = await client.query(
            `SELECT id FROM trips
             WHERE bus_id = $1 AND status = 'in_progress'
             ORDER BY started_at DESC
             LIMIT 1`,
            [bus.id]
        );

        const trip = tripResult.rows[0] || null;

        const studentResult = await client.query(
            `SELECT s.id, s.full_name, s.grade, s.school_name,
                    s.bus_id, s.parent_id, s.is_active, s.qr_token_expires
             FROM students s
             WHERE s.qr_token = $1`,
            [qr_token]
        );

        if (studentResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                verified: false,
                message: 'Invalid card. This student is not registered.'
            });
        }

        const student = studentResult.rows[0];

        let rejectReason = null;

        // Convert both IDs to numbers before comparing.
        const studentBusId = student.bus_id
            ? Number(student.bus_id)
            : null;

        const driverBusId = Number(bus.id);

        if (student.is_active === false) {
            rejectReason = 'Student account is inactive';

        } else if (
            student.qr_token_expires &&
            new Date(student.qr_token_expires) < new Date()
        ) {
            rejectReason = 'Card has expired';

        } else if (!studentBusId) {
            rejectReason = 'Student is not assigned to any bus';

        } else if (studentBusId !== driverBusId) {
            rejectReason = `Student belongs to a different bus (Bus ID: ${studentBusId})`;
        }

        const scanResult = await client.query(
            `INSERT INTO student_scans
                (student_id, bus_id, trip_id, driver_id, scan_type,
                 verified, reject_reason, latitude, longitude)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING id, scanned_at`,
            [
                student.id,
                bus.id,
                trip?.id || null,
                driver_id,
                scan_type,
                rejectReason === null,
                rejectReason,
                latitude ?? null,
                longitude ?? null
            ]
        );

        await client.query('COMMIT');

        if (rejectReason) {
            return res.status(403).json({
                verified: false,
                message: rejectReason,
                student: {
                    id: student.id,
                    full_name: student.full_name,
                    grade: student.grade
                },
                bus: {
                    id: bus.id,
                    bus_number: bus.bus_number
                }
            });
        }

        const io = req.app.get('io');
        const isBoarding = scan_type === 'board';

        if (io) {
            io.to(`bus-${bus.id}`).emit('student-scanned', {
                verified: true,
                scan_id: scanResult.rows[0].id,
                scanned_at: scanResult.rows[0].scanned_at,
                student_id: student.id,
                student_name: student.full_name,
                grade: student.grade,
                bus_id: bus.id,
                bus_number: bus.bus_number,
                scan_type
            });
        }

        await notifyOneParent(io, student.parent_id, bus.id, {
            type: 'student-scanned',
            title: isBoarding
                ? 'Child Picked Up'
                : 'Child Dropped Off',
            message: `${student.full_name} ${isBoarding ? 'boarded' : 'left'} the bus.`,
            metadata: {
                student_id: student.id,
                student_name: student.full_name,
                scan_type,
                scan_id: scanResult.rows[0].id
            }
        });

        return res.json({
            verified: true,
            message: isBoarding
                ? `${student.full_name} boarded bus ${bus.bus_number}`
                : `${student.full_name} dropped off from bus ${bus.bus_number}`,
            student: {
                id: student.id,
                full_name: student.full_name,
                grade: student.grade,
                school_name: student.school_name,
                parent_id: student.parent_id
            },
            bus: {
                id: bus.id,
                bus_number: bus.bus_number
            },
            trip_id: trip?.id || null,
            scan_id: scanResult.rows[0].id,
            scanned_at: scanResult.rows[0].scanned_at
        });

    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (_) {}

        console.error('POST /students/scan error:', err);

        res.status(500).json({
            verified: false,
            message: 'Server error',
            error: err.message
        });

    } finally {
        client.release();
    }
});

// =============================================
// DRIVER: Preview student by token
// GET /api/students/scan/:token
// =============================================
router.get('/scan/:token', verifyToken, checkRole(['driver']), async (req, res) => {
    try {
        const { token } = req.params;

        const result = await pool.query(
            `SELECT s.id, s.full_name, s.grade, s.school_name,
                    s.bus_id, b.bus_number
             FROM students s
             LEFT JOIN buses b ON b.id = s.bus_id
             WHERE s.qr_token = $1`,
            [token]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                verified: false,
                message: 'Unknown card'
            });
        }

        res.json({
            verified: true,
            student: result.rows[0]
        });

    } catch (err) {
        res.status(500).json({
            message: 'Server error',
            error: err.message
        });
    }
});

// =============================================
// ANY AUTH: Attendance history for one student
// GET /api/students/:id/scans
// =============================================
router.get('/:id/scans', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;

        const result = await pool.query(
            `SELECT ss.id, ss.scan_type, ss.verified, ss.reject_reason,
                    ss.scanned_at, ss.latitude, ss.longitude,
                    b.bus_number, u.full_name AS driver_name
             FROM student_scans ss
             LEFT JOIN buses b ON b.id = ss.bus_id
             LEFT JOIN users u ON u.id = ss.driver_id
             WHERE ss.student_id = $1
             ORDER BY ss.scanned_at DESC
             LIMIT 100`,
            [id]
        );

        res.json(result.rows);

    } catch (err) {
        console.error('GET /students/:id/scans error:', err);

        res.status(500).json({
            message: 'Server error',
            error: err.message
        });
    }
});

module.exports = router;
