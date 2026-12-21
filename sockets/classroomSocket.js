let ioInstance = null;

function initClassroomSocket(io) {
  ioInstance = io;

  io.on('connection', (socket) => {
    socket.on('classroom:join', ({ classroomId, userId, role }) => {
      if (!classroomId) return;
      const room = `classroom:${classroomId}`;
      socket.join(room);
      socket.data.classroomId = classroomId;
      socket.data.userId = userId || null;
      socket.data.role = role || 'student';
    });

    socket.on('classroom:leave', ({ classroomId }) => {
      if (!classroomId) return;
      socket.leave(`classroom:${classroomId}`);
    });
  });
}

function emitPacingUpdate(classroomId, payload) {
  if (!ioInstance || !classroomId) return;
  ioInstance.to(`classroom:${classroomId}`).emit('classroom:pacing_updated', {
    classroomId: String(classroomId),
    ...payload,
  });
}

function emitProgressUpdate(classroomId, payload) {
  if (!ioInstance || !classroomId) return;
  ioInstance.to(`classroom:${classroomId}`).emit('classroom:progress_updated', {
    classroomId: String(classroomId),
    ...payload,
  });
}

function emitPairUpdate(classroomId, payload) {
  if (!ioInstance || !classroomId) return;
  ioInstance.to(`classroom:${classroomId}`).emit('classroom:pair_updated', {
    classroomId: String(classroomId),
    ...payload,
  });
}

function emitCourseAccessUpdate(classroomId, payload) {
  if (!ioInstance || !classroomId) return;
  ioInstance.to(`classroom:${classroomId}`).emit('classroom:courses_updated', {
    classroomId: String(classroomId),
    ...payload,
  });
}

module.exports = {
  initClassroomSocket,
  emitPacingUpdate,
  emitProgressUpdate,
  emitPairUpdate,
  emitCourseAccessUpdate,
};
