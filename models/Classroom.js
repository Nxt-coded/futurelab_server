const mongoose = require('mongoose');

const coursePacingSchema = new mongoose.Schema(
  {
    courseKey: { type: String, required: true, trim: true },
    maxUnlockedLevel: { type: Number, default: null }, // null = unlimited
    minStarsToAdvance: { type: Number, enum: [1, 2, 3], default: 1 },
    superHintsEnabled: { type: Boolean, default: true },
    activeUnitLabel: { type: String, default: '', trim: true },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const courseAccessSchema = new mongoose.Schema(
  {
    cardId: { type: String, required: true, trim: true },
    mode: { type: String, enum: ['auto', 'unlocked', 'locked'], default: 'auto' },
  },
  { _id: false }
);

const classroomSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    schoolName: { type: String, default: '', trim: true },
    grade: { type: String, default: '', trim: true },
    joinCode: { type: String, required: true, unique: true, uppercase: true, trim: true },
    teacherIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    studentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    pacing: { type: [coursePacingSchema], default: [] },
    courseAccess: { type: [courseAccessSchema], default: [] },
    pairModeEnabled: { type: Boolean, default: true },
    maxPairSize: { type: Number, min: 2, max: 4, default: 3 },
    isArchived: { type: Boolean, default: false },
  },
  { timestamps: true }
);

classroomSchema.index({ schoolName: 1, isArchived: 1 });
classroomSchema.index({ teacherIds: 1 });
classroomSchema.index({ studentIds: 1 });

module.exports = mongoose.model('Classroom', classroomSchema);
