const User = require('../models/User');

module.exports = async function (req, res, next) {
  try {
    const user = await User.findById(req.user.id);
    if (!user || (!user.isAdmin && !user.isSchoolAdmin && !user.isInstructor)) {
      return res.status(403).json({
        message: 'Access denied. Teachers, school admins, or platform admins only.',
      });
    }
    req.teacherUser = user;
    next();
  } catch (err) {
    console.error('Teacher Middleware Error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};
