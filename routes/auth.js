const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const nodemailer = require('nodemailer');
const School = require('../models/School');
const https = require('https');
const { createRateLimiter } = require('../middleware/rateLimit');

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many login attempts. Please wait 15 minutes and try again.',
});

const registerLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 15,
  message: 'Too many sign-up attempts from this network. Please try again later.',
});

const resetLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 6,
  message: 'Too many password reset attempts. Please wait 15 minutes.',
});

function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

function safeCompareHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function paystackVerify(reference) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.paystack.co',
      port: 443,
      path: '/transaction/verify/' + reference,
      method: 'GET',
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }
    };
    https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject).end();
  });
}

// Setup Nodemailer
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.ethereal.email',
  port: Number(process.env.SMTP_PORT) || 587,
  auth: {
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
  },
});

// Register
router.post('/register', registerLimiter, async (req, res) => {
  try {
    const { fullName, email, password, schoolName, schoolCode, grade, guardianConsent } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!fullName || !normalizedEmail || !password) {
      return res.status(400).json({ message: 'Full name, email, and password are required.' });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters long.' });
    }

    // Check if user exists (case-insensitive)
    let user = await User.findOne({
      email: { $regex: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i') }
    });
    if (user) {
      return res.status(400).json({ message: 'User already exists' });
    }

    // School code validation (skip for Independent/Others users)
    if (schoolName && schoolName !== 'Independent') {
      const school = await School.findOne({ name: schoolName });
      if (!school) {
        return res.status(400).json({ message: 'Selected school not found' });
      }
      if (school.isSuspended) {
        return res.status(403).json({ message: 'This school is currently suspended. Contact your school administrator.' });
      }
      if (String(school.schoolCode).trim() !== String(schoolCode || '').trim()) {
        return res.status(400).json({ message: 'Invalid school access code' });
      }
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Create user
    user = new User({
      fullName: String(fullName).trim(),
      email: normalizedEmail,
      password: hashedPassword,
      schoolName: schoolName || 'Independent',
      grade: grade ? String(grade).trim() : '',
      guardianConsentAt: guardianConsent ? new Date() : null,
    });

    await user.save();

    if (!process.env.JWT_SECRET) {
      console.error('CRITICAL: JWT_SECRET is missing from environment variables.');
      return res.status(500).json({ message: 'Authentication server misconfigured' });
    }

    // Create JWT
    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30d' });

    res.status(201).json({
      token,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        grade: user.grade,
        schoolName: user.schoolName,
        isAdmin: user.isAdmin,
      },
    });
  } catch (err) {
    console.error('Registration Error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Register with prior Payment
router.post('/register-with-payment', registerLimiter, async (req, res) => {
  try {
    const { fullName, email, password, reference, grade, guardianConsent } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!fullName || !normalizedEmail || !password || !reference) {
      return res.status(400).json({ message: 'Missing required registration details.' });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters long.' });
    }

    // 1. Verify Payment
    const result = await paystackVerify(reference);
    if (!result.status || result.data.status !== 'success') {
      return res.status(400).json({ message: 'Payment verification failed or incomplete' });
    }

    // 2. Check User
    let user = await User.findOne({
      email: { $regex: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i') }
    });
    if (user) return res.status(400).json({ message: 'User already exists' });

    // 3. Subscription metadata
    const { metadata, customer } = result.data;
    const planKey = metadata?.planKey;
    const nextBillingMap = { '3months': 3, '6months': 6, '1year': 12 };
    const monthsToAdd = nextBillingMap[planKey] || 1;
    const now = new Date();
    const nextBillingDate = new Date(now.setMonth(now.getMonth() + monthsToAdd));

    const subscription = {
      plan: planKey,
      status: 'active',
      paystackCustomerCode: customer?.customer_code || null,
      paystackSubscriptionCode: result.data.subscription_code || null,
      nextBillingDate,
    };

    // 4. Create User
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    user = new User({
      fullName: String(fullName).trim(),
      email: normalizedEmail,
      password: hashedPassword,
      schoolName: 'Independent',
      grade: grade ? String(grade).trim() : '',
      guardianConsentAt: guardianConsent ? new Date() : null,
      subscription,
      selectedInstructor: metadata?.instructorId || null,
    });
    await user.save();

    // 5. Generate token
    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.status(201).json({
      token,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        grade: user.grade,
        isAdmin: user.isAdmin,
        subscription: user.subscription,
      },
    });
  } catch (err) {
    console.error('Register via Payment error:', err);
    res.status(500).json({ message: 'Server error during secure registration' });
  }
});

// Login (supports email + password OR 5-character alphanumeric student loginCode)
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { email, password, loginCode } = req.body;
    const normalizedCode = String(loginCode || '').trim().toUpperCase();

    if (normalizedCode) {
      if (!/^[A-Z0-9]{5}$/.test(normalizedCode)) {
        return res.status(400).json({ message: 'Please enter a valid 5-character alphanumeric student code.' });
      }

      const user = await User.findOne({ loginCode: normalizedCode });
      if (!user) {
        return res.status(400).json({ message: 'Invalid student login code.' });
      }
      if (user.isBlocked) {
        return res.status(403).json({ message: 'This account has been suspended. Please contact support.' });
      }

      if (!process.env.JWT_SECRET) {
        throw new Error('JWT_SECRET is not defined');
      }
      const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30d' });

      return res.json({
        token,
        user: {
          id: user._id,
          fullName: user.fullName,
          email: user.email,
          grade: user.grade,
          schoolName: user.schoolName,
          isAdmin: user.isAdmin,
          loginCode: user.loginCode,
          needsProfileSetup: Boolean(user.needsProfileSetup),
        },
      });
    }

    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!normalizedEmail || !password) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    // Case-insensitive lookup to support legacy mixed-case emails seamlessly
    const user = await User.findOne({
      email: { $regex: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i') }
    });
    if (!user) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    if (user.isBlocked) {
      return res.status(403).json({ message: 'This account has been suspended. Please contact support.' });
    }

    // Check password
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }

    // Create JWT
    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET is not defined');
    }
    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30d' });

    res.json({
      token,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        grade: user.grade,
        schoolName: user.schoolName,
        isAdmin: user.isAdmin,
        loginCode: user.loginCode,
      },
    });
  } catch (err) {
    console.error('Login Error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Forgot Password - Generate & Email 6-digit single-use PIN
router.post('/forgot-password', resetLimiter, async (req, res) => {
  try {
    const normalizedEmail = String(req.body.email || '').trim().toLowerCase();
    if (!normalizedEmail) {
      return res.status(400).json({ message: 'Please provide your email address.' });
    }

    const user = await User.findOne({
      email: { $regex: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i') }
    });

    // Always return neutral response to prevent account enumeration
    const neutralMessage = 'If an account exists for that email, a 6-digit reset PIN has been sent. It expires in 15 minutes.';

    if (!user) {
      return res.json({ message: neutralMessage });
    }

    // Generate cryptographically secure 6-digit PIN and store ONLY its SHA-256 hash
    const pin = String(crypto.randomInt(100000, 1000000));
    user.resetPasswordToken = hashPin(pin);
    user.resetPasswordExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
    user.resetPasswordAttempts = 0;
    await user.save();

    if (process.env.NODE_ENV !== 'production') {
      console.log(`[AUTH DEV] Password Reset PIN generated for ${user.email}: ${pin}`);
    }

    const mailOptions = {
      from: `"FutureLab Support" <${process.env.SMTP_USER || 'no-reply@futurelab.ng'}>`,
      to: user.email,
      subject: 'Your FutureLab Password Reset PIN',
      text: `Your FutureLab password reset PIN is: ${pin}. This code expires in 15 minutes. If you did not request this, you can safely ignore this email.`,
      html: `
        <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; max-width: 480px;">
          <h2 style="color: #4f46e5; margin-top: 0;">FutureLab Password Reset</h2>
          <p>Use the 6-digit verification PIN below to reset your password:</p>
          <div style="font-size: 32px; letter-spacing: 6px; font-weight: bold; color: #4f46e5; margin: 20px 0;">${pin}</div>
          <p style="font-size: 13px; color: #475569;">This PIN expires in <strong>15 minutes</strong> and can only be used once.</p>
          <p style="color: #94a3b8; font-size: 12px;">If you did not request this reset, please ignore this email — your password has not changed.</p>
        </div>
      `,
    };

    if (process.env.SMTP_PASS) {
      await transporter.sendMail(mailOptions);
    } else if (process.env.NODE_ENV === 'production') {
      console.error('[AUTH] SMTP_PASS is not configured in production; password reset email could not be delivered.');
    }

    return res.json({ message: neutralMessage });
  } catch (err) {
    console.error('Forgot Password Error:', err);
    res.status(500).json({ message: 'Error processing password reset request' });
  }
});

// Reset Password - Requires valid, unexpired, single-use 6-digit PIN
router.post('/reset-password', resetLimiter, async (req, res) => {
  try {
    const normalizedEmail = String(req.body.email || '').trim().toLowerCase();
    const pin = String(req.body.pin || '').trim();
    const newPassword = String(req.body.newPassword || '');

    if (!normalizedEmail || !pin || !newPassword) {
      return res.status(400).json({ message: 'Email, 6-digit verification PIN, and new password are required.' });
    }
    if (!/^\d{6}$/.test(pin)) {
      return res.status(400).json({ message: 'Verification PIN must be a 6-digit number.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ message: 'New password must be at least 8 characters long.' });
    }

    const user = await User.findOne({
      email: { $regex: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i') }
    });

    if (!user || !user.resetPasswordToken || !user.resetPasswordExpires) {
      return res.status(400).json({ message: 'Invalid or expired reset PIN. Please request a new PIN.' });
    }

    if (user.resetPasswordExpires.getTime() < Date.now()) {
      user.resetPasswordToken = undefined;
      user.resetPasswordExpires = undefined;
      user.resetPasswordAttempts = 0;
      await user.save();
      return res.status(400).json({ message: 'Reset PIN has expired. Please request a new PIN.' });
    }

    if ((user.resetPasswordAttempts || 0) >= 5) {
      user.resetPasswordToken = undefined;
      user.resetPasswordExpires = undefined;
      user.resetPasswordAttempts = 0;
      await user.save();
      return res.status(429).json({ message: 'Too many invalid PIN attempts. Please request a new PIN.' });
    }

    const incomingHash = hashPin(pin);
    if (!safeCompareHex(user.resetPasswordToken, incomingHash)) {
      user.resetPasswordAttempts = (user.resetPasswordAttempts || 0) + 1;
      await user.save();
      return res.status(400).json({ message: 'Incorrect verification PIN. Please check your email and try again.' });
    }

    // Hash new password and invalidate PIN immediately (single-use)
    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    user.resetPasswordAttempts = 0;
    await user.save();

    return res.json({ message: 'Password reset successful. You can now sign in with your new password.' });
  } catch (err) {
    console.error('Reset Password Error:', err);
    res.status(500).json({ message: 'Error resetting password' });
  }
});

module.exports = router;
