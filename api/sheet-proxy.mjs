import { verifySessionToken, readCookie } from "../lib/auth.mjs";

/* ========================================
   SHEET/DRIVE PROXY
   ก่อนหน้านี้ js/home.js และ js/exam.js เรียก Google Apps Script URL
   ตรงจาก browser — ใครก็ตามที่เปิด DevTools ดู Network tab เจอ URL
   แล้วเรียก API ตรงได้เลย โดยไม่ต้อง login ผ่านหน้าเว็บเลย (login ที่
   ทำไปป้องกันแค่ "หน้าเว็บ" ไม่ได้ป้องกันข้อมูลจริง)

   endpoint นี้แทนที่การเรียกตรงนั้น:
   1. เช็ค session cookie ก่อนเสมอ — ไม่ login เรียกไม่ได้
   2. เก็บ URL จริงของ Apps Script ไว้ฝั่ง server เท่านั้น (env vars)
      ไม่มีวันถูกส่งไปที่ browser
   3. จำกัด action ที่เรียกได้ล่วงหน้า (allowlist) กัน endpoint นี้
      กลายเป็น open relay ที่ proxy คำสั่งอะไรก็ได้ไปยัง Apps Script
   4. สำหรับ exam.js: ตรวจ folderId ที่ client ขอมา เทียบกับรายการ
      โฟลเดอร์จริงที่ Apps Script คืนมาเองจาก action=examFolders
      ก่อนทุกครั้ง (whitelist แบบ dynamic) — ปิดช่องโหว่ IDOR ที่เคย
      รายงานไว้ โดยไม่ต้องแก้โค้ดฝั่ง Apps Script เลย
======================================== */

const SOURCES = {
    home: process.env.APPS_SCRIPT_HOME_URL || "",
    exam: process.env.APPS_SCRIPT_EXAM_URL || "",
};

const ALLOWED_ACTIONS = {
    home: new Set(["getCategories", "getDownloadData", "getWindowsTools"]),
    exam: new Set(["examFolders", "examImages"]),
};

// cache รายชื่อ folderId ที่ถูกต้องไว้สั้น ๆ กันยิง examFolders ซ้ำทุก request
const EXAM_FOLDER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 นาที
let examFolderCache = { ids: null, expiresAt: 0 };

async function getValidExamFolderIds(baseUrl) {
    const now = Date.now();
    if (examFolderCache.ids && now < examFolderCache.expiresAt) {
        return examFolderCache.ids;
    }
    const res = await fetch(`${baseUrl}?action=examFolders`, { redirect: "follow" });
    const folders = await res.json().catch(() => []);
    const ids = new Set((Array.isArray(folders) ? folders : []).map((f) => String(f?.id ?? "")));
    examFolderCache = { ids, expiresAt: now + EXAM_FOLDER_CACHE_TTL_MS };
    return ids;
}

function jsonResponse(obj, status) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

export default {
    async fetch(request) {
        if (request.method !== "GET") {
            return jsonResponse({ error: "Method not allowed" }, 405);
        }

        // 1. ต้อง login ก่อนเสมอ — เช็ค cookie เดียวกับที่ middleware.mjs ใช้
        const secret = process.env.AUTH_SECRET || "";
        const token = readCookie(request, "session");
        const isValid = secret ? await verifySessionToken(token, secret) : false;
        if (!isValid) {
            return jsonResponse({ error: "Unauthorized" }, 401);
        }

        const url = new URL(request.url);
        const source = url.searchParams.get("source") || "";
        const action = url.searchParams.get("action") || "";
        const baseUrl = SOURCES[source];

        if (!baseUrl) {
            return jsonResponse({ error: "Unknown or unconfigured source" }, 400);
        }
        if (!ALLOWED_ACTIONS[source]?.has(action)) {
            return jsonResponse({ error: "Unknown action" }, 400);
        }

        const upstream = new URL(baseUrl);
        upstream.searchParams.set("action", action);

        if (source === "home" && action === "getDownloadData") {
            upstream.searchParams.set("category", url.searchParams.get("category") || "");
        }

        if (source === "exam" && action === "examImages") {
            const folderId = url.searchParams.get("folderId") || "";
            const validIds = await getValidExamFolderIds(baseUrl).catch(() => null);
            if (!validIds || !validIds.has(folderId)) {
                return jsonResponse({ error: "Invalid folderId" }, 403);
            }
            upstream.searchParams.set("folderId", folderId);
        }

        try {
            const upstreamRes = await fetch(upstream.toString(), { redirect: "follow" });
            const body = await upstreamRes.text();
            return new Response(body, {
                status: upstreamRes.status,
                headers: {
                    "Content-Type": upstreamRes.headers.get("content-type") || "application/json",
                },
            });
        } catch {
            return jsonResponse({ error: "Upstream request failed" }, 502);
        }
    },
};
