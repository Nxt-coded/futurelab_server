const express = require("express");
const router = express.Router();
const jwt = require("jsonwebtoken");
const SuperTest = require("../models/SuperTest");
const SuperTestResult = require("../models/SuperTestResult");
const User = require("../models/User");
const auth = require("../middleware/auth");

async function requireStaff(req, res, next) {
  try {
    const user = await User.findById(req.user.id).select("isAdmin isSchoolAdmin isInstructor");
    if (!user || (!user.isAdmin && !user.isSchoolAdmin && !user.isInstructor)) {
      return res.status(403).json({ success: false, message: "Only instructors and admins can manage Super Tests." });
    }
    req.staffUser = user;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, message: "Authorization check failed" });
  }
}

async function isRequestFromStaff(req) {
  const token = req.header("x-auth-token");
  if (!token || !process.env.JWT_SECRET) return false;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id).select("isAdmin isSchoolAdmin isInstructor");
    return Boolean(user && (user.isAdmin || user.isSchoolAdmin || user.isInstructor));
  } catch {
    return false;
  }
}

function stripCorrectAnswers(testDoc) {
  const obj = typeof testDoc.toObject === "function" ? testDoc.toObject() : { ...testDoc };
  if (Array.isArray(obj.questions)) {
    obj.questions = obj.questions.map((q) => {
      if (q.type === "cbt") {
        const { correctOption, ...rest } = q;
        return rest;
      }
      return q;
    });
  }
  return obj;
}

// Create a new Super Test (Admin / School Admin / Instructor only)
router.post("/", auth, requireStaff, async (req, res) => {
  try {
    const { title, description, schoolId, questions, durationMinutes } = req.body;
    const test = new SuperTest({
      title,
      description,
      schoolId,
      questions,
      durationMinutes,
    });
    await test.save();
    res.status(201).json({ success: true, data: test });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Fetch all tests for a specific school (strips CBT correctOption for students!)
router.get("/school/:schoolId", async (req, res) => {
  try {
    const staff = await isRequestFromStaff(req);
    const tests = await SuperTest.find({ schoolId: req.params.schoolId, isActive: true });
    const payload = staff ? tests : tests.map(stripCorrectAnswers);
    res.status(200).json({ success: true, data: payload });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Check if student has already completed the test
router.get("/check/:testId/:studentId", async (req, res) => {
  try {
    const { testId, studentId } = req.params;
    const existingResult = await SuperTestResult.findOne({ testId, studentId });
    if (existingResult) {
      return res.status(200).json({ success: true, completed: true, data: existingResult });
    }
    res.status(200).json({ success: true, completed: false });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Check if student details already exist for a test
router.post("/check-details", async (req, res) => {
  try {
    const { testId, fullName, className, schoolName } = req.body;

    if (!fullName || !className || !schoolName) {
      return res.status(400).json({ success: false, message: "All student details (Full Name, Class, School Name) are required." });
    }

    const existingResult = await SuperTestResult.findOne({
      testId,
      fullName: { $regex: new RegExp("^" + fullName.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + "$", "i") },
      className: { $regex: new RegExp("^" + className.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + "$", "i") },
      schoolName: { $regex: new RegExp("^" + schoolName.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + "$", "i") }
    });

    if (existingResult) {
      return res.status(200).json({ success: true, exists: true });
    }

    res.status(200).json({ success: true, exists: false });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Submit a test result (Student) — CBT items are graded authoritatively on the server
router.post("/submit", async (req, res) => {
  try {
    const { testId, studentId, schoolId, responses, fullName, className, schoolName } = req.body;

    if (!fullName || !className || !schoolName) {
      return res.status(400).json({ success: false, message: "All student details (Full Name, Class, School Name) are required." });
    }

    const test = await SuperTest.findById(testId);
    if (!test) {
      return res.status(404).json({ success: false, message: "Super Test not found." });
    }

    // Verify test isn't already taken with these details (case-insensitive)
    const existingResult = await SuperTestResult.findOne({
      testId,
      fullName: { $regex: new RegExp("^" + fullName.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + "$", "i") },
      className: { $regex: new RegExp("^" + className.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + "$", "i") },
      schoolName: { $regex: new RegExp("^" + schoolName.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + "$", "i") }
    });

    if (existingResult) {
      return res.status(400).json({ success: false, message: "A student with these details has already completed this test." });
    }

    // Grade CBT responses server-side against test.questions
    const gradedResponses = Array.isArray(responses)
      ? responses.map((resp, idx) => {
          const q = test.questions[resp.questionIndex !== undefined ? resp.questionIndex : idx];
          if (q && q.type === "cbt") {
            const selected = String(resp.selectedOption || resp.answer || "").trim().toUpperCase();
            const expected = String(q.correctOption || "").trim().toUpperCase();
            const cbtScore = selected && expected && selected === expected ? 100 : 0;
            return { ...resp, score: cbtScore };
          }
          // Clamp UI question scores to valid [0, 100] range
          const clamped = Math.max(0, Math.min(100, Number(resp.score) || 0));
          return { ...resp, score: clamped };
        })
      : [];

    // Calculate total score
    let totalScore = 0;
    if (gradedResponses.length > 0) {
      const sum = gradedResponses.reduce((acc, curr) => acc + (curr.score || 0), 0);
      totalScore = Math.round(sum / gradedResponses.length);
    }

    const result = new SuperTestResult({
      testId,
      studentId: studentId || undefined,
      schoolId: schoolId || undefined,
      fullName: fullName.trim(),
      className: className.trim(),
      schoolName: schoolName.trim(),
      responses: gradedResponses,
      totalScore,
    });
    await result.save();
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Fetch all test results for a specific school (Admin / Staff Only)
router.get("/results/:schoolId", auth, requireStaff, async (req, res) => {
  try {
    const results = await SuperTestResult.find({ schoolId: req.params.schoolId })
      .populate("testId", "title")
      .populate("studentId", "fullName email")
      .sort({ createdAt: -1 });
    res.status(200).json({ success: true, data: results });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete a test result (Admin / Staff Only)
router.delete("/results/:resultId", auth, requireStaff, async (req, res) => {
  try {
    await SuperTestResult.findByIdAndDelete(req.params.resultId);
    res.status(200).json({ success: true, message: "Result cleared successfully" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete a test (Admin / Staff Only)
router.delete("/:testId", auth, requireStaff, async (req, res) => {
  try {
    await SuperTest.findByIdAndDelete(req.params.testId);
    await SuperTestResult.deleteMany({ testId: req.params.testId });
    res.status(200).json({ success: true, message: "Test deleted successfully" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update an existing Super Test (Admin / Staff Only)
router.put("/:testId", auth, requireStaff, async (req, res) => {
  try {
    const { title, description, questions, durationMinutes } = req.body;
    const test = await SuperTest.findByIdAndUpdate(
      req.params.testId,
      {
        title,
        description,
        questions,
        durationMinutes,
      },
      { new: true }
    );
    if (!test) {
      return res.status(404).json({ success: false, message: "Test not found" });
    }
    res.status(200).json({ success: true, data: test });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
