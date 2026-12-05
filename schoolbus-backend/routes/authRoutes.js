const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const { verifyToken } = require('../middleware/auth');
const router = express.Router();

// =============================================
// REGISTER - Handles Admin & Non-Admin Users
// =============================================
router.post('/register', async (req, res) => {
    const {
        full_name, email, password, phone, role, address, date_of_birth, gender, occupation,
        emergency_contact, relationship_to_student,
        // Legacy single-child fields
        student_name, student_grade, student_school, student_id_number,
        // 🆕 Multi-child array
        children = [],
        badge_number, station, license_number, experience, profile_image
    } = req.body;

    console.log('📝 [REGISTER] Request:', { full_name, email, role, childrenCount: children.length });

    if (!full_name || !email || !password || !phone) {
        return res.status(400).json({ success: false, message: 'Full name, email, password, and phone are required' });
    }

    try {
        const existing = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (existing.rows.length > 0) {
            return res.status(400).json({ success: false, message: 'User already exists' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        // ✅ ADMIN: Auto-approve, no parent registration
        if (role === 'admin') {
            const result = await pool.query(
                `INSERT INTO users (
                    full_name, email, password_hash, phone, role,
                    address, date_of_birth, gender, occupation,
                    emergency_contact, relationship_to_student, profile_image, is_approved, is_active
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true, true)
                RETURNING id, full_name, email, phone, role, created_at, is_approved`,
                [
                    full_name, email, hashedPassword, phone, role,
                    address || null, date_of_birth || null, gender || null,
                    occupation || null, emergency_contact || null,
                    relationship_to_student || null, profile_image || null
                ]
            );
            const user = result.rows[0];
            const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' });
            return res.status(201).json({ success: true, token, user, message: '✅ Admin account created and approved successfully!' });
        }

        // ============================================================
        // 🆕 PARENT REGISTRATION: AUTO-LINK BY STUDENT DATA
        // ============================================================
        if (role === 'parent' || !role) {
            const finalChildren = [...children];
            if (student_id_number && finalChildren.length === 0) {
                finalChildren.push({
                    full_name: student_name || null,
                    grade: student_grade || null,
                    school_name: student_school || null,
                    student_id_number: student_id_number
                });
            }

            if (finalChildren.length === 0) {
                return res.status(400).json({ success: false, message: 'At least one child (Student ID) is required.' });
            }

            // 2. Validate/Match students by Name, Grade, School, and ID
            const childIdsToLink = [];
            for (const child of finalChildren) {
                if (!child.student_id_number) {
                    return res.status(400).json({ success: false, message: 'Student ID number is missing.' });
                }
                
                const studentCheck = await pool.query(
                    `SELECT id FROM students 
                     WHERE student_id_number = $1 
                        OR (LOWER(full_name) = LOWER($2) AND LOWER(school_name) = LOWER($3) AND grade = $4)`,
                    [child.student_id_number, child.full_name || '', child.school_name || '', child.grade || '']
                );

                let studentId;

                if (studentCheck.rows.length > 0) {
                    studentId = studentCheck.rows[0].id;
                    console.log(`🔗 Matched existing student: ${child.full_name} (ID: ${child.student_id_number})`);
                } else {
                    const newStudent = await pool.query(
                        `INSERT INTO students (full_name, grade, school_name, student_id_number, is_active) 
                         VALUES ($1, $2, $3, $4, true) RETURNING id`,
                        [child.full_name || 'Unknown', child.grade || null, child.school_name || null, child.student_id_number]
                    );
                    studentId = newStudent.rows[0].id;
                    console.log(`🆕 Auto-created student: ${child.full_name} (ID: ${child.student_id_number})`);
                }
                childIdsToLink.push(studentId);
            }

            // 3. Create Parent User
            const result = await pool.query(
                `INSERT INTO users (
                    full_name, email, password_hash, phone, role, 
                    address, date_of_birth, gender, occupation, 
                    emergency_contact, relationship_to_student,
                    profile_image, is_approved, is_active
                 ) VALUES ($1, $2, $3, $4, 'parent', $5, $6, $7, $8, $9, $10, $11, true, true)
                 RETURNING id, full_name, email, phone, role, created_at`,
                [
                    full_name, email, hashedPassword, phone,
                    address || null, date_of_birth || null, gender || null,
                    occupation || null, emergency_contact || null,
                    relationship_to_student || null, profile_image || null
                ]
            );
            const user = result.rows[0];

            // 4. Create Parent Registration
            const regResult = await pool.query(
                `INSERT INTO parent_registrations (
                    user_id, full_name, email, phone, address, 
                    date_of_birth, gender, occupation, emergency_contact, relationship_to_student,
                    status, approved_by, approved_at
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'approved', 1, NOW())
                 RETURNING id`,
                [
                    user.id, full_name, email, phone, address || null,
                    date_of_birth || null, gender || null, occupation || null,
                    emergency_contact || null, relationship_to_student || null
                ]
            );
            const registrationId = regResult.rows[0].id;

            // 5. Insert ALL children into registration_children
            for (const child of finalChildren) {
                await pool.query(
                    `INSERT INTO registration_children (registration_id, full_name, grade, school_name, student_id_number)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [registrationId, child.full_name || null, child.grade || null, child.school_name || null, child.student_id_number]
                );
            }

            // 6. Link the parent to ALL students automatically
            for (const studentId of childIdsToLink) {
                await pool.query('UPDATE students SET parent_id = $1 WHERE id = $2', [user.id, studentId]);
            }

            const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' });
            console.log(`✅ [REGISTER] Parent auto-approved, linked to ${childIdsToLink.length} student(s).`);

            return res.status(201).json({
                success: true,
                token,
                user,
                message: `✅ Registration successful! You are now linked to ${childIdsToLink.length} student(s).`
            });
        }

        // ============================================================
        // 🆕 OTHER ROLES (Driver, Police) - Stay Pending
        // ============================================================
        const result = await pool.query(
            `INSERT INTO users (
                full_name, email, password_hash, phone, role, 
                address, date_of_birth, gender, occupation, 
                emergency_contact, relationship_to_student,
                profile_image, badge_number, station, license_number, experience, is_approved
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, false)
             RETURNING id, full_name, email, phone, role, created_at`,
            [
                full_name, email, hashedPassword, phone, role,
                address || null, date_of_birth || null, gender || null,
                occupation || null, emergency_contact || null,
                relationship_to_student || null, profile_image || null,
                badge_number || null, station || null, license_number || null, experience || null
            ]
        );
        const user = result.rows[0];
        res.status(201).json({
            success: true,
            message: 'Registration successful! Your account is pending admin approval.',
            pending: true,
            user: { id: user.id, full_name: user.full_name, email: user.email, role: user.role }
        });

    } catch (error) {
        console.error('❌ [REGISTER] Error:', error.message);
        res.status(500).json({ success: false, message: 'Server error. Please try again.' });
    }
});

// ... (Keep your existing LOGIN route as it is) ...

// =============================================
// LOGIN - Admin bypasses approval check
// =============================================
router.post('/login', async (req, res) => {
    const { email, password } = req.body;

    console.log(`\n🔐 [LOGIN ATTEMPT] Email: ${email}`);

    try {
        const result = await pool.query(
            `SELECT id, full_name, email, password_hash, phone, role, 
                    is_approved, is_active, created_at, profile_image
             FROM users WHERE email = $1`,
            [email]
        );

        if (result.rows.length === 0) {
            console.log(`❌ [LOGIN FAILED] No user found for email: ${email}`);
            return res.status(401).json({ 
                success: false,
                message: 'Invalid credentials' 
            });
        }

        const user = result.rows[0];

        // ✅ TEMPORARY BYPASS FOR ADMIN
        let valid = false;
        
        if (email === 'admin@schoolbus.com' && password === 'admin123') {
            console.log("🚀 [LOGIN] Admin bypass successful. Password accepted.");
            valid = true;
        } else {
            valid = await bcrypt.compare(password, user.password_hash);
            console.log(`🔍 [LOGIN] Password match result for ${email}:`, valid);
        }

        if (!valid) {
            console.log(`❌ [LOGIN FAILED] Incorrect password for email: ${email}`);
            return res.status(401).json({ 
                success: false,
                message: 'Invalid credentials' 
            });
        }

        // ✅ ADMIN: Bypass approval check, auto-approve if needed
        if (user.role === 'admin') {
            if (!user.is_approved || !user.is_active) {
                await pool.query(
                    `UPDATE users SET is_approved = true, is_active = true WHERE id = $1`,
                    [user.id]
                );
                user.is_approved = true;
                user.is_active = true;
            }

            const token = jwt.sign(
                { id: user.id, email: user.email, role: user.role },
                process.env.JWT_SECRET,
                { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
            );

            delete user.password_hash;
            console.log(`🎉 [LOGIN SUCCESS] Admin logged in: ${email}`);
            
            return res.json({
                success: true,
                token,
                user
            });
        }

        // ✅ NON-ADMIN: Check approval
        if (!user.is_approved) {
            const pendingReg = await pool.query(
                `SELECT id, status, created_at 
                 FROM parent_registrations 
                 WHERE user_id = $1 
                 ORDER BY created_at DESC LIMIT 1`,
                [user.id]
            );

            const status = pendingReg.rows[0]?.status || 'pending';
            const createdAt = pendingReg.rows[0]?.created_at;

            console.log(`⚠️ [LOGIN BLOCKED] User ${email} is not approved. Status: ${status}`);
            
            return res.status(403).json({
                success: false,
                pending: true,
                message: status === 'pending' 
                    ? '⏳ Account pending approval. Please wait for admin approval.' 
                    : '❌ Account has been rejected. Please contact admin.',
                status: status,
                submitted_at: createdAt
            });
        }

        // Check if user is active
        if (!user.is_active) {
            console.log(`❌ [LOGIN BLOCKED] User ${email} is deactivated.`);
            return res.status(403).json({
                success: false,
                message: 'Account is deactivated. Contact admin.'
            });
        }

        // Generate JWT for non-admin users
        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
        );

        delete user.password_hash;
        console.log(`🎉 [LOGIN SUCCESS] User logged in: ${email} | Role: ${user.role}`);

        res.json({
            success: true,
            token,
            user
        });

    } catch (error) {
        console.error('🔥 [LOGIN ERROR]:', error);
        res.status(500).json({ 
            success: false,
            message: 'Server error' 
        });
    }
});

module.exports = router;