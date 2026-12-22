const express = require('express');
const router = express.Router();
const Assignment = require('../models/Assignment');
const Activity = require('../models/Activity');
const User = require('../models/User');
const auth = require('../middleware/auth');

function sanitizeAssignmentForStudent(taskObj) {
  if (!Array.isArray(taskObj.questions)) return taskObj;
  return {
    ...taskObj,
    questions: taskObj.questions.map((q) => ({
      _id: q._id,
      text: q.text,
      options: q.options,
      // correctAnswer intentionally stripped from student responses
    })),
  };
}

// @route   GET /api/assignments
// @desc    Get all shared assignments + user specific status (strips answers for students)
router.get('/', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const isStaff = Boolean(user.isAdmin || user.isSchoolAdmin || user.isInstructor);

    const query = {
      $or: [
        { targetSchools: { $in: ['General', 'Global', 'general', 'global'] } },
        { targetSchools: { $in: [user.schoolName] } },
        { user: req.user.id }
      ]
    };

    if (user.isAdmin) {
      delete query.$or;
    }

    const assignments = await Assignment.find(query).sort({ createdAt: -1 });

    const activities = await Activity.find({
      user: req.user.id,
      type: 'assignment'
    });

    const enrichedAssignments = assignments.map(task => {
      const completion = activities.find(act => act.title === task.title);
      let taskObj = task.toJSON();

      if (!isStaff) {
        taskObj = sanitizeAssignmentForStudent(taskObj);
      }

      if (completion) {
        return {
          ...taskObj,
          status: 'Completed',
          score: completion.score
        };
      }
      return taskObj;
    });

    res.json(enrichedAssignments);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   POST /api/assignments
// @desc    Create a new assignment template
router.post('/', auth, async (req, res) => {
  const { title, subject, dueDate, priority, points, questions, targetSchools } = req.body;

  try {
    const user = await User.findById(req.user.id);
    if (!user || (!user.isAdmin && !user.isSchoolAdmin && !user.isInstructor)) {
      return res.status(403).json({ message: 'Only instructors and admins can create assignments' });
    }

    const newAssignment = new Assignment({
      title,
      subject,
      dueDate,
      priority,
      points,
      user: req.user.id,
      status: 'Not Started',
      questions: questions || [],
      targetSchools: targetSchools || (user.isSchoolAdmin ? [user.schoolName] : ['General'])
    });

    const assignment = await newAssignment.save();
    res.json(assignment);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   PUT /api/assignments/:id
// @desc    Submit quiz answers (server-side graded) OR edit master template (staff/creator only)
router.put('/:id', auth, async (req, res) => {
  try {
    let assignment = await Assignment.findById(req.params.id);
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });

    const currentUser = await User.findById(req.user.id);
    const isStaff = Boolean(currentUser && (currentUser.isAdmin || currentUser.isSchoolAdmin || currentUser.isInstructor));

    // SCENARIO A: Student submitting quiz answers (graded authoritatively on server)
    if (req.body.answers !== undefined || req.body.score !== undefined || (req.body.status === 'Completed' && !req.body.questions)) {
      let computedScore = 0;
      let correctCount = 0;
      const totalQuestions = Array.isArray(assignment.questions) ? assignment.questions.length : 0;

      if (totalQuestions > 0 && req.body.answers && typeof req.body.answers === 'object') {
        assignment.questions.forEach((q, idx) => {
          const submitted = Array.isArray(req.body.answers)
            ? req.body.answers[idx]
            : req.body.answers[idx] ?? req.body.answers[String(idx)];
          if (Number(submitted) === Number(q.correctAnswer)) {
            correctCount += 1;
          }
        });
        computedScore = Math.round((correctCount / totalQuestions) * 100);
      } else if (totalQuestions === 0) {
        computedScore = Math.max(0, Math.min(100, Number(req.body.score) || 0));
      } else {
        return res.status(400).json({ message: 'Quiz answers are required for server grading.' });
      }

      const earnedPoints = Math.round((assignment.points || 50) * (computedScore / 100));

      const activity = new Activity({
        user: req.user.id,
        type: 'assignment',
        title: assignment.title,
        category: assignment.subject,
        points: earnedPoints,
        score: computedScore
      });
      await activity.save();

      const safeTask = isStaff ? assignment.toJSON() : sanitizeAssignmentForStudent(assignment.toJSON());

      return res.json({
        ...safeTask,
        status: computedScore >= 70 ? 'Completed' : 'In Progress',
        score: computedScore,
        correctCount,
        totalQuestions,
        earnedPoints
      });
    }

    // SCENARIO B: Staff/creator editing the master template
    if (assignment.user.toString() !== req.user.id && !(currentUser && currentUser.isAdmin)) {
      return res.status(403).json({ message: 'Only the creator or an admin can edit this template' });
    }

    assignment = await Assignment.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { new: true }
    );

    res.json(assignment);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// @route   DELETE /api/assignments/:id
// @desc    Delete an assignment
router.delete('/:id', auth, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id);

    if (!assignment) {
      return res.status(404).json({ message: 'Assignment not found' });
    }

    const currentUser = await User.findById(req.user.id);
    if (assignment.user.toString() !== req.user.id && !(currentUser && currentUser.isAdmin)) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    await Assignment.findByIdAndDelete(req.params.id);

    res.json({ message: 'Assignment removed' });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

module.exports = router;
