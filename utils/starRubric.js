/**
 * Authoritative 3-Star Rubric, Gradebook Mapping & Stuck Detection
 * Shared across all FutureLab level-based coding games.
 */

const STAR_TO_GRADE_POINTS = {
  0: 0,
  1: 30,
  2: 80,
  3: 100,
};

const STUCK_THRESHOLDS = {
  attempts: 4,
  hintsUsed: 2,
  timeSpentSec: 300,
};

function starsToGradePoints(stars) {
  const clamped = Math.max(0, Math.min(3, Math.floor(Number(stars) || 0)));
  return STAR_TO_GRADE_POINTS[clamped];
}

function percentToLetterGrade(percent) {
  if (percent >= 90) return 'A';
  if (percent >= 80) return 'B';
  if (percent >= 70) return 'C';
  if (percent >= 50) return 'D';
  return 'F';
}

/**
 * Counts executable statements while blocking semicolon-packing cheats
 * and ignoring blank lines, comments, and standalone closing braces.
 */
function countExecutableStatements(code = '') {
  if (!code || typeof code !== 'string') return 0;
  let count = 0;
  const lines = code.split('\n');
  for (const rawLine of lines) {
    // Strip inline JS/Python comments
    const stripped = rawLine
      .replace(/\/\/.*$/, '')
      .replace(/#.*$/, '')
      .trim();
    if (!stripped || stripped === '}' || stripped === '{') continue;

    // Split semicolon-chained statements on the same line
    const parts = stripped
      .split(';')
      .map((p) => p.trim())
      .filter((p) => p && p !== '}' && p !== '{');
    count += parts.length;
  }
  return count;
}

/**
 * Computes progress status given current bestStars, metrics, and classroom pacing.
 */
function computeProgressStatus({
  bestStars = 0,
  attempts = 0,
  hintsUsed = 0,
  timeSpentSec = 0,
  minStarsToAdvance = 1,
}) {
  if (bestStars > 0) {
    return bestStars >= minStarsToAdvance ? 'completed' : 'needs_improvement';
  }
  if (
    attempts >= STUCK_THRESHOLDS.attempts ||
    hintsUsed >= STUCK_THRESHOLDS.hintsUsed ||
    timeSpentSec >= STUCK_THRESHOLDS.timeSpentSec
  ) {
    return 'stuck';
  }
  if (attempts > 0) {
    return 'in_progress';
  }
  return 'not_started';
}

/**
 * Evaluates a submission's star rating (0..3) and grade points (0|30|80|100).
 */
function evaluateSubmission({
  passed,
  code = '',
  statementCount,
  parStatements,
  twoStarMaxStatements,
  requiresConcept = false,
  usedTargetConcept = false,
}) {
  if (!passed) {
    return {
      stars: 0,
      gradePoints: 0,
      statementCount: statementCount ?? countExecutableStatements(code),
    };
  }

  const statements =
    typeof statementCount === 'number' && statementCount >= 0
      ? statementCount
      : countExecutableStatements(code);

  const par = typeof parStatements === 'number' && parStatements > 0 ? parStatements : 999;
  const twoStarMax =
    typeof twoStarMaxStatements === 'number' && twoStarMaxStatements > 0
      ? twoStarMaxStatements
      : par + 2;

  let stars = 1;
  if (requiresConcept) {
    if (usedTargetConcept && statements <= par) {
      stars = 3;
    } else if (usedTargetConcept) {
      stars = 2;
    } else {
      stars = 1;
    }
  } else {
    if (statements <= par) {
      stars = 3;
    } else if (statements <= twoStarMax) {
      stars = 2;
    } else {
      stars = 1;
    }
  }

  return {
    stars,
    gradePoints: starsToGradePoints(stars),
    statementCount: statements,
  };
}

module.exports = {
  STAR_TO_GRADE_POINTS,
  STUCK_THRESHOLDS,
  starsToGradePoints,
  percentToLetterGrade,
  countExecutableStatements,
  computeProgressStatus,
  evaluateSubmission,
};
