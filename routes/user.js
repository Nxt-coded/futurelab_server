const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');
const User = require('../models/User');
const Activity = require('../models/Activity');
const Course = require('../models/Course');
const LevelProgress = require('../models/LevelProgress');
const Classroom = require('../models/Classroom');
const jwt = require('jsonwebtoken');
const auth = require('../middleware/auth');
const admin = require('../middleware/admin');

// @route   GET /api/user/instructors
// @desc    Get list of all instructors (Public)
router.get('/instructors', async (req, res) => {
  try {
    const instructors = await User.find({ isInstructor: true, isBlocked: false })
      .select('fullName avatarUrl instructorProfile')
      .lean();
    res.json(instructors);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// Cloudinary Config
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Multer Storage for Cloudinary
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'avatars',
    allowed_formats: ['jpg', 'png', 'jpeg'],
  },
});

const upload = multer({ storage: storage });


// @route   GET /api/user/me
// @desc    Get current user profile with accumulated XP
router.get('/me', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select('-password')
      .populate('selectedInstructor', 'fullName avatarUrl instructorProfile')
      .lean();
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Aggregate total points from activities
    const activities = await Activity.find({ user: req.user.id });
    const totalPoints = activities.reduce((sum, act) => sum + (act.points || 0), 0);

    res.json({ ...user, totalPoints });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT /api/user/profile
// @desc    Update user profile (name, grade, schoolName)
router.put('/profile', auth, async (req, res) => {
  const { fullName, grade, schoolName } = req.body;
  try {
    let user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.fullName = fullName || user.fullName;
    user.grade = grade || user.grade;
    user.schoolName = schoolName !== undefined ? schoolName : user.schoolName;
    if (user.needsProfileSetup) {
      user.needsProfileSetup = false;
    }

    await user.save();
    res.json(user);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   POST /api/user/avatar
// @desc    Upload user avatar
router.post('/avatar', [auth, upload.single('avatar')], async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'Please upload a file' });
    }

    let user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.avatarUrl = req.file.path; // Cloudinary URL
    await user.save();

    res.json({ avatarUrl: user.avatarUrl });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});


// @route   GET /api/user/list
// @desc    Get paginated users with filtering and aggregated progress (Admin Only)
router.get('/list', [auth, admin], async (req, res) => {
  try {
    const { name, school, grade, codeOnly, profileStatus, givenOut, page = 1, limit = 20 } = req.query;
    const currentUser = await User.findById(req.user.id);
    let matchQuery = {};

    // Enforce school restriction for School Admins
    if (currentUser.isSchoolAdmin && !currentUser.isAdmin) {
      if (currentUser.schoolName) {
        matchQuery.schoolName = { $regex: currentUser.schoolName, $options: 'i' };
      }
    } else if (school) {
      matchQuery.schoolName = { $regex: school, $options: 'i' };
    }

    if (name) matchQuery.fullName = { $regex: name, $options: 'i' };
    if (grade) matchQuery.grade = { $regex: grade, $options: 'i' };
    if (codeOnly === 'true') {
      matchQuery.loginCode = { $exists: true, $nin: [null, ''] };
    }
    if (profileStatus === 'pending') {
      matchQuery.needsProfileSetup = true;
    } else if (profileStatus === 'updated') {
      matchQuery.needsProfileSetup = { $ne: true };
    }
    if (givenOut === 'true') {
      matchQuery.codeGivenOut = true;
    } else if (givenOut === 'false') {
      matchQuery.codeGivenOut = { $ne: true };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const total = await User.countDocuments(matchQuery);

    // Single aggregation pipeline — replaces per-user Activity/Course lookups
    const users = await User.aggregate([
      { $match: matchQuery },
      { $sort: { createdAt: -1 } },
      { $skip: skip },
      { $limit: parseInt(limit) },
      { $project: { password: 0 } },
      {
        $lookup: {
          from: 'activities',
          localField: '_id',
          foreignField: 'user',
          as: 'activities'
        }
      },
      {
        $lookup: {
          from: 'courses',
          localField: '_id',
          foreignField: 'user',
          as: 'courses'
        }
      },
      {
        $lookup: {
          from: 'levelprogresses',
          localField: '_id',
          foreignField: 'studentId',
          as: 'levelProgress'
        }
      },
      {
        $addFields: {
          totalXP: { $sum: '$activities.points' },
          averageScore: {
            $cond: [
              { $gt: [{ $size: { $filter: { input: '$activities', as: 'a', cond: { $gt: ['$$a.score', 0] } } } }, 0] },
              {
                $round: [
                  {
                    $divide: [
                      { $sum: { $map: { input: { $filter: { input: '$activities', as: 'a', cond: { $gt: ['$$a.score', 0] } } }, as: 'fa', in: '$$fa.score' } } },
                      { $size: { $filter: { input: '$activities', as: 'a', cond: { $gt: ['$$a.score', 0] } } } }
                    ]
                  },
                  0
                ]
              },
              0
            ]
          },
          courseMissionsCompleted: {
            $reduce: {
              input: '$courses',
              initialValue: 0,
              in: { $add: ['$$value', { $size: { $filter: { input: '$$this.subCourses', as: 'm', cond: '$$m.isCompleted' } } }] }
            }
          },
          levelsCompletedCount: {
            $size: {
              $filter: {
                input: '$levelProgress',
                as: 'lp',
                cond: { $gt: ['$$lp.bestStars', 0] }
              }
            }
          },
          distinctActivityCount: {
            $size: {
              $setUnion: [
                {
                  $map: {
                    input: {
                      $filter: {
                        input: '$activities',
                        as: 'act',
                        cond: { $ne: ['$$act.category', 'Active Lab Time'] }
                      }
                    },
                    as: 'act',
                    in: '$$act.title'
                  }
                },
                []
              ]
            }
          },
          totalCourseMissions: {
            $reduce: {
              input: '$courses',
              initialValue: 0,
              in: { $add: ['$$value', { $size: '$$this.subCourses' }] }
            }
          },
          lastActivityAt: {
            $max: {
              $map: {
                input: {
                  $filter: {
                    input: '$activities',
                    as: 'act',
                    cond: { $ne: ['$$act.category', 'Active Lab Time'] }
                  }
                },
                as: 'act',
                in: '$$act.createdAt'
              }
            }
          },
          lastPoints: {
            $let: {
              vars: {
                last: {
                  $arrayElemAt: [
                    {
                      $sortArray: {
                        input: {
                          $filter: {
                            input: '$activities',
                            as: 'act',
                            cond: { $ne: ['$$act.category', 'Active Lab Time'] }
                          }
                        },
                        sortBy: { createdAt: -1 }
                      }
                    },
                    0
                  ]
                }
              },
              in: { $ifNull: ['$$last.points', 0] }
            }
          },
          lastActivityTitle: {
            $let: {
              vars: {
                last: {
                  $arrayElemAt: [
                    {
                      $sortArray: {
                        input: {
                          $filter: {
                            input: '$activities',
                            as: 'act',
                            cond: { $ne: ['$$act.category', 'Active Lab Time'] }
                          }
                        },
                        sortBy: { createdAt: -1 }
                      }
                    },
                    0
                  ]
                }
              },
              in: { $ifNull: ['$$last.title', 'No recent activity'] }
            }
          }
        }
      },
      {
        $addFields: {
          missionsCompleted: {
            $max: [
              { $add: ['$courseMissionsCompleted', '$levelsCompletedCount'] },
              '$distinctActivityCount'
            ]
          },
          totalMissions: {
            $max: [
              '$totalCourseMissions',
              { $add: ['$courseMissionsCompleted', '$levelsCompletedCount'] },
              '$distinctActivityCount',
              20
            ]
          }
        }
      },
      { $project: { activities: 0, courses: 0, levelProgress: 0, courseMissionsCompleted: 0, levelsCompletedCount: 0, distinctActivityCount: 0, totalCourseMissions: 0 } }
    ]);

    res.json({ users, total, page: parseInt(page), totalPages: Math.ceil(total / parseInt(limit)) });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT /api/user/role/:id
// @desc    Update user roles (Super Admin Only)
router.put('/role/:id', [auth, admin], async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id);
    if (!currentUser.isAdmin) {
      return res.status(403).json({ message: 'Only Super Admins can manage roles' });
    }

    const { isAdmin, isSchoolAdmin, isInstructor } = req.body;
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (isAdmin !== undefined) user.isAdmin = isAdmin;
    if (isSchoolAdmin !== undefined) user.isSchoolAdmin = isSchoolAdmin;
    if (isInstructor !== undefined) {
      user.isInstructor = isInstructor;
      // Clear pending status when instructor role is toggled
      if (isInstructor) user.isInstructorPending = false;
    }

    await user.save();
    res.json(user);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   DELETE /api/user/:id
// @desc    Delete a user (Super Admin Only)
router.delete('/:id', [auth, admin], async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id);
    if (!currentUser.isAdmin) {
      return res.status(403).json({ message: 'Only Super Admins can delete users' });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Delete associated activities, courses, level progress & classroom memberships
    await Promise.all([
      Activity.deleteMany({ user: req.params.id }),
      Course.deleteMany({ user: req.params.id }),
      LevelProgress.deleteMany({ studentId: req.params.id }),
      Classroom.updateMany(
        { studentIds: req.params.id },
        { $pull: { studentIds: req.params.id } }
      ),
    ]);

    // Delete the user
    await User.findByIdAndDelete(req.params.id);

    // Immediately push force-logout event to all connected sessions for this deleted user
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${String(req.params.id)}`).emit('user:force_logout', {
        reason: 'Your account has been removed by an administrator.',
      });
    }

    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT /api/user/assign-instructor
// @desc    Assign an instructor to the current user
router.put('/assign-instructor', auth, async (req, res) => {
  const { instructorId } = req.body;
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Verify if the instructor exists and is an instructor
    const instructor = await User.findById(instructorId);
    if (!instructor || !instructor.isInstructor) {
      return res.status(400).json({ message: 'Invalid instructor ID' });
    }

    user.selectedInstructor = instructorId;
    await user.save();

    // Populate and return the user
    const updatedUser = await User.findById(req.user.id)
      .select('-password')
      .populate('selectedInstructor', 'fullName avatarUrl instructorProfile');
    
    res.json(updatedUser);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT /api/user/request-instructor
// @desc    Request to become an instructor
// @access  Private
router.put('/request-instructor', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.isInstructorPending = true;
    await user.save();

    res.json({ message: 'Instructor request submitted successfully', user });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT /api/user/instructor-profile
// @desc    Update instructor professional profile
// @access  Private (Instructor only)
router.put('/instructor-profile', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!user.isInstructor) return res.status(403).json({ message: 'Not authorized' });

    const { 
      bio, 
      detailedBio, 
      yearsExperience, 
      monthlyRate, 
      specialties, 
      skillset, 
      availability,
      trainingHighlights,
      studentsTrainedCount,
      otherCriticalInfo
    } = req.body;

    // Ensure instructorProfile object exists
    if (!user.instructorProfile) {
      user.instructorProfile = {};
    }

    // Update fields individually to avoid Mongoose spread issues and handle types
    if (bio !== undefined) user.instructorProfile.bio = bio;
    if (detailedBio !== undefined) user.instructorProfile.detailedBio = detailedBio;
    
    if (yearsExperience !== undefined) {
      const exp = parseInt(yearsExperience);
      if (!isNaN(exp)) user.instructorProfile.yearsExperience = exp;
    }
    
    if (monthlyRate !== undefined) {
      const rate = parseInt(monthlyRate);
      if (!isNaN(rate)) user.instructorProfile.monthlyRate = rate;
    }

    if (studentsTrainedCount !== undefined) {
      const count = parseInt(studentsTrainedCount);
      if (!isNaN(count)) user.instructorProfile.studentsTrainedCount = count;
    }
    
    if (specialties !== undefined) user.instructorProfile.specialties = specialties;
    if (skillset !== undefined) user.instructorProfile.skillset = skillset;
    if (availability !== undefined) user.instructorProfile.availability = availability;
    if (trainingHighlights !== undefined) user.instructorProfile.trainingHighlights = trainingHighlights;
    if (otherCriticalInfo !== undefined) user.instructorProfile.otherCriticalInfo = otherCriticalInfo;

    await user.save();
    res.json(user.instructorProfile);
  } catch (err) {
    console.error('Instructor Profile Update Error:', err.message);
    // Explicitly return validation error if it's a Mongoose ValidationError
    if (err.name === 'ValidationError') {
      return res.status(400).json({ message: err.message, errors: err.errors });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  }
});

// @route   POST /api/user/heartbeat
// @desc    Update current logged in user's lastSeen timestamp & accumulate active study minutes (anti-inflation)
router.post('/heartbeat', auth, async (req, res) => {
  try {
    const now = new Date();
    const userId = req.user.id || req.user._id || (req.user.user && (req.user.user.id || req.user.user._id));
    const updated = await User.findByIdAndUpdate(userId, { lastSeen: now });
    if (!updated || updated.isBlocked) {
      return res.status(401).json({ message: 'Account no longer active.' });
    }

    // Track real active platform time into 3-hour session buckets (max 1 minute per 45s wall-clock to prevent multi-tab inflation)
    const isActive = Boolean(req.body && req.body.active);
    if (isActive) {
      const latestSession = await Activity.findOne({
        user: userId,
        type: 'focus',
        category: 'Active Lab Time',
      })
        .sort({ updatedAt: -1 })
        .select('updatedAt')
        .lean();

      const msSinceLastMinute = latestSession?.updatedAt
        ? now.getTime() - new Date(latestSession.updatedAt).getTime()
        : Infinity;

      if (msSinceLastMinute >= 45000) {
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        const bucketHour = String(Math.floor(now.getHours() / 3) * 3).padStart(2, '0');
        const sessionTitle = `Platform Study Session (${y}-${m}-${d} ${bucketHour}:00)`;

        await Activity.findOneAndUpdate(
          {
            user: userId,
            type: 'focus',
            category: 'Active Lab Time',
            title: sessionTitle,
          },
          {
            $inc: { duration: 1 },
            $setOnInsert: {
              points: 0,
              score: 0,
            },
          },
          { upsert: true, new: true }
        );
      }
    }

    res.json({ success: true, lastSeen: now });
  } catch (err) {
    console.error('Heartbeat Error:', err.message);
    res.status(500).json({ message: 'Server Error' });
  }
});

const LOGIN_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

async function generateUniqueLoginCode(usedSet = null) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    let code = '';
    for (let i = 0; i < 5; i += 1) {
      code += LOGIN_CODE_CHARS[crypto.randomInt(0, LOGIN_CODE_CHARS.length)];
    }
    if (usedSet && usedSet.has(code)) continue;
    const exists = await User.exists({ loginCode: code });
    if (!exists) {
      if (usedSet) usedSet.add(code);
      return code;
    }
  }
  throw new Error('Could not generate a unique 5-character login code');
}

// @route   POST /api/user/create-students-batch
// @desc    Admin creates 10 default students with unique 5-char codes
router.post('/create-students-batch', [auth, admin], async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id);
    if (!currentUser) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const count = Math.min(25, Math.max(1, Number(req.body?.count) || 10));
    const assignedSchool =
      currentUser.isSchoolAdmin && !currentUser.isAdmin
        ? (currentUser.schoolName || 'Independent')
        : (String(req.body?.schoolName || '').trim() || 'Independent');

    const usedCodes = new Set();
    const salt = await bcrypt.genSalt(10);
    const docs = [];

    for (let i = 0; i < count; i += 1) {
      const loginCode = await generateUniqueLoginCode(usedCodes);
      const hashedPassword = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), salt);
      docs.push({
        fullName: `FutureLab Student ${loginCode}`,
        email: `${loginCode.toLowerCase()}@student.futurelab.ng`,
        password: hashedPassword,
        avatarUrl: `https://api.dicebear.com/9.x/adventurer/svg?seed=${loginCode}`,
        grade: 'Others',
        schoolName: assignedSchool,
        loginCode,
        needsProfileSetup: true,
        codeGivenOut: false,
        guardianConsentAt: new Date(),
      });
    }

    const created = await User.insertMany(docs);
    res.status(201).json({
      message: `${created.length} students created successfully`,
      users: created.map((u) => ({
        _id: u._id,
        fullName: u.fullName,
        email: u.email,
        avatarUrl: u.avatarUrl,
        grade: u.grade,
        schoolName: u.schoolName,
        loginCode: u.loginCode,
        needsProfileSetup: u.needsProfileSetup,
        codeGivenOut: u.codeGivenOut,
        createdAt: u.createdAt,
      })),
    });
  } catch (err) {
    console.error('Batch Create Students Error:', err);
    res.status(500).json({ message: 'Server error while creating students batch' });
  }
});

// @route   PUT /api/user/:id/code-status
// @desc    Mark a student login code as Given Out or Not Given Out Yet
router.put('/:id/code-status', [auth, admin], async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id);
    if (!currentUser) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const target = await User.findById(req.params.id);
    if (!target) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (
      currentUser.isSchoolAdmin &&
      !currentUser.isAdmin &&
      currentUser.schoolName &&
      target.schoolName?.toLowerCase() !== currentUser.schoolName.toLowerCase()
    ) {
      return res.status(403).json({ message: 'Access denied for this school.' });
    }

    target.codeGivenOut =
      typeof req.body?.codeGivenOut === 'boolean'
        ? req.body.codeGivenOut
        : !target.codeGivenOut;
    await target.save();

    res.json({ _id: target._id, codeGivenOut: target.codeGivenOut });
  } catch (err) {
    console.error('Code Status Update Error:', err);
    res.status(500).json({ message: 'Server error updating code status' });
  }
});

// @route   POST /api/user/create-student
// @desc    Admin creates a student account and generates a unique 5-char alphanumeric login code
router.post('/create-student', [auth, admin], async (req, res) => {
  try {
    const currentUser = await User.findById(req.user.id);
    if (!currentUser) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { fullName, email, password, grade, schoolName } = req.body;
    const trimmedName = String(fullName || '').trim();
    if (!trimmedName) {
      return res.status(400).json({ message: 'Student full name is required.' });
    }

    const loginCode = await generateUniqueLoginCode();

    const trimmedEmail = String(email || '').trim().toLowerCase();
    const finalEmail = trimmedEmail || `${loginCode.toLowerCase()}@student.futurelab.ng`;

    const existingEmail = await User.findOne({
      email: { $regex: new RegExp(`^${finalEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    });
    if (existingEmail) {
      return res.status(400).json({ message: 'A user with this email already exists.' });
    }

    const rawPassword = String(password || '').trim();
    if (rawPassword && rawPassword.length < 8) {
      return res.status(400).json({ message: 'Optional password must be at least 8 characters long.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(
      rawPassword || crypto.randomBytes(16).toString('hex'),
      salt
    );

    const assignedSchool =
      currentUser.isSchoolAdmin && !currentUser.isAdmin
        ? (currentUser.schoolName || 'Independent')
        : (String(schoolName || '').trim() || 'Independent');

    const student = new User({
      fullName: trimmedName,
      email: finalEmail,
      password: hashedPassword,
      loginCode,
      grade: String(grade || '').trim(),
      schoolName: assignedSchool,
      guardianConsentAt: new Date(),
    });

    await student.save();

    res.status(201).json({
      message: 'Student created successfully',
      user: {
        _id: student._id,
        fullName: student.fullName,
        email: student.email,
        loginCode: student.loginCode,
        grade: student.grade,
        schoolName: student.schoolName,
        isAdmin: student.isAdmin,
        isSchoolAdmin: student.isSchoolAdmin,
        isInstructor: student.isInstructor,
        createdAt: student.createdAt,
      },
    });
  } catch (err) {
    console.error('Create Student Error:', err);
    res.status(500).json({ message: 'Server error while creating student' });
  }
});

module.exports = router;
