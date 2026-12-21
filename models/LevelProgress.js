const mongoose = require('mongoose');

const levelProgressSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    classroomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Classroom',
      default: null,
    },
    courseKey: {
      type: String,
      required: true,
      trim: true,
    },
    levelNumber: {
      type: Number,
      required: true,
    },
    levelTitle: {
      type: String,
      default: '',
    },
    concept: {
      type: String,
      default: '',
    },
    bestStars: {
      type: Number,
      min: 0,
      max: 3,
      default: 0,
    },
    gradePoints: {
      type: Number,
      enum: [0, 30, 80, 100],
      default: 0,
    },
    usedTargetConcept: {
      type: Boolean,
      default: false,
    },
    bestStatementCount: {
      type: Number,
      default: null,
    },
    status: {
      type: String,
      enum: ['not_started', 'in_progress', 'stuck', 'needs_improvement', 'completed'],
      default: 'not_started',
    },
    attempts: {
      type: Number,
      default: 0,
    },
    hintsUsed: {
      type: Number,
      default: 0,
    },
    timeSpentSec: {
      type: Number,
      default: 0,
    },
    bestCode: {
      type: String,
      default: '',
    },
    lastCode: {
      type: String,
      default: '',
    },
    lastError: {
      type: String,
      default: '',
    },
    pairSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PairSession',
      default: null,
    },
    pairedWithIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    creditedViaPair: {
      type: Boolean,
      default: false,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    lastPlayedAt: {
      type: Date,
      default: Date.now,
    },
    clientUpdatedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

levelProgressSchema.index({ studentId: 1, courseKey: 1, levelNumber: 1 }, { unique: true });
levelProgressSchema.index({ classroomId: 1, courseKey: 1, levelNumber: 1 });

module.exports = mongoose.model('LevelProgress', levelProgressSchema);
