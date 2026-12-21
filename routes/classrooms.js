const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const auth = require('../middleware/auth');
const teacher = require('../middleware/teacher');
const Classroom = require('../models/Classroom');
const PairSession = require('../models/PairSession');
const LevelProgress = require('../models/LevelProgress');
const User = require('../models/User');
const Activity = require('../models/Activity');
const {
  evaluateSubmission,
  computeProgressStatus,
  starsToGradePoints,
  percentToLetterGrade,
} = require('../utils/starRubric');
const {
  emitPacingUpdate,
  emitProgressUpdate,
  emitPairUpdate,
  emitCourseAccessUpdate,
} = require('../sockets/classroomSocket');

const PAIR_SESSION_DURATION_MS = 3 * 60 * 60 * 1000; // 3 hours

// ─── Helpers ────────────────────────────────────────────────────────────────

async function generateUniqueJoinCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 25; attempt++) {
    let suffix = '';
    for (let i = 0; i < 4; i++) {
      suffix += chars[Math.floor(Math.random() * chars.length)];
    }
    const code = `FL-${suffix}`;
    const exists = await Classroom.exists({ joinCode: code });
    if (!exists) return code;
  }
  return `FL-${Date.now().toString(36).slice(-4).toUpperCase()}`;
}

function canManageClassroom(user, classroom) {
  if (!user || !classroom) return false;
  if (user.isAdmin) return true;
  const uid = String(user._id || user.id);
  const isTeacherOnClass = (classroom.teacherIds || []).some((id) => String(id) === uid);
  if (isTeacherOnClass) return true;
  if (
    user.isSchoolAdmin &&
    user.schoolName &&
    classroom.schoolName &&
    user.schoolName.toLowerCase() === classroom.schoolName.toLowerCase()
  ) {
    return true;
  }
  return false;
}

function getPacingForCourse(classroom, courseKey) {
  const found = (classroom?.pacing || []).find((p) => p.courseKey === courseKey);
  if (found) {
    return {
      courseKey: found.courseKey,
      maxUnlockedLevel: found.maxUnlockedLevel ?? null,
      minStarsToAdvance: found.minStarsToAdvance || 1,
      superHintsEnabled: found.superHintsEnabled !== false,
      activeUnitLabel: found.activeUnitLabel || '',
      pairModeEnabled: classroom.pairModeEnabled !== false,
      maxPairSize: classroom.maxPairSize || 3,
      updatedAt: found.updatedAt,
    };
  }
  return {
    courseKey,
    maxUnlockedLevel: null,
    minStarsToAdvance: 1,
    superHintsEnabled: true,
    activeUnitLabel: '',
    pairModeEnabled: classroom ? classroom.pairModeEnabled !== false : true,
    maxPairSize: classroom ? classroom.maxPairSize || 3 : 3,
    updatedAt: null,
  };
}

async function expireStalePairSessions(classroomId) {
  const query = { active: true, expiresAt: { $lte: new Date() } };
  if (classroomId) query.classroomId = classroomId;
  await PairSession.updateMany(query, {
    $set: { active: false, endedAt: new Date() },
  });
}

async function populatePairSession(session) {
  if (!session) return null;
  const populated = await PairSession.findById(session._id)
    .populate('hostStudentId', 'fullName avatarUrl grade')
    .populate('memberIds', 'fullName avatarUrl grade')
    .populate('currentDriverId', 'fullName avatarUrl grade')
    .lean();
  return populated;
}

/**
 * Core attempt upsert helper used by both single attempt & batch offline sync.
 */
async function processAttemptPayload(reqUser, payload) {
  const {
    classroomId = null,
    courseKey,
    levelNumber,
    levelTitle = '',
    concept = '',
    passed = false,
    code = '',
    statementCount,
    parStatements,
    twoStarMaxStatements,
    requiresConcept = false,
    usedTargetConcept = false,
    hintsUsed = 0,
    timeSpentSec = 0,
    error = '',
    clientUpdatedAt,
  } = payload;

  if (!courseKey || typeof levelNumber !== 'number' || levelNumber < 1) {
    return { statusCode: 400, body: { message: 'courseKey and valid levelNumber are required' } };
  }

  const studentId = String(reqUser.id || reqUser._id);
  const isStaff = Boolean(reqUser.isAdmin || reqUser.isInstructor || reqUser.isSchoolAdmin);

  let classroom = null;
  if (classroomId && mongoose.Types.ObjectId.isValid(classroomId)) {
    classroom = await Classroom.findById(classroomId);
  }

  const pacing = getPacingForCourse(classroom, courseKey);

  // Enforce server-side pacing cap for students
  if (
    classroom &&
    !isStaff &&
    pacing.maxUnlockedLevel !== null &&
    levelNumber > pacing.maxUnlockedLevel
  ) {
    return {
      statusCode: 403,
      body: {
        code: 'PACING_LOCKED',
        message: `Level ${levelNumber} is locked by your teacher (current cap: Level ${pacing.maxUnlockedLevel}).`,
        maxUnlockedLevel: pacing.maxUnlockedLevel,
      },
    };
  }

  // Evaluate authoritative 3-star rubric
  const evaluation = evaluateSubmission({
    passed: Boolean(passed),
    code,
    statementCount,
    parStatements,
    twoStarMaxStatements,
    requiresConcept: Boolean(requiresConcept),
    usedTargetConcept: Boolean(usedTargetConcept),
  });

  // Determine active PairSession (if classroom pair mode is enabled)
  let activePair = null;
  let targetStudentIds = [studentId];

  if (classroom && classroom.pairModeEnabled !== false) {
    await expireStalePairSessions(classroom._id);
    activePair = await PairSession.findOne({
      classroomId: classroom._id,
      memberIds: studentId,
      active: true,
      expiresAt: { $gt: new Date() },
    });
    if (activePair && activePair.memberIds.length > 0) {
      targetStudentIds = Array.from(new Set(activePair.memberIds.map((id) => String(id))));
    }
  }

  const now = new Date();
  const parsedClientTime = clientUpdatedAt ? new Date(clientUpdatedAt) : now;
  const updatedDocs = [];
  let shouldSwapDriver = false;
  let nextDriverId = null;

  for (const targetId of targetStudentIds) {
    const existing = await LevelProgress.findOne({
      studentId: targetId,
      courseKey,
      levelNumber,
    });

    const isHost = targetId === studentId;
    const prevStars = existing ? existing.bestStars : 0;
    const newBestStars = Math.max(prevStars, evaluation.stars);
    const newGradePoints = starsToGradePoints(newBestStars);
    const improvedStars = evaluation.stars > prevStars;
    const improvedConciseness =
      evaluation.stars === prevStars &&
      evaluation.stars > 0 &&
      existing &&
      (existing.bestStatementCount === null || evaluation.statementCount < existing.bestStatementCount);

    const nextAttempts = (existing ? existing.attempts : 0) + 1;
    const nextHints = Math.max(existing ? existing.hintsUsed : 0, Number(hintsUsed) || 0);
    const nextTime = (existing ? existing.timeSpentSec : 0) + Math.max(0, Number(timeSpentSec) || 0);

    const nextStatus = computeProgressStatus({
      bestStars: newBestStars,
      attempts: nextAttempts,
      hintsUsed: nextHints,
      timeSpentSec: nextTime,
      minStarsToAdvance: pacing.minStarsToAdvance,
    });

    const otherMembers = activePair
      ? targetStudentIds.filter((id) => id !== targetId)
      : [];

    const updateSet = {
      classroomId: classroom ? classroom._id : existing?.classroomId || null,
      levelTitle: levelTitle || existing?.levelTitle || `Level ${levelNumber}`,
      concept: concept || existing?.concept || '',
      bestStars: newBestStars,
      gradePoints: newGradePoints,
      usedTargetConcept: Boolean(existing?.usedTargetConcept || (passed && usedTargetConcept)),
      status: nextStatus,
      attempts: nextAttempts,
      hintsUsed: nextHints,
      timeSpentSec: nextTime,
      lastCode: code || existing?.lastCode || '',
      lastError: passed ? '' : String(error || ''),
      lastPlayedAt: now,
      clientUpdatedAt: parsedClientTime,
    };

    if (improvedStars || improvedConciseness || (!existing && passed)) {
      updateSet.bestCode = code;
      updateSet.bestStatementCount = evaluation.statementCount;
      updateSet.creditedViaPair = Boolean(activePair && !isHost);
      updateSet.pairSessionId = activePair ? activePair._id : null;
      updateSet.pairedWithIds = otherMembers;
    }

    if (passed && (!existing || !existing.completedAt)) {
      updateSet.completedAt = now;
    }

    const saved = await LevelProgress.findOneAndUpdate(
      { studentId: targetId, courseKey, levelNumber },
      { $set: updateSet },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();

    updatedDocs.push(saved);

    // Keep existing FutureLab Activity XP/Analytics in sync on first pass or star upgrade
    if (passed && improvedStars) {
      Activity.create({
        user: targetId,
        type: 'game',
        title: `${courseKey.toUpperCase()}: ${updateSet.levelTitle}${activePair && !isHost ? ' (Paired)' : ''}`,
        category: 'Coding',
        points: evaluation.stars * 10,
        score: newGradePoints,
      }).catch((err) => console.error('Activity mirror log failed:', err.message));
    }
  }

  // Rotate pair driver nudge every 2 completed levels
  if (passed && activePair) {
    activePair.levelsCompletedInSession = (activePair.levelsCompletedInSession || 0) + 1;
    if (activePair.levelsCompletedInSession % 2 === 0 && activePair.memberIds.length > 1) {
      shouldSwapDriver = true;
      const memberStrs = activePair.memberIds.map((id) => String(id));
      const curIdx = memberStrs.indexOf(String(activePair.currentDriverId || activePair.hostStudentId));
      nextDriverId = memberStrs[(curIdx + 1) % memberStrs.length];
      activePair.currentDriverId = nextDriverId;
    }
    await activePair.save();
  }

  const hostProgress = updatedDocs.find((d) => String(d.studentId) === studentId) || updatedDocs[0];

  if (classroom) {
    emitProgressUpdate(classroom._id, {
      courseKey,
      levelNumber,
      updatedStudentIds: targetStudentIds,
      bestStars: hostProgress?.bestStars ?? evaluation.stars,
      status: hostProgress?.status,
      paired: Boolean(activePair),
    });
  }

  return {
    statusCode: 200,
    body: {
      evaluation,
      progress: hostProgress,
      creditedMemberCount: targetStudentIds.length,
      shouldSwapDriver,
      nextDriverId,
      pacing,
    },
  };
}

// ─── Classroom Management Routes ────────────────────────────────────────────

// @route   POST /api/classrooms
// @desc    Create a classroom (Teacher / SchoolAdmin / Admin)
router.post('/', [auth, teacher], async (req, res) => {
  try {
    const { name, grade = '', schoolName, pairModeEnabled = true, maxPairSize = 3 } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'Classroom name is required' });
    }

    const joinCode = await generateUniqueJoinCode();
    const resolvedSchool = (schoolName || req.teacherUser.schoolName || 'FutureLab').trim();

    const classroom = new Classroom({
      name: name.trim(),
      grade: grade.trim(),
      schoolName: resolvedSchool,
      joinCode,
      teacherIds: [req.teacherUser._id],
      studentIds: [],
      pairModeEnabled: Boolean(pairModeEnabled),
      maxPairSize: Math.min(4, Math.max(2, Number(maxPairSize) || 3)),
    });

    await classroom.save();
    res.status(201).json(classroom);
  } catch (err) {
    console.error('Create classroom error:', err);
    res.status(500).json({ message: 'Failed to create classroom' });
  }
});

// @route   GET /api/classrooms/mine
// @desc    Get classrooms the user teaches/manages OR is enrolled in
router.get('/mine', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).lean();
    if (!user) return res.status(404).json({ message: 'User not found' });

    const isStaff = Boolean(user.isAdmin || user.isSchoolAdmin || user.isInstructor);
    let query = { isArchived: false };

    if (user.isAdmin) {
      // Super admin sees all classrooms
    } else if (user.isSchoolAdmin && user.schoolName) {
      query.$or = [
        { teacherIds: user._id },
        { schoolName: { $regex: `^${user.schoolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } },
      ];
    } else if (user.isInstructor) {
      query.teacherIds = user._id;
    } else {
      query.studentIds = user._id;
    }

    const classrooms = await Classroom.find(query)
      .populate('teacherIds', 'fullName email')
      .sort({ createdAt: -1 })
      .lean();

    // Attach active pair count for staff view
    await expireStalePairSessions();
    const classIds = classrooms.map((c) => c._id);
    const activePairAgg = await PairSession.aggregate([
      { $match: { classroomId: { $in: classIds }, active: true } },
      { $group: { _id: '$classroomId', count: { $sum: 1 } } },
    ]);
    const pairCountMap = {};
    activePairAgg.forEach((p) => {
      pairCountMap[String(p._id)] = p.count;
    });

    const enriched = classrooms.map((c) => ({
      ...c,
      studentCount: (c.studentIds || []).length,
      activePairCount: pairCountMap[String(c._id)] || 0,
      roleInClass: isStaff && canManageClassroom(user, c) ? 'teacher' : 'student',
    }));

    res.json({ classrooms: enriched });
  } catch (err) {
    console.error('Fetch classrooms error:', err);
    res.status(500).json({ message: 'Failed to load classrooms' });
  }
});

// @route   POST /api/classrooms/join
// @desc    Student joins a classroom by joinCode
router.post('/join', auth, async (req, res) => {
  try {
    const rawCode = String(req.body.joinCode || '').trim().toUpperCase();
    if (!rawCode) {
      return res.status(400).json({ message: 'Please enter a class join code' });
    }

    const classroom = await Classroom.findOne({ joinCode: rawCode, isArchived: false });
    if (!classroom) {
      return res.status(404).json({ message: 'Classroom not found. Check the join code and try again.' });
    }

    await Classroom.updateOne(
      { _id: classroom._id },
      { $addToSet: { studentIds: req.user.id } }
    );
    await User.updateOne(
      { _id: req.user.id },
      { $addToSet: { classroomIds: classroom._id } }
    );

    const updated = await Classroom.findById(classroom._id)
      .populate('teacherIds', 'fullName')
      .lean();

    res.json({
      message: `Joined ${classroom.name}!`,
      classroom: updated,
    });
  } catch (err) {
    console.error('Join classroom error:', err);
    res.status(500).json({ message: 'Failed to join classroom' });
  }
});

// @route   GET /api/classrooms/:id/available-students
// @desc    List school students not yet in this classroom (for easy teacher enrollment)
router.get('/:id/available-students', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id).lean();
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const search = String(req.query.q || '').trim();
    const match = {
      _id: { $nin: classroom.studentIds || [] },
      isAdmin: false,
      isInstructor: false,
      isSchoolAdmin: false,
      isBlocked: false,
    };

    if (!req.teacherUser.isAdmin && classroom.schoolName) {
      match.schoolName = {
        $regex: `^${classroom.schoolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
        $options: 'i',
      };
    }

    if (search) {
      match.$or = [
        { fullName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { grade: { $regex: search, $options: 'i' } },
      ];
    }

    const students = await User.find(match)
      .select('fullName email grade schoolName avatarUrl')
      .sort({ fullName: 1 })
      .limit(100)
      .lean();

    res.json({ students });
  } catch (err) {
    console.error('Available students error:', err);
    res.status(500).json({ message: 'Failed to fetch available students' });
  }
});

// @route   POST /api/classrooms/:id/students
// @desc    Add one or more students to classroom roster
router.post('/:id/students', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id);
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const { studentIds = [] } = req.body;
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ message: 'Provide at least one studentId' });
    }

    const validIds = studentIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    await Classroom.updateOne(
      { _id: classroom._id },
      { $addToSet: { studentIds: { $each: validIds } } }
    );
    await User.updateMany(
      { _id: { $in: validIds } },
      { $addToSet: { classroomIds: classroom._id } }
    );

    const updated = await Classroom.findById(classroom._id)
      .populate('studentIds', 'fullName email grade avatarUrl lastSeen')
      .lean();

    res.json({ classroom: updated });
  } catch (err) {
    console.error('Add students error:', err);
    res.status(500).json({ message: 'Failed to add students' });
  }
});

// @route   DELETE /api/classrooms/:id/students/:studentId
// @desc    Remove student from classroom roster
router.delete('/:id/students/:studentId', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id);
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const { studentId } = req.params;
    await Classroom.updateOne({ _id: classroom._id }, { $pull: { studentIds: studentId } });
    await User.updateOne({ _id: studentId }, { $pull: { classroomIds: classroom._id } });

    // End any active pair sessions involving this student in this classroom
    await PairSession.updateMany(
      { classroomId: classroom._id, memberIds: studentId, active: true },
      { $set: { active: false, endedAt: new Date() } }
    );

    res.json({ message: 'Student removed from classroom' });
  } catch (err) {
    console.error('Remove student error:', err);
    res.status(500).json({ message: 'Failed to remove student' });
  }
});

// ─── Pacing Controls ────────────────────────────────────────────────────────

// @route   PUT /api/classrooms/:id/pacing
// @desc    Update Limit Progress, Min Stars, Super Hints, and Pair Mode settings
router.put('/:id/pacing', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id);
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const {
      courseKey = 'nanoquest',
      maxUnlockedLevel,
      minStarsToAdvance,
      superHintsEnabled,
      activeUnitLabel,
      pairModeEnabled,
      maxPairSize,
    } = req.body;

    if (typeof pairModeEnabled === 'boolean') {
      classroom.pairModeEnabled = pairModeEnabled;
      if (!pairModeEnabled) {
        await PairSession.updateMany(
          { classroomId: classroom._id, active: true },
          { $set: { active: false, endedAt: new Date() } }
        );
      }
    }
    if (typeof maxPairSize === 'number') {
      classroom.maxPairSize = Math.min(4, Math.max(2, Math.floor(maxPairSize)));
    }

    const existingIdx = classroom.pacing.findIndex((p) => p.courseKey === courseKey);
    const parsedMax =
      maxUnlockedLevel === null || maxUnlockedLevel === '' || maxUnlockedLevel === undefined
        ? null
        : Math.max(1, Math.floor(Number(maxUnlockedLevel)));
    const parsedMinStars = [1, 2, 3].includes(Number(minStarsToAdvance))
      ? Number(minStarsToAdvance)
      : existingIdx >= 0
      ? classroom.pacing[existingIdx].minStarsToAdvance
      : 1;

    const nextEntry = {
      courseKey,
      maxUnlockedLevel: parsedMax,
      minStarsToAdvance: parsedMinStars,
      superHintsEnabled:
        typeof superHintsEnabled === 'boolean'
          ? superHintsEnabled
          : existingIdx >= 0
          ? classroom.pacing[existingIdx].superHintsEnabled
          : true,
      activeUnitLabel:
        typeof activeUnitLabel === 'string'
          ? activeUnitLabel.trim()
          : existingIdx >= 0
          ? classroom.pacing[existingIdx].activeUnitLabel
          : '',
      updatedAt: new Date(),
    };

    if (existingIdx >= 0) {
      classroom.pacing[existingIdx] = nextEntry;
    } else {
      classroom.pacing.push(nextEntry);
    }

    await classroom.save();

    // Recompute 'completed' vs 'needs_improvement' statuses if minStarsToAdvance changed
    const progressDocs = await LevelProgress.find({
      classroomId: classroom._id,
      courseKey,
      bestStars: { $gt: 0 },
    });
    const bulkOps = progressDocs.map((doc) => ({
      updateOne: {
        filter: { _id: doc._id },
        update: {
          $set: {
            status: doc.bestStars >= nextEntry.minStarsToAdvance ? 'completed' : 'needs_improvement',
          },
        },
      },
    }));
    if (bulkOps.length > 0) {
      await LevelProgress.bulkWrite(bulkOps);
    }

    const resolvedPacing = getPacingForCourse(classroom, courseKey);
    emitPacingUpdate(classroom._id, { courseKey, pacing: resolvedPacing });

    res.json({ pacing: resolvedPacing });
  } catch (err) {
    console.error('Update pacing error:', err);
    res.status(500).json({ message: 'Failed to update pacing controls' });
  }
});

// ─── Course Catalog Assignment & Student Catalog Summary ────────────────────

// @route   PUT /api/classrooms/:id/courses
// @desc    Teacher locks, unlocks, or sets auto-progression for catalog course cards
router.put('/:id/courses', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id);
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const updates = Array.isArray(req.body.courseAccess) ? req.body.courseAccess : [];
    const map = new Map((classroom.courseAccess || []).map((c) => [c.cardId, c.mode]));

    for (const item of updates) {
      if (!item || typeof item.cardId !== 'string') continue;
      if (['auto', 'unlocked', 'locked'].includes(item.mode)) {
        if (item.mode === 'auto') {
          map.delete(item.cardId);
        } else {
          map.set(item.cardId, item.mode);
        }
      }
    }

    classroom.courseAccess = Array.from(map.entries()).map(([cardId, mode]) => ({
      cardId,
      mode,
    }));
    await classroom.save();

    emitCourseAccessUpdate(classroom._id, { courseAccess: classroom.courseAccess });
    res.json({ courseAccess: classroom.courseAccess });
  } catch (err) {
    console.error('Update course access error:', err);
    res.status(500).json({ message: 'Failed to update course access' });
  }
});

// @route   GET /api/classrooms/catalog-summary
// @desc    Returns student progress across all courses + classroom courseAccess overrides
router.get('/catalog-summary', auth, async (req, res) => {
  try {
    const studentId = req.user.id;
    const requestedClassId = req.query.classroomId;

    let classroom = null;
    if (requestedClassId && mongoose.Types.ObjectId.isValid(requestedClassId)) {
      classroom = await Classroom.findById(requestedClassId).lean();
    } else {
      classroom = await Classroom.findOne({ studentIds: studentId, isArchived: false })
        .sort({ createdAt: -1 })
        .lean();
    }

    const allProgress = await LevelProgress.find({ studentId }).lean();
    const progressByCourse = {};
    for (const p of allProgress) {
      if (!progressByCourse[p.courseKey]) progressByCourse[p.courseKey] = {};
      progressByCourse[p.courseKey][p.levelNumber] = {
        bestStars: p.bestStars || 0,
        status: p.status,
      };
    }

    // Legacy Activity counts for games not yet using LevelProgress
    const gameActivities = await Activity.find({ user: studentId, type: 'game' })
      .select('title score')
      .lean();

    res.json({
      classroom: classroom
        ? {
            _id: classroom._id,
            name: classroom.name,
            joinCode: classroom.joinCode,
          }
        : null,
      courseAccess: classroom?.courseAccess || [],
      progressByCourse,
      legacyActivities: gameActivities,
      isStaff: Boolean(req.user.isAdmin || req.user.isInstructor || req.user.isSchoolAdmin),
    });
  } catch (err) {
    console.error('Catalog summary error:', err);
    res.status(500).json({ message: 'Failed to load catalog summary' });
  }
});

// ─── Pair Programming Routes ────────────────────────────────────────────────

// @route   POST /api/classrooms/:id/pair-session
// @desc    Start a shared-device pair programming session (2..maxPairSize classmates)
router.post('/:id/pair-session', auth, async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id).lean();
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (classroom.pairModeEnabled === false) {
      return res.status(403).json({ message: 'Pair programming is currently disabled by your teacher.' });
    }

    const hostId = String(req.user.id);
    const enrolledSet = new Set((classroom.studentIds || []).map((id) => String(id)));
    if (!enrolledSet.has(hostId) && !req.user.isAdmin) {
      return res.status(403).json({ message: 'You must be enrolled in this classroom to pair up.' });
    }

    const partnerIds = Array.isArray(req.body.partnerIds) ? req.body.partnerIds.map(String) : [];
    const uniqueMembers = Array.from(new Set([hostId, ...partnerIds]));

    if (uniqueMembers.length < 2) {
      return res.status(400).json({ message: 'Select at least 1 classmate to pair up with.' });
    }
    const maxSize = classroom.maxPairSize || 3;
    if (uniqueMembers.length > maxSize) {
      return res.status(400).json({ message: `Maximum pair size for this class is ${maxSize} students.` });
    }

    const invalidPartner = uniqueMembers.find((id) => !enrolledSet.has(id) && id !== hostId);
    if (invalidPartner) {
      return res.status(400).json({ message: 'All pair partners must belong to this classroom.' });
    }

    // Deactivate any prior active pair sessions containing any of these members
    await PairSession.updateMany(
      { classroomId: classroom._id, memberIds: { $in: uniqueMembers }, active: true },
      { $set: { active: false, endedAt: new Date() } }
    );

    const session = await PairSession.create({
      classroomId: classroom._id,
      hostStudentId: hostId,
      memberIds: uniqueMembers,
      currentDriverId: hostId,
      active: true,
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + PAIR_SESSION_DURATION_MS),
    });

    const populated = await populatePairSession(session);
    emitPairUpdate(classroom._id, { action: 'started', pairSession: populated });

    res.status(201).json({ pairSession: populated });
  } catch (err) {
    console.error('Start pair session error:', err);
    res.status(500).json({ message: 'Failed to start pair session' });
  }
});

// @route   PATCH /api/classrooms/:id/pair-session/:sessionId/driver
// @desc    Swap current driver (who is typing) in an active pair session
router.patch('/:id/pair-session/:sessionId/driver', auth, async (req, res) => {
  try {
    const session = await PairSession.findOne({
      _id: req.params.sessionId,
      classroomId: req.params.id,
      active: true,
    });
    if (!session) return res.status(404).json({ message: 'Active pair session not found' });

    const memberStrs = session.memberIds.map((id) => String(id));
    if (!memberStrs.includes(String(req.user.id)) && !req.user.isAdmin) {
      return res.status(403).json({ message: 'Not a member of this pair session' });
    }

    const requestedDriver = req.body.driverId ? String(req.body.driverId) : null;
    if (requestedDriver && memberStrs.includes(requestedDriver)) {
      session.currentDriverId = requestedDriver;
    } else {
      const idx = memberStrs.indexOf(String(session.currentDriverId || session.hostStudentId));
      session.currentDriverId = memberStrs[(idx + 1) % memberStrs.length];
    }

    await session.save();
    const populated = await populatePairSession(session);
    emitPairUpdate(req.params.id, { action: 'driver_swapped', pairSession: populated });

    res.json({ pairSession: populated });
  } catch (err) {
    console.error('Swap driver error:', err);
    res.status(500).json({ message: 'Failed to swap driver' });
  }
});

// @route   DELETE /api/classrooms/:id/pair-session/:sessionId
// @desc    End a pair programming session (host student or teacher)
router.delete('/:id/pair-session/:sessionId', auth, async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id).lean();
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });

    const session = await PairSession.findOne({
      _id: req.params.sessionId,
      classroomId: classroom._id,
      active: true,
    });
    if (!session) return res.status(404).json({ message: 'Active pair session not found' });

    const user = await User.findById(req.user.id).lean();
    const isMember = session.memberIds.some((id) => String(id) === String(req.user.id));
    if (!isMember && !canManageClassroom(user, classroom)) {
      return res.status(403).json({ message: 'Not authorized to end this pair session' });
    }

    session.active = false;
    session.endedAt = new Date();
    await session.save();

    emitPairUpdate(classroom._id, {
      action: 'ended',
      pairSessionId: String(session._id),
      memberIds: session.memberIds.map(String),
    });

    res.json({ message: 'Pair session ended' });
  } catch (err) {
    console.error('End pair session error:', err);
    res.status(500).json({ message: 'Failed to end pair session' });
  }
});

// ─── Student State & Progress Recording ─────────────────────────────────────

// @route   GET /api/classrooms/:id/student-state/:courseKey
// @desc    Load canonical student progress, classroom pacing, active pair, and classmates list
router.get('/:id/student-state/:courseKey', auth, async (req, res) => {
  try {
    const { id: classroomId, courseKey } = req.params;
    const studentId = req.user.id;

    let classroom = null;
    if (classroomId && classroomId !== 'solo' && mongoose.Types.ObjectId.isValid(classroomId)) {
      classroom = await Classroom.findById(classroomId)
        .populate('studentIds', 'fullName avatarUrl grade')
        .lean();
    }

    const pacing = getPacingForCourse(classroom, courseKey);

    const progressList = await LevelProgress.find({
      studentId,
      courseKey,
    })
      .sort({ levelNumber: 1 })
      .lean();

    let activePair = null;
    if (classroom) {
      await expireStalePairSessions(classroom._id);
      const rawPair = await PairSession.findOne({
        classroomId: classroom._id,
        memberIds: studentId,
        active: true,
        expiresAt: { $gt: new Date() },
      });
      if (rawPair) {
        activePair = await populatePairSession(rawPair);
      }
    }

    const classmates = classroom
      ? (classroom.studentIds || [])
          .filter((s) => String(s._id) !== String(studentId))
          .map((s) => ({
            _id: s._id,
            fullName: s.fullName,
            avatarUrl: s.avatarUrl || '',
            grade: s.grade || '',
          }))
      : [];

    res.json({
      classroom: classroom
        ? {
            _id: classroom._id,
            name: classroom.name,
            joinCode: classroom.joinCode,
            pairModeEnabled: classroom.pairModeEnabled !== false,
            maxPairSize: classroom.maxPairSize || 3,
          }
        : null,
      pacing,
      progress: progressList,
      activePair,
      classmates,
    });
  } catch (err) {
    console.error('Student state error:', err);
    res.status(500).json({ message: 'Failed to load student classroom state' });
  }
});

// @route   POST /api/classrooms/progress/attempt
// @desc    Record a single attempt (pass/fail), score 0-3 stars, fan out to active PairSession
router.post('/progress/attempt', auth, async (req, res) => {
  try {
    const result = await processAttemptPayload(req.user, req.body);
    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    console.error('Record attempt error:', err);
    res.status(500).json({ message: 'Failed to record level attempt' });
  }
});

// @route   POST /api/classrooms/progress/sync
// @desc    Batch idempotent sync for offline queued attempts
router.post('/progress/sync', auth, async (req, res) => {
  try {
    const attempts = Array.isArray(req.body.attempts) ? req.body.attempts : [];
    const results = [];
    for (const item of attempts) {
      const outcome = await processAttemptPayload(req.user, item);
      results.push({
        clientAttemptId: item.clientAttemptId || null,
        levelNumber: item.levelNumber,
        statusCode: outcome.statusCode,
        ok: outcome.statusCode >= 200 && outcome.statusCode < 300,
        code: outcome.body?.code || null,
      });
    }
    res.json({ synced: results.filter((r) => r.ok).length, results });
  } catch (err) {
    console.error('Offline sync error:', err);
    res.status(500).json({ message: 'Failed to sync offline attempts' });
  }
});

// ─── Teacher Gradebook & Projector Showcase ─────────────────────────────────

// @route   GET /api/classrooms/:id/gradebook
// @desc    Full Student x Level 3-Star Matrix, Stuck Alerts, Active Pairs, and Grade %
router.get('/:id/gradebook', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id)
      .populate('studentIds', 'fullName email grade avatarUrl lastSeen')
      .populate('teacherIds', 'fullName email')
      .lean();

    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const courseKey = String(req.query.courseKey || 'nanoquest');
    const totalLevels = Math.min(100, Math.max(1, Number(req.query.totalLevels) || 30));
    const pacing = getPacingForCourse(classroom, courseKey);

    await expireStalePairSessions(classroom._id);
    const activePairs = await PairSession.find({
      classroomId: classroom._id,
      active: true,
      expiresAt: { $gt: new Date() },
    })
      .populate('hostStudentId', 'fullName')
      .populate('memberIds', 'fullName avatarUrl')
      .populate('currentDriverId', 'fullName')
      .lean();

    const studentIds = (classroom.studentIds || []).map((s) => s._id);
    const studentNameMap = {};
    (classroom.studentIds || []).forEach((s) => {
      studentNameMap[String(s._id)] = s.fullName;
    });

    const allProgress = await LevelProgress.find({
      studentId: { $in: studentIds },
      courseKey,
    }).lean();

    // Index progress by studentId -> levelNumber
    const progressByStudent = {};
    let highestTouchedLevel = 1;

    for (const p of allProgress) {
      const sid = String(p.studentId);
      if (!progressByStudent[sid]) progressByStudent[sid] = {};
      progressByStudent[sid][p.levelNumber] = p;
      if (p.levelNumber > highestTouchedLevel && (p.bestStars > 0 || p.attempts > 0)) {
        highestTouchedLevel = Math.min(totalLevels, p.levelNumber);
      }
    }

    // Denominator for gradebook percentage: only count levels up to teacher's cap (or class frontier)
    const gradedLevelCount =
      pacing.maxUnlockedLevel !== null
        ? Math.min(pacing.maxUnlockedLevel, totalLevels)
        : highestTouchedLevel;

    const stuckAlerts = [];
    let classGradeSum = 0;
    let totalStarsAcrossClass = 0;

    const matrix = (classroom.studentIds || [])
      .slice()
      .sort((a, b) => (a.fullName || '').localeCompare(b.fullName || ''))
      .map((student) => {
        const sid = String(student._id);
        const sMap = progressByStudent[sid] || {};
        const cells = {};
        let studentTotalStars = 0;
        let completedCount = 0;
        let stuckCount = 0;
        let gradedPointsSum = 0;

        for (let lvl = 1; lvl <= totalLevels; lvl++) {
          const rec = sMap[lvl];
          if (rec) {
            studentTotalStars += rec.bestStars || 0;
            if (rec.bestStars >= pacing.minStarsToAdvance) completedCount++;
            if (rec.status === 'stuck') {
              stuckCount++;
              stuckAlerts.push({
                progressId: rec._id,
                studentId: sid,
                studentName: student.fullName,
                levelNumber: lvl,
                levelTitle: rec.levelTitle || `Level ${lvl}`,
                attempts: rec.attempts,
                hintsUsed: rec.hintsUsed,
                timeSpentSec: rec.timeSpentSec,
                lastError: rec.lastError || '',
              });
            }
            if (lvl <= gradedLevelCount) {
              gradedPointsSum += rec.gradePoints || 0;
            }
            cells[lvl] = {
              progressId: rec._id,
              bestStars: rec.bestStars,
              gradePoints: rec.gradePoints,
              status: rec.status,
              attempts: rec.attempts,
              hintsUsed: rec.hintsUsed,
              creditedViaPair: Boolean(rec.creditedViaPair),
              pairedWithNames: (rec.pairedWithIds || [])
                .map((pid) => studentNameMap[String(pid)])
                .filter(Boolean),
              hasCode: Boolean(rec.bestCode || rec.lastCode),
            };
          }
        }

        const gradePercent =
          gradedLevelCount > 0 ? Math.round(gradedPointsSum / gradedLevelCount) : 0;
        classGradeSum += gradePercent;
        totalStarsAcrossClass += studentTotalStars;

        const pairForStudent = activePairs.find((ap) =>
          ap.memberIds.some((m) => String(m._id) === sid)
        );

        return {
          student: {
            _id: student._id,
            fullName: student.fullName,
            email: student.email,
            grade: student.grade,
            avatarUrl: student.avatarUrl || '',
            lastSeen: student.lastSeen,
          },
          totalStars: studentTotalStars,
          completedCount,
          stuckCount,
          gradePercent,
          letterGrade: percentToLetterGrade(gradePercent),
          activePairId: pairForStudent ? String(pairForStudent._id) : null,
          cells,
        };
      });

    stuckAlerts.sort((a, b) => b.attempts - a.attempts || b.timeSpentSec - a.timeSpentSec);

    const studentCount = matrix.length;
    res.json({
      classroom: {
        _id: classroom._id,
        name: classroom.name,
        schoolName: classroom.schoolName,
        grade: classroom.grade,
        joinCode: classroom.joinCode,
        pairModeEnabled: classroom.pairModeEnabled !== false,
        maxPairSize: classroom.maxPairSize || 3,
        courseAccess: classroom.courseAccess || [],
      },
      courseKey,
      totalLevels,
      gradedLevelCount,
      pacing,
      summary: {
        studentCount,
        averageGradePercent: studentCount > 0 ? Math.round(classGradeSum / studentCount) : 0,
        stuckAlertCount: stuckAlerts.length,
        activePairCount: activePairs.length,
        totalStarsAcrossClass,
      },
      stuckAlerts,
      activePairs,
      matrix,
    });
  } catch (err) {
    console.error('Gradebook error:', err);
    res.status(500).json({ message: 'Failed to load classroom gradebook' });
  }
});

// @route   GET /api/classrooms/:id/submission/:progressId
// @desc    Inspect a student's code & attempt metrics (for Anonymous Projector Showcase)
router.get('/:id/submission/:progressId', [auth, teacher], async (req, res) => {
  try {
    const classroom = await Classroom.findById(req.params.id).lean();
    if (!classroom) return res.status(404).json({ message: 'Classroom not found' });
    if (!canManageClassroom(req.teacherUser, classroom)) {
      return res.status(403).json({ message: 'Not authorized for this classroom' });
    }

    const progress = await LevelProgress.findById(req.params.progressId)
      .populate('studentId', 'fullName grade')
      .populate('pairedWithIds', 'fullName')
      .lean();

    if (!progress) return res.status(404).json({ message: 'Submission not found' });

    res.json({
      submission: {
        _id: progress._id,
        courseKey: progress.courseKey,
        levelNumber: progress.levelNumber,
        levelTitle: progress.levelTitle,
        concept: progress.concept,
        studentName: progress.studentId?.fullName || 'Student',
        bestStars: progress.bestStars,
        gradePoints: progress.gradePoints,
        usedTargetConcept: progress.usedTargetConcept,
        bestStatementCount: progress.bestStatementCount,
        status: progress.status,
        attempts: progress.attempts,
        hintsUsed: progress.hintsUsed,
        timeSpentSec: progress.timeSpentSec,
        bestCode: progress.bestCode,
        lastCode: progress.lastCode,
        lastError: progress.lastError,
        creditedViaPair: progress.creditedViaPair,
        pairedWithNames: (progress.pairedWithIds || []).map((u) => u.fullName),
        lastPlayedAt: progress.lastPlayedAt,
      },
    });
  } catch (err) {
    console.error('Inspect submission error:', err);
    res.status(500).json({ message: 'Failed to load submission' });
  }
});

module.exports = router;
