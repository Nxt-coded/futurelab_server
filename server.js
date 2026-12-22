const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/user");
const assignmentRoutes = require("./routes/assignments");
const courseRoutes = require("./routes/courses");
const analyticsRoutes = require("./routes/analytics");
const schoolRoutes = require("./routes/schools");
const nextTeachRoutes = require("./routes/nextTeach");
const projectRoutes = require("./routes/projects");
const reportRoutes = require("./routes/reports");
const paymentRoutes = require("./routes/payment");
const blogRoutes = require("./routes/blog");
const calendarRoutes = require("./routes/calendar");
const superTestRoutes = require("./routes/superTest");
const classroomRoutes = require("./routes/classrooms");

const http = require("http");
const { Server } = require("socket.io");
const { initSocket } = require("./sockets/battleSocket");
const { initTugSocket } = require("./sockets/tugOfWarSocket");
const { initMazeSocket } = require("./sockets/mazeSocket");
const { initChallengeSocket } = require("./sockets/challengeSocket");
const { initDinoSocket } = require("./sockets/dinoSocket");
const { initInvaderSocket } = require("./sockets/invaderSocket");
const { initClassroomSocket } = require("./sockets/classroomSocket");

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);

// Initialize Sockets
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

app.set("io", io);

// Per-user room registration for instant session revocation (e.g. account deletion / block)
io.on("connection", (socket) => {
  socket.on("user:register", (payload) => {
    const uid = payload && payload.userId ? String(payload.userId) : null;
    if (uid) {
      socket.join(`user:${uid}`);
    }
  });
});

initSocket(io);
initTugSocket(io);
initMazeSocket(io);
initChallengeSocket(io);
initDinoSocket(io);
initInvaderSocket(io);
initClassroomSocket(io);

// Security headers & core middleware
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  next();
});
app.use(express.json({ limit: "2mb" }));
app.use(cors());

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/user", userRoutes);
app.use("/api/assignments", assignmentRoutes);
app.use("/api/courses", courseRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/schools", schoolRoutes);
app.use("/api/next-teach", nextTeachRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/blog", blogRoutes);
app.use("/api/calendar", calendarRoutes);
app.use("/api/super-test", superTestRoutes);
app.use("/api/classrooms", classroomRoutes);

// Database Connection — credentials must come from environment variables (never hardcoded)
const PORT = process.env.PORT || 5000;
const MONGO_URI = process.env.MONGO_URI;

// MongoDB connection with retry logic
const connectDB = async () => {
  if (!MONGO_URI) {
    console.error("❌ CRITICAL: MONGO_URI environment variable is not set. Database disabled.");
    return;
  }
  try {
    await mongoose.connect(MONGO_URI, {
      serverSelectionTimeoutMS: 5000, // Timeout after 5s instead of 30s
    });
    console.log(`✅ MongoDB Connected (${mongoose.connection.host}/${mongoose.connection.name})`);
  } catch (err) {
    console.error("❌ MongoDB connection error:", err.message);
    console.log(
      "⚠️  Server will continue without MongoDB (Code Battle will still work)",
    );
    console.log(
      "💡 To fix: Check your internet connection or MongoDB Atlas IP whitelist",
    );
  }
};

// default link

app.get("/", (req, res) => {
  return res.status(200).json({
    success: true,
    data: "Everything is working fine!",
  });
});

// Start server immediately, connect to MongoDB in background
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`🎮 Code Battle available at http://localhost:${PORT}`);
  connectDB(); // Connect to MongoDB in background
});
