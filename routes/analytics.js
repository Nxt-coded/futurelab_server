const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const Activity = require('../models/Activity');
const Course = require('../models/Course');
const Assignment = require('../models/Assignment');
const LevelProgress = require('../models/LevelProgress');
const mongoose = require('mongoose');

function toDateKey(d) {
  const dt = new Date(d);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// @route   GET /api/analytics
// @desc    Get user's personalized analytics with timeframe filtering (includes games, quizzes, lessons, assignments, focus & LevelProgress)
router.get('/', auth, async (req, res) => {
  try {
    let userId = req.user.id;
    const { timeframe = 'week', userId: requestedUserId } = req.query;

    // Allow admins/instructors/school admins to inspect a specific student's analytics
    if (requestedUserId && (req.user.isAdmin || req.user.isInstructor || req.user.isSchoolAdmin)) {
      userId = requestedUserId;
    }

    const now = new Date();
    const startDate = new Date(now);
    const studyData = [];

    if (timeframe === 'today') {
      startDate.setHours(now.getHours() - 23, 0, 0, 0);
      for (let i = 0; i < 8; i++) {
        const bucketTime = new Date(startDate.getTime() + i * 3 * 3600000);
        studyData.push({
          label: `${bucketTime.getHours()}:00`,
          bucketStart: bucketTime.getTime(),
          bucketEnd: bucketTime.getTime() + 3 * 3600000,
          hours: 0,
          points: 0,
          tasks: 0,
        });
      }
    } else {
      const days = timeframe === 'month' ? 30 : 7;
      startDate.setHours(0, 0, 0, 0);
      startDate.setDate(startDate.getDate() - (days - 1)); // Inclusive of TODAY

      for (let i = 0; i < days; i++) {
        const d = new Date(startDate.getTime() + i * 86400000);
        studyData.push({
          label:
            timeframe === 'month'
              ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
              : d.toLocaleDateString('en-US', { weekday: 'short' }),
          date: toDateKey(d),
          hours: 0,
          points: 0,
          tasks: 0,
        });
      }
    }

    const [activities, levelProgressList] = await Promise.all([
      Activity.find({
        user: userId,
        createdAt: { $gte: startDate },
      }).sort({ createdAt: 1 }),
      LevelProgress.find({
        studentId: userId,
        lastPlayedAt: { $gte: startDate },
      }).sort({ lastPlayedAt: 1 }),
    ]);

    let totalPoints = 0;
    let totalMinutes = 0;
    let scoredCount = 0;
    let totalScore = 0;
    let completedTasks = 0;

    const findBucket = (timestamp) => {
      const ts = new Date(timestamp);
      if (timeframe === 'today') {
        const ms = ts.getTime();
        return (
          studyData.find((b) => ms >= b.bucketStart && ms < b.bucketEnd) ||
          studyData[studyData.length - 1]
        );
      }
      const key = toDateKey(ts);
      return studyData.find((b) => b.date === key);
    };

    // 1. Aggregate Activity logs (now including game & quiz!)
    const activityTitleSet = new Set();
    activities.forEach((act) => {
      const pts = Number(act.points) || 0;
      const mins = Number(act.duration) || 0;
      const sc = Number(act.score) || 0;

      if (act.type === 'focus') {
        totalMinutes += mins;
      } else {
        // lesson, assignment, quiz, game
        totalPoints += pts > 0 ? pts : 10;
        completedTasks += 1;
        // Estimate ~3 mins per completed game/quiz/lesson if duration wasn't explicitly sent
        totalMinutes += mins > 0 ? mins : 3;
        if (sc > 0) {
          totalScore += Math.min(100, sc);
          scoredCount += 1;
        } else if (pts > 0) {
          totalScore += pts >= 30 ? 100 : pts >= 20 ? 85 : 75;
          scoredCount += 1;
        }
        activityTitleSet.add(`${act.title}_${toDateKey(act.createdAt)}`);
      }

      const target = findBucket(act.createdAt);
      if (target) {
        if (act.type === 'focus') {
          target.hours = Number((target.hours + mins / 60).toFixed(2));
        } else {
          target.points += pts > 0 ? pts : 10;
          target.tasks += 1;
          target.hours = Number((target.hours + (mins > 0 ? mins : 3) / 60).toFixed(2));
        }
      }
    });

    // 2. Merge LevelProgress records (ConceptQuest, NanoQuest, PyQuest, etc.) without double-counting
    levelProgressList.forEach((lp) => {
      const mirrorTitle = `${lp.courseKey.toUpperCase()}: ${lp.levelTitle || `Level ${lp.levelNumber}`}`;
      const dateKey = toDateKey(lp.lastPlayedAt || lp.updatedAt);
      const alreadyCounted = activityTitleSet.has(`${mirrorTitle}_${dateKey}`);

      if (!alreadyCounted && (lp.bestStars > 0 || lp.attempts > 0)) {
        const pts = lp.bestStars > 0 ? lp.bestStars * 10 : 5;
        const mins = Math.max(1, Math.round((lp.timeSpentSec || 60) / 60));
        totalPoints += pts;
        totalMinutes += mins;
        if (lp.bestStars > 0) {
          completedTasks += 1;
          totalScore += lp.gradePoints || lp.bestStars * 33;
          scoredCount += 1;
        }

        const target = findBucket(lp.lastPlayedAt || lp.updatedAt);
        if (target) {
          target.points += pts;
          if (lp.bestStars > 0) target.tasks += 1;
          target.hours = Number((target.hours + mins / 60).toFixed(2));
        }
      }
    });

    // Clean internal bucket keys before sending
    const cleanStudyData = studyData.map(({ label, date, hours, points, tasks }) => ({
      label,
      date,
      hours: Number(hours.toFixed(2)),
      points,
      tasks,
    }));

    // 3. Skill Matrix
    const courses = await Course.find({ user: userId });

    // 4. Recent Quests
    const recentAssignments = await Assignment.find({
      user: userId,
      status: { $ne: 'Completed' },
    })
      .sort({ createdAt: -1 })
      .limit(3);

    const recentModules = [];
    courses
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 3)
      .forEach((course) => {
        const uncompleted = course.subCourses.find((m) => !m.isCompleted);
        if (uncompleted) {
          recentModules.push({
            id: uncompleted.id,
            title: uncompleted.title,
            category: course.title,
            icon: course.category === 'AI' ? '🧠' : course.category === 'Robotics' ? '🤖' : '💻',
            difficulty: 'REGULAR',
            reward: '250 XP',
            estimatedTime: uncompleted.duration || '45m',
            type: 'module',
            createdAt: course.updatedAt,
          });
        }
      });

    const transformedAssignments = recentAssignments.map((a) => ({
      id: a.id || a._id,
      title: a.title,
      category: a.subject,
      icon: '🎯',
      difficulty: a.priority.toUpperCase(),
      reward: `${a.points} XP`,
      estimatedTime: '30m',
      type: 'assignment',
      createdAt: a.createdAt,
    }));

    const recentQuests = [...transformedAssignments, ...recentModules]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 3);

    const skillMatrix = courses.map((course) => {
      const totalModules = course.subCourses.length;
      const completedModules = course.subCourses.filter((m) => m.isCompleted).length;
      const percentage = totalModules > 0 ? Math.round((completedModules / totalModules) * 100) : 0;
      let color = 'bg-indigo-500';
      if (course.category === 'Robotics') color = 'bg-cyan-400';
      if (course.category === 'AI') color = 'bg-violet-500';
      if (course.category === 'Science') color = 'bg-emerald-400';
      return { skill: course.title, level: percentage, color };
    });

    // 5. Recent Completed Activities (merge Activity + LevelProgress — exclude silent Active Lab Time heartbeat buckets from feed)
    const [recentActivitiesRaw, recentLevelsRaw] = await Promise.all([
      Activity.find({
        user: userId,
        type: { $in: ['quiz', 'lesson', 'game', 'assignment', 'focus'] },
        category: { $ne: 'Active Lab Time' },
      })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      LevelProgress.find({ studentId: userId })
        .sort({ lastPlayedAt: -1 })
        .limit(50)
        .lean(),
    ]);

    // Enrich skillMatrix with Activity categories & LevelProgress courses if Course list is sparse
    const skillMap = new Map();
    skillMatrix.forEach((s) => skillMap.set(s.skill.toLowerCase(), s));
    const categoryBuckets = new Map();
    recentActivitiesRaw.forEach((act) => {
      const cat = (act.category || act.type || 'General').trim();
      const prev = categoryBuckets.get(cat) || { count: 0, xp: 0 };
      prev.count += 1;
      prev.xp += Number(act.points) || 10;
      categoryBuckets.set(cat, prev);
    });
    recentLevelsRaw.forEach((lp) => {
      if (lp.bestStars > 0) {
        const cat = (lp.concept || lp.courseKey || 'Coding').trim();
        const prev = categoryBuckets.get(cat) || { count: 0, xp: 0 };
        prev.count += 1;
        prev.xp += lp.bestStars * 10;
        categoryBuckets.set(cat, prev);
      }
    });
    categoryBuckets.forEach((val, cat) => {
      const key = cat.toLowerCase();
      if (!skillMap.has(key)) {
        const pct = Math.min(100, Math.max(15, val.count * 12));
        skillMap.set(key, {
          skill: cat.charAt(0).toUpperCase() + cat.slice(1),
          level: pct,
          count: val.count,
          xp: val.xp,
          color: 'bg-indigo-500',
        });
      }
    });
    const enrichedSkillMatrix = Array.from(skillMap.values()).slice(0, 8);

    const transformedActivities = [
      ...recentActivitiesRaw.map((act) => ({
        id: String(act._id),
        title: act.title,
        type: act.type,
        category: act.category || act.type,
        icon:
          act.type === 'quiz'
            ? '📝'
            : act.type === 'game'
            ? '🎮'
            : act.type === 'lesson'
            ? '📚'
            : act.type === 'focus'
            ? '⏱️'
            : '🎯',
        reward: act.points || 0,
        score: act.score || 0,
        duration: act.duration || 0,
        createdAt: act.createdAt,
      })),
      ...recentLevelsRaw.map((lp) => ({
        id: `lp_${lp._id}`,
        title: `${lp.courseKey.toUpperCase()}: ${lp.levelTitle || `Level ${lp.levelNumber}`}`,
        type: 'game',
        category: lp.concept || lp.courseKey,
        icon: lp.bestStars > 0 ? '⭐' : '🧩',
        reward: lp.bestStars * 10,
        score: lp.gradePoints || 0,
        stars: lp.bestStars || 0,
        duration: Math.max(1, Math.round((lp.timeSpentSec || 60) / 60)),
        createdAt: lp.lastPlayedAt || lp.updatedAt,
      })),
    ]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 50);

    // 6. Lifetime Stats (Global)
    const [lifetimeStats, lifetimeLevels] = await Promise.all([
      Activity.aggregate([
        { $match: { user: new mongoose.Types.ObjectId(userId) } },
        {
          $group: {
            _id: null,
            totalPoints: { $sum: '$points' },
            totalDuration: {
              $sum: {
                $cond: [
                  { $gt: ['$duration', 0] },
                  '$duration',
                  { $cond: [{ $ne: ['$category', 'Active Lab Time'] }, 3, 0] },
                ],
              },
            },
            count: {
              $sum: {
                $cond: [{ $ne: ['$category', 'Active Lab Time'] }, 1, 0],
              },
            },
          },
        },
      ]),
      LevelProgress.aggregate([
        { $match: { studentId: new mongoose.Types.ObjectId(userId) } },
        {
          $group: {
            _id: null,
            totalStars: { $sum: '$bestStars' },
            totalTimeSec: { $sum: '$timeSpentSec' },
            clearedCount: { $sum: { $cond: [{ $gt: ['$bestStars', 0] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const globalStats = lifetimeStats[0] || { totalPoints: 0, totalDuration: 0, count: 0 };
    const globalLevels = lifetimeLevels[0] || { totalStars: 0, totalTimeSec: 0, clearedCount: 0 };
    const completedCoursesCount = await Course.countDocuments({ user: userId, progress: 100 });

    const avgEfficiency = scoredCount > 0 ? Math.round(totalScore / scoredCount) : 0;
    const gpa = scoredCount > 0 ? ((avgEfficiency / 100) * 4).toFixed(2) : '0.00';
    const labHoursNumeric = Number((totalMinutes / 60).toFixed(1));

    const estLifetimeMinutes = Math.round(
      (globalStats.totalDuration || 0) + (globalLevels.totalTimeSec || 0) / 60
    );

    res.json({
      studyData: cleanStudyData,
      skillMatrix: enrichedSkillMatrix,
      recentActivities: transformedActivities,
      recentQuests,
      summary: {
        gpa,
        labHours: labHoursNumeric,
        labMinutes: Math.round(totalMinutes),
        techChamp: totalPoints,
        efficiency: avgEfficiency,
        completedTasks,
      },
      lifetime: {
        totalPoints: Math.max(globalStats.totalPoints, globalLevels.totalStars * 10),
        totalHours: Number((estLifetimeMinutes / 60).toFixed(1)),
        totalMinutes: estLifetimeMinutes,
        totalActivities: globalStats.count + globalLevels.clearedCount,
        completedCourses: completedCoursesCount,
        totalStars: globalLevels.totalStars,
        lastActiveAt: transformedActivities[0]?.createdAt || null,
      },
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   POST /api/analytics/log
// @desc    Log any learning activity (lesson, quiz, game, etc.)
router.post('/log', auth, async (req, res) => {
  try {
    const { type, title, category, points, duration, score, gradeId, termId, lessonId } = req.body;
    const activity = new Activity({
      user: req.user.id,
      type,
      title,
      category,
      points: points || 10,
      duration: duration || 0,
      score: score || 0,
      gradeId,
      termId,
      lessonId,
    });
    await activity.save();

    res.json(activity);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   GET /api/analytics/scores/:gradeId
// @desc    Get lesson scores for a specific grade level
router.get('/scores/:gradeId', auth, async (req, res) => {
  try {
    const activities = await Activity.find({
      user: req.user.id,
      gradeId: req.params.gradeId,
      type: 'quiz',
    }).sort({ createdAt: -1 });

    const scoreMap = {};
    activities.forEach((act) => {
      const key = `${act.termId}_${act.lessonId}`;
      if (!scoreMap[key] || act.score > scoreMap[key]) {
        scoreMap[key] = act.score;
      }
    });

    res.json(scoreMap);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

module.exports = router;
