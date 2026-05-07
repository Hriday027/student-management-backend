const express = require('express');
const mongooseLib = require('mongoose');
const cors = require('cors');
require('dotenv').config();
const morgan = require('morgan');
const winston = require('winston');

const app = express();

// ==========================
// Middleware
// ==========================
app.use(express.json());
app.use(cors());

const stream = {
  write: (message) => logger.info(message.trim())
};
app.use(morgan('combined', { stream }));

app.use(express.static('public')); // static files

// ==========================
// MongoDB Connection with Retry Logic
// ==========================
let mongoConnected = false;
let mongoConnectAttempts = 0;
const MAX_RETRY_ATTEMPTS = 5;

const connectMongoDB = async () => {
  try {
    const mongoURI = process.env.MONGODB_URI || 'mongodb://localhost:27017/student-management-app';
    console.log(`Attempting to connect to MongoDB (attempt ${mongoConnectAttempts + 1}/${MAX_RETRY_ATTEMPTS})...`);
    
    await mongooseLib.connect(mongoURI);
    
    mongoConnected = true;
    mongoConnectAttempts = 0;
    console.log("✓ MongoDB connected successfully");
    return true;
  } catch (err) {
    console.error("✗ MongoDB connection error:", err.message);
    mongoConnected = false;
    mongoConnectAttempts++;
    
    if (mongoConnectAttempts < MAX_RETRY_ATTEMPTS) {
      console.log(`Retrying connection in 5 seconds... (${mongoConnectAttempts}/${MAX_RETRY_ATTEMPTS})`);
      setTimeout(() => connectMongoDB(), 5000);
    } else {
      console.error("✗ Max connection attempts reached. Server running without database.");
      console.error("✗ Please ensure MongoDB is running on:", process.env.MONGODB_URI);
    }
    return false;
  }
};

// ==========================
// Initialize Server and MongoDB
// ==========================
const initializeServer = async () => {
  await connectMongoDB();
};

initializeServer();

// ==========================
// Logger (Winston)
// ==========================
const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.File({ filename: "combined.log" }),
    new winston.transports.File({ filename: "errors.log", level: "error" }),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      ),
    }),
  ],
});

app.use(
  morgan(":method :url :status :res[content-length] - :response-time ms")
);

// Custom API Logger
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const duration = Date.now() - start;
    logger.info({
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration: `${duration}ms`,
      params: req.params,
      query: req.query,
      body: req.method !== "GET" ? req.body : undefined,
    });
  });
  next();
});

// ==========================
// Schemas
// ==========================

// STUDENT SCHEMA (FIXED)
const studentSchema = new mongooseLib.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    enrollmentDate: { type: Date, required: true },
    // Store course ID (reference to Course)
    course: { type: mongooseLib.Schema.Types.ObjectId, ref: 'course', required: true },
    // Store course name for quick display
    courseName: { type: String },
    status: {
      type: String,
      default: "active",
      enum: ["active", "inactive"],
    },
  },
  { timestamps: true }
);

// Pre-save hook to populate courseName from course ID
studentSchema.pre('save', async function(next) {
  try {
    if (this.course && !this.courseName) {
      const courseDoc = await mongooseLib.model('course').findById(this.course);
      if (courseDoc) {
        this.courseName = courseDoc.name;
      }
    }
    next();
  } catch (err) {
    next(err);
  }
});

// Pre-findByIdAndUpdate hook to update courseName
studentSchema.pre('findByIdAndUpdate', async function(next) {
  try {
    const update = this.getUpdate();
    if (update && update.course && !update.courseName) {
      const courseDoc = await mongooseLib.model('course').findById(update.course);
      if (courseDoc) {
        update.courseName = courseDoc.name;
      }
    }
    next();
  } catch (err) {
    next(err);
  }
});

const Student = mongooseLib.model("student", studentSchema);

// COURSE SCHEMA
const courseSchema = new mongooseLib.Schema(
  {
    name: { type: String, required: true, unique: true },
    description: { type: String, required: true },
    duration: { type: String, required: true },
    status: { type: String, default: "active", enum: ["active", "inactive"] },
  },
  { timestamps: true }
);

const Course = mongooseLib.model("course", courseSchema);

// ==========================
// COURSE ROUTES
// ==========================
app.get("/api/courses", async (req, res) => {
  try {
    const courses = await Course.find().sort({ name: 1 });
    res.json(courses);
  } catch (err) {
    console.error("Error fetching courses:", err);
    res.status(500).json({ message: "Failed to fetch courses" });
  }
});

// ==========================
// SEARCH COURSES (Must be before :id route)
// ==========================
app.get("/api/courses/search", async (req, res) => {
  try {
    const q = req.query.query;
    if (!q) {
      return res.status(400).json({ message: "Query parameter is required" });
    }

    const results = await Course.find({
      $or: [
        { name: { $regex: q, $options: "i" } },
        { description: { $regex: q, $options: "i" } },
        { status: { $regex: q, $options: "i" } },
      ],
    });

    res.json(results);
  } catch (err) {
    console.error("Error searching courses:", err);
    res.status(500).json({ message: "Failed to search courses" });
  }
});

app.post("/api/courses", async (req, res) => {
  try {
    const { name, description, duration, status } = req.body;

    // Validation
    if (!name || !description || !duration) {
      return res.status(400).json({ 
        message: "Missing required fields: name, description, duration" 
      });
    }

    const course = new Course({
      name: name.trim(),
      description: description.trim(),
      duration: String(duration).trim(),
      status: status || "active"
    });

    const saved = await course.save();
    res.status(201).json(saved);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: "Course name already exists" });
    }
    console.error("Error creating course:", err);
    res.status(500).json({ message: err.message || "Failed to create course" });
  }
});

app.put("/api/courses/:id", async (req, res) => {
  try {
    if (!mongooseLib.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid course ID" });
    }

    const { name, description, duration, status } = req.body;
    const updateData = {};
    
    if (name) updateData.name = name.trim();
    if (description) updateData.description = description.trim();
    if (duration) updateData.duration = String(duration).trim();
    if (status) updateData.status = status;

    const updated = await Course.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    );

    if (!updated) {
      return res.status(404).json({ message: "Course not found" });
    }
    res.json(updated);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: "Course name already exists" });
    }
    console.error("Error updating course:", err);
    res.status(500).json({ message: err.message || "Failed to update course" });
  }
});

app.delete("/api/courses/:id", async (req, res) => {
  try {
    if (!mongooseLib.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid course ID" });
    }

    const enrolled = await Student.countDocuments({ course: req.params.id });
    if (enrolled > 0) {
      return res.status(400).json({ 
        message: `Cannot delete course with ${enrolled} enrolled student(s)` 
      });
    }

    const deleted = await Course.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: "Course not found" });
    }
    res.json({ message: "Course deleted successfully" });
  } catch (err) {
    console.error("Error deleting course:", err);
    res.status(500).json({ message: "Failed to delete course" });
  }
});

app.get("/api/courses/:id", async (req, res) => {
  try {
    if (!mongooseLib.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid course ID" });
    }

    const data = await Course.findById(req.params.id);
    if (!data) {
      return res.status(404).json({ message: "Course not found" });
    }
    res.json(data);
  } catch (err) {
    console.error("Error fetching course:", err);
    res.status(500).json({ message: "Failed to fetch course" });
  }
});

// ==========================
// STUDENT ROUTES
// ==========================
app.post("/api/students", async (req, res) => {
  try {
    const { name, email, enrollmentDate, course, status } = req.body;

    // Validation
    if (!name || !email || !enrollmentDate || !course) {
      return res.status(400).json({ 
        message: "Missing required fields: name, email, enrollmentDate, course" 
      });
    }

    // Verify course exists
    const courseExists = await Course.findById(course);
    if (!courseExists) {
      return res.status(404).json({ message: "Course not found" });
    }

    const student = new Student({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      enrollmentDate: new Date(enrollmentDate),
      course,
      courseName: courseExists.name,
      status: status || "active"
    });

    const saved = await student.save();
    res.status(201).json(saved);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: "Email already exists" });
    }
    console.error("Error creating student:", err);
    res.status(500).json({ message: err.message || "Failed to create student" });
  }
});

app.get("/api/students", async (req, res) => {
  try {
    const data = await Student.find()
      .populate('course', 'name')
      .sort({ createdAt: -1 });
    res.json(data);
  } catch (err) {
    console.error("Error fetching students:", err);
    res.status(500).json({ message: "Failed to fetch students" });
  }
});

// ==========================
// SEARCH STUDENTS (Must be before :id route)
// ==========================
app.get("/api/students/search", async (req, res) => {
  try {
    const q = req.query.query;
    if (!q) {
      return res.status(400).json({ message: "Query parameter is required" });
    }

    const results = await Student.find({
      $or: [
        { name: { $regex: q, $options: "i" } },
        { email: { $regex: q, $options: "i" } },
        { courseName: { $regex: q, $options: "i" } },
      ],
    }).populate('course', 'name');

    res.json(results);
  } catch (err) {
    console.error("Error searching students:", err);
    res.status(500).json({ message: "Failed to search students" });
  }
});

app.get("/api/students/:id", async (req, res) => {
  try {
    if (!mongooseLib.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid student ID" });
    }

    const data = await Student.findById(req.params.id).populate('course', 'name');
    if (!data) {
      return res.status(404).json({ message: "Student not found" });
    }
    res.json(data);
  } catch (err) {
    console.error("Error fetching student:", err);
    res.status(500).json({ message: "Failed to fetch student" });
  }
});

app.put("/api/students/:id", async (req, res) => {
  try {
    if (!mongooseLib.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid student ID" });
    }

    const { name, email, enrollmentDate, course, status } = req.body;
    
    const updateData = {};
    if (name) updateData.name = name.trim();
    if (email) updateData.email = email.toLowerCase().trim();
    if (enrollmentDate) updateData.enrollmentDate = new Date(enrollmentDate);
    if (course) {
      // Verify course exists
      const courseExists = await Course.findById(course);
      if (!courseExists) {
        return res.status(404).json({ message: "Course not found" });
      }
      updateData.course = course;
      updateData.courseName = courseExists.name;
    }
    if (status) updateData.status = status;

    const updated = await Student.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    ).populate('course', 'name');

    if (!updated) {
      return res.status(404).json({ message: "Student not found" });
    }
    res.json(updated);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: "Email already exists" });
    }
    console.error("Error updating student:", err);
    res.status(500).json({ message: err.message || "Failed to update student" });
  }
});

app.delete("/api/students/:id", async (req, res) => {
  try {
    if (!mongooseLib.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid student ID" });
    }

    const deleted = await Student.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: "Student not found" });
    }
    res.json({ message: "Student deleted successfully" });
  } catch (err) {
    console.error("Error deleting student:", err);
    res.status(500).json({ message: "Failed to delete student" });
  }
});

// ==========================
// DASHBOARD STATS (FIXED ROUTE)
// ==========================
app.get("/api/students/dashboard/stats", async (req, res) => {
  try {
    const totalStudents = await Student.countDocuments();
    const activeStudents = await Student.countDocuments({ status: "active" });
    const inactiveStudents = await Student.countDocuments({ status: "inactive" });
    const totalCourses = await Course.countDocuments();
    const activeCourses = await Course.countDocuments({ status: "active" });
    const graduates = inactiveStudents;

    res.json({
      totalStudents,
      activeStudents,
      inactiveStudents,
      totalCourses,
      activecourses: activeCourses, // Note: keeping typo for frontend compatibility
      graduates,
      successRate:
        totalStudents > 0
          ? Math.round((graduates / totalStudents) * 100)
          : 0,
    });
  } catch (err) {
    console.error("Error fetching dashboard stats:", err);
    res.status(500).json({ message: "Failed to fetch dashboard stats" });
  }
});

// ==========================
// Connection Status Endpoint
// ==========================
app.get("/api/status", (req, res) => {
  res.json({ 
    status: mongoConnected ? "connected" : "disconnected",
    message: mongoConnected ? "MongoDB is connected" : "MongoDB is disconnected"
  });
});

// ==========================
// HEALTH CHECK
// ==========================
app.get("/health", (req, res) => {
  res.json({ status: "OK", uptime: process.uptime() });
});

// ==========================
// Start Server
// ==========================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`Server running on port ${PORT}`);
  console.log(`Frontend: Open Frontend/index.html in browser`);
  console.log(`API Base: http://localhost:${PORT}`);
  if (!mongoConnected) {
    console.log(`\n⚠️  MongoDB not connected. Retrying...`);
  }
  console.log(`${'='.repeat(60)}\n`);
});
