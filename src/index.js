"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_ical_1 = __importDefault(require("node-ical"));
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const CALENDAR_URL = "http://stundenplan.fh-ooe.at/ics/d9806c7f5b0746697b.ics";
const PORT = 3000;
let cachedRelevantEvents = [];
let lastSyncAt = null;
let isSyncing = false;
const attendanceFilePath = path_1.default.join(process.cwd(), "data", "attendance.json");
function ensureAttendanceFile() {
    const dir = path_1.default.dirname(attendanceFilePath);
    if (!fs_1.default.existsSync(dir)) {
        fs_1.default.mkdirSync(dir, { recursive: true });
    }
    if (!fs_1.default.existsSync(attendanceFilePath)) {
        fs_1.default.writeFileSync(attendanceFilePath, "{}", "utf8");
    }
}
function readAttendanceMap() {
    ensureAttendanceFile();
    const raw = fs_1.default.readFileSync(attendanceFilePath, "utf8");
    if (!raw.trim())
        return {};
    return JSON.parse(raw);
}
function writeAttendanceMap(data) {
    ensureAttendanceFile();
    fs_1.default.writeFileSync(attendanceFilePath, JSON.stringify(data, null, 2), "utf8");
}
function getEventId(event) {
    return `${event.code}__${event.start.toISOString()}`;
}
function getTextValue(value) {
    if (!value)
        return "";
    if (typeof value === "string")
        return value;
    if (typeof value === "object" && "val" in value)
        return String(value.val ?? "");
    return String(value);
}
function extractCourseName(description) {
    const lines = description
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
    return {
        code: lines[0] ?? "",
        courseName: lines[1] ?? ""
    };
}
function extractCourseShort(code) {
    const parts = code.split("_");
    if (parts.length < 2)
        return "";
    const raw = parts[1];
    const match = raw.match(/^([A-Z0-9]+?)(?=\d)/);
    // @ts-ignore
    return match ? match[1] : raw;
}
function extractLvType(code) {
    const parts = code.split("_");
    if (parts.length < 2)
        return "";
    const raw = parts[1];
    if (raw && raw.includes("IL"))
        return "IL";
    if (raw && raw.includes("UE"))
        return "UE";
    if (raw && raw.includes("VO"))
        return "VO";
    return "";
}
function calculateEh(minutes) {
    if (minutes <= 50)
        return 1;
    if (minutes <= 100)
        return 2;
    if (minutes <= 150)
        return 3;
    if (minutes <= 200)
        return 4;
    return Math.round(minutes / 45);
}
function getRelevantEvents(events, rangeStart, rangeEnd) {
    return events
        .filter((event) => {
        const isRelevantType = event.lvType === "IL" || event.lvType === "UE";
        const isInRange = event.start >= rangeStart && event.start <= rangeEnd;
        return isRelevantType && isInRange;
    })
        .sort((a, b) => a.start.getTime() - b.start.getTime());
}
function getCourseProgress(events) {
    const grouped = new Map();
    const attendanceMap = readAttendanceMap();
    const now = new Date();
    for (const event of events) {
        const key = event.courseShort || event.courseName;
        if (!grouped.has(key)) {
            grouped.set(key, {
                courseShort: event.courseShort,
                courseName: event.courseName,
                totalIlEh: 0,
                totalUeEh: 0,
                completedIlEh: 0,
                completedUeEh: 0
            });
        }
        const progress = grouped.get(key);
        const eventId = getEventId(event);
        const attendanceStatus = attendanceMap[eventId] ?? "attended";
        const isPast = event.start < now;
        const countsAsCompleted = isPast && attendanceStatus !== "missed";
        if (event.lvType === "IL") {
            progress.totalIlEh += event.eh;
            if (countsAsCompleted) {
                progress.completedIlEh += event.eh;
            }
        }
        else if (event.lvType === "UE") {
            progress.totalUeEh += event.eh;
            if (countsAsCompleted) {
                progress.completedUeEh += event.eh;
            }
        }
    }
    return Array.from(grouped.values())
        .map((item) => {
        const totalEh = item.totalIlEh + item.totalUeEh;
        const completedEh = item.completedIlEh + item.completedUeEh;
        const remainingEh = totalEh - completedEh;
        const progressPercent = totalEh > 0 ? (completedEh / totalEh) * 100 : 0;
        return {
            courseShort: item.courseShort,
            courseName: item.courseName,
            totalIlEh: item.totalIlEh,
            totalUeEh: item.totalUeEh,
            totalEh,
            completedIlEh: item.completedIlEh,
            completedUeEh: item.completedUeEh,
            completedEh,
            remainingEh,
            progressPercent
        };
    })
        .sort((a, b) => a.courseName.localeCompare(b.courseName, "de"));
}
function parseEvent(event) {
    const description = getTextValue(event.description);
    const location = getTextValue(event.location);
    const { code, courseName } = extractCourseName(description);
    const courseShort = extractCourseShort(code);
    const lvType = extractLvType(code);
    const durationMinutes = Math.round((event.end.getTime() - event.start.getTime()) / 1000 / 60);
    const eh = calculateEh(durationMinutes);
    return {
        code,
        courseShort,
        courseName,
        lvType,
        start: event.start,
        end: event.end,
        location,
        durationMinutes,
        eh
    };
}
function buildCourseEvents(events, courseShort) {
    const attendanceMap = readAttendanceMap();
    const now = new Date();
    return events
        .filter((event) => event.courseShort === courseShort)
        .sort((a, b) => a.start.getTime() - b.start.getTime())
        .map((event) => {
        const id = getEventId(event);
        return {
            id,
            code: event.code,
            courseShort: event.courseShort,
            courseName: event.courseName,
            lvType: event.lvType,
            start: event.start.toISOString(),
            end: event.end.toISOString(),
            location: event.location,
            eh: event.eh,
            isCompleted: event.start < now,
            attendanceStatus: attendanceMap[id] ?? "attended"
        };
    });
}
function setNoCacheHeaders(res) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Surrogate-Control", "no-store");
}
async function syncCalendarCache() {
    if (isSyncing) {
        return;
    }
    try {
        isSyncing = true;
        console.log("Synchronisiere Kalender...");
        const data = await node_ical_1.default.async.fromURL(CALENDAR_URL);
        const rawEvents = Object.values(data).filter((e) => e.type === "VEVENT");
        const parsedEvents = rawEvents.map(parseEvent);
        const rangeStart = new Date("2026-02-23T00:00:00");
        const rangeEnd = new Date("2026-08-01T23:59:59");
        cachedRelevantEvents = getRelevantEvents(parsedEvents, rangeStart, rangeEnd);
        lastSyncAt = new Date().toISOString();
        console.log(`Kalender synchronisiert. Relevante Termine: ${cachedRelevantEvents.length}`);
    }
    catch (error) {
        console.error("Fehler beim Kalender-Sync:");
        console.error(error);
    }
    finally {
        isSyncing = false;
    }
}
const app = (0, express_1.default)();
app.use((0, cors_1.default)());
app.use(express_1.default.json());
app.get("/api/courses/:courseShort/events", async (req, res) => {
    try {
        const courseShort = req.params["courseShort"];
        const courseEvents = buildCourseEvents(cachedRelevantEvents, courseShort);
        setNoCacheHeaders(res);
        res.json(courseEvents);
    }
    catch (error) {
        console.error(error);
        res.status(500).json({ error: "Course events could not be loaded" });
    }
});
app.patch("/api/events/:eventId/attendance", (req, res) => {
    try {
        const eventId = req.params["eventId"];
        const status = req.body?.status;
        if (!eventId) {
            return res.status(400).json({ error: "Missing eventId" });
        }
        if (status !== "open" && status !== "attended" && status !== "missed") {
            return res.status(400).json({ error: "Invalid attendance status" });
        }
        const attendanceMap = readAttendanceMap();
        attendanceMap[eventId] = status;
        writeAttendanceMap(attendanceMap);
        setNoCacheHeaders(res);
        return res.json({
            success: true,
            eventId,
            status
        });
    }
    catch (error) {
        console.error(error);
        return res.status(500).json({ error: "Attendance could not be updated" });
    }
});
app.get("/api/progress", async (_req, res) => {
    try {
        const progress = getCourseProgress(cachedRelevantEvents);
        setNoCacheHeaders(res);
        res.json(progress);
    }
    catch (error) {
        console.error(error);
        res.status(500).json({ error: "Calendar parsing failed" });
    }
});
app.get("/api/status", (_req, res) => {
    setNoCacheHeaders(res);
    res.json({
        lastSyncAt,
        cachedEvents: cachedRelevantEvents.length,
        isSyncing
    });
});
async function startServer() {
    await syncCalendarCache();
    setInterval(() => {
        void syncCalendarCache();
    }, 60_000);
    app.listen(PORT, () => {
        console.log(`Server läuft auf http://localhost:${PORT}`);
    });
}
void startServer();
//# sourceMappingURL=index.js.map