import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// A tiny but structurally valid header for each allowed format. The upload route checks the magic
// bytes, so a fixture that only claims a type in the payload is refused on purpose.
const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]), Buffer.alloc(600, 0x11)]);
const webmBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.alloc(400, 0x22)]);
const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), Buffer.alloc(300, 0x33)]);

test("task media and progress: photos, voice notes, chat, team visibility, late and rating", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  const url = new URL(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "must be a local disposable server");
  const name = "tezkar_task_media_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl);
  target.pathname = "/" + name;

  let app: import("fastify").FastifyInstance | undefined;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-task-media-session-secret-0123456789";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { taskRoutes }, { taskMediaRoutes }, { taskProgressRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
      import("../src/modules/tasks/tasks.routes.js"), import("../src/modules/tasks/task-media.routes.js"),
      import("../src/modules/tasks/task-progress.routes.js"), import("../src/modules/auth/auth.service.js"),
      import("../src/db/pool.js")
    ]);
    apiPool = poolModule.pool;
    const db = apiPool;
    app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await app.register(authRoutes);
    await app.register(taskRoutes);
    await app.register(taskMediaRoutes);
    await app.register(taskProgressRoutes);

    const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

    async function makeUser(username: string, role: string) {
      const employee = (await q("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [username]))[0];
      const user = (await q(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [username, hashPassword("Test-Password-2026!"), employee.id]
      ))[0];
      await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      const login = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(login.statusCode, 200, login.body);
      const header = login.headers["set-cookie"];
      const cookieValue = (Array.isArray(header) ? header[0] : header as string).split(";")[0]!;
      return { userId: user.id as string, employeeId: employee.id as string, cookie: cookieValue };
    }

    const manager = await makeUser("taskmgr", "manager");
    const worker = await makeUser("taskworker", "worker");
    const other = await makeUser("taskworker2", "worker");
    const leader = await makeUser("taskleader", "shift_leader");

    // The existing staffing data: one shift led by the shift leader, with the two workers on it.
    const rateGroup = (await q("INSERT INTO rate_groups(name) VALUES('مجموعة اختبار') RETURNING id", []))[0];
    const shift = (await q("INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('وردية اختبار','08:00','16:00',$1) RETURNING id", [rateGroup.id]))[0];
    await q("INSERT INTO shift_leaders(shift_id,employee_id,assigned_by) VALUES($1,$2,$3)", [shift.id, leader.employeeId, manager.userId]);
    await q("INSERT INTO shift_employees(shift_id,employee_id,assigned_by) VALUES($1,$2,$3),($1,$4,$3)", [shift.id, worker.employeeId, manager.userId, other.employeeId]);

    const call = (method: "GET" | "POST" | "PATCH" | "DELETE", urlPath: string, cookie: string, payload?: object) =>
      app!.inject({ method, url: urlPath, headers: { cookie }, payload });

    async function makeTask(title: string, assignees: string[], dueDate: string | null) {
      const response = await call("POST", "/api/tasks", manager.cookie, { title, priority: "NORMAL", dueDate, assigneeEmployeeIds: assignees });
      assert.equal(response.statusCode, 201, response.body);
      return JSON.parse(response.body).data;
    }

    // ---- the task itself carries a photo and a voice note ----
    const task = await makeTask("مهمة عليها صور وتسجيل", [worker.employeeId], "2099-01-01");
    const mediaUpload = await call("POST", `/api/tasks/${task.id}/media`, worker.cookie, {
      attachments: [
        { kind: "PHOTO", mimeType: "image/jpeg", dataBase64: jpegBytes.toString("base64"), width: 640, height: 480 },
        { kind: "VOICE", mimeType: "audio/webm", dataBase64: webmBytes.toString("base64"), durationSeconds: 7.4 }
      ]
    });
    assert.equal(mediaUpload.statusCode, 201, mediaUpload.body);
    const uploaded = JSON.parse(mediaUpload.body).data;
    assert.equal(uploaded.length, 2);
    assert.equal(uploaded[0].kind, "PHOTO");
    assert.equal(uploaded[1].kind, "VOICE");
    assert.equal(Number(uploaded[1].duration_seconds), 7.4);
    assert.equal(uploaded[0].surface, "TASK");

    const gallery = await call("GET", `/api/tasks/${task.id}/media`, worker.cookie);
    assert.equal(gallery.statusCode, 200, gallery.body);
    assert.equal(JSON.parse(gallery.body).data.length, 2);

    const content = await call("GET", `/api/tasks/attachments/${uploaded[0].id}/content`, worker.cookie);
    assert.equal(content.statusCode, 200, content.body);
    assert.equal(content.headers["content-type"], "image/jpeg");
    assert.equal(content.headers["x-content-type-options"], "nosniff");
    assert.equal(content.rawPayload.length, jpegBytes.length);
    assert.deepEqual(content.rawPayload.subarray(0, 4), jpegBytes.subarray(0, 4));

    // A file whose bytes are not the type it claims is refused, and nothing is stored.
    const spoofed = await call("POST", `/api/tasks/${task.id}/media`, worker.cookie, {
      attachments: [{ kind: "PHOTO", mimeType: "image/png", dataBase64: jpegBytes.toString("base64") }]
    });
    assert.equal(spoofed.statusCode, 422, spoofed.body);
    const stored = await q("SELECT COUNT(*)::int AS count FROM task_attachments WHERE task_id=$1", [task.id]);
    assert.equal(stored[0].count, 2);

    // ---- chat: text with a photo, then a voice note with no text ----
    const chatWithPhoto = await call("POST", `/api/tasks/${task.id}/chat`, worker.cookie, {
      text: "دي صورة العينة",
      attachments: [{ kind: "PHOTO", mimeType: "image/png", dataBase64: pngBytes.toString("base64"), width: 300, height: 300 }]
    });
    assert.equal(chatWithPhoto.statusCode, 201, chatWithPhoto.body);
    const sentPhoto = JSON.parse(chatWithPhoto.body).data;
    assert.ok(sentPhoto.commentId);
    assert.equal(sentPhoto.attachments.length, 1);
    assert.equal(sentPhoto.attachments[0].surface, "CHAT");

    const voiceOnly = await call("POST", `/api/tasks/${task.id}/chat`, worker.cookie, {
      attachments: [{ kind: "VOICE", mimeType: "audio/webm", dataBase64: webmBytes.toString("base64"), durationSeconds: 3.2 }]
    });
    assert.equal(voiceOnly.statusCode, 201, voiceOnly.body);
    assert.equal(JSON.parse(voiceOnly.body).data.commentId, null);

    const empty = await call("POST", `/api/tasks/${task.id}/chat`, worker.cookie, { text: "   " });
    assert.equal(empty.statusCode, 422, empty.body);

    const chat = await call("GET", `/api/tasks/${task.id}/chat`, worker.cookie);
    assert.equal(chat.statusCode, 200, chat.body);
    const chatItems = JSON.parse(chat.body).data;
    assert.equal(chatItems.length, 2);
    assert.equal(chatItems[0].item_type, "COMMENT");
    assert.equal(chatItems[0].text, "دي صورة العينة");
    assert.equal(chatItems[0].attachments.length, 1);
    assert.equal(chatItems[1].item_type, "MEDIA");
    assert.equal(Number(chatItems[1].attachments[0].duration_seconds), 3.2);

    // The chat photo is in the chat, not in the task gallery.
    const galleryAfterChat = await call("GET", `/api/tasks/${task.id}/media`, worker.cookie);
    assert.equal(JSON.parse(galleryAfterChat.body).data.length, 2);

    // ---- permissions: a worker cannot read another worker's task ----
    const otherTask = await makeTask("مهمة عامل آخر", [other.employeeId], null);
    assert.equal((await call("GET", `/api/tasks/${otherTask.id}/chat`, worker.cookie)).statusCode, 404);
    assert.equal((await call("GET", `/api/tasks/${otherTask.id}/media`, worker.cookie)).statusCode, 404);
    assert.equal((await call("POST", `/api/tasks/${otherTask.id}/chat`, worker.cookie, { text: "مرحبا" })).statusCode, 404);

    // ---- a shift leader reads his people's tasks, read-only ----
    const leaderSeesTeam = await call("GET", "/api/tasks", leader.cookie);
    assert.equal(leaderSeesTeam.statusCode, 200, leaderSeesTeam.body);
    const leaderTaskIds = JSON.parse(leaderSeesTeam.body).data.map((row: { id: string }) => row.id);
    assert.ok(leaderTaskIds.includes(task.id), "the shift leader sees a task assigned to someone on his shift");
    assert.ok(leaderTaskIds.includes(otherTask.id));
    const leaderChat = await call("GET", `/api/tasks/${task.id}/chat`, leader.cookie);
    assert.equal(leaderChat.statusCode, 200, leaderChat.body);

    // ---- progress: late is judged on the task's own due date ----
    const progressWorker = await makeUser("taskprogress", "worker");
    const lateCompleted = await makeTask("متأخرة وأُكملت", [progressWorker.employeeId], "2020-01-01");
    const overdueOpen = await makeTask("متأخرة ولم تُكمل", [progressWorker.employeeId], "2020-01-01");
    const onTime = await makeTask("في موعدها", [progressWorker.employeeId], "2099-01-01");
    const running = await makeTask("جاري التنفيذ", [progressWorker.employeeId], "2099-01-01");
    void overdueOpen;
    // completed_at is set directly because the fixture needs a completion date in the past.
    await q("UPDATE tasks SET status='COMPLETED',completed_at='2020-01-02T10:00:00+02:00' WHERE id=$1", [lateCompleted.id]);
    await q("UPDATE tasks SET status='COMPLETED',completed_at=now() WHERE id=$1", [onTime.id]);
    await q("UPDATE tasks SET status='IN_PROGRESS' WHERE id=$1", [running.id]);

    const detail = await call("GET", `/api/tasks/progress/employee/${progressWorker.employeeId}`, manager.cookie);
    assert.equal(detail.statusCode, 200, detail.body);
    const stats = JSON.parse(detail.body).data;
    assert.equal(stats.assigned, 4);
    assert.equal(stats.completed, 2);
    assert.equal(stats.on_time, 1);
    assert.equal(stats.completed_late, 1);
    assert.equal(stats.overdue_open, 1);
    assert.equal(stats.in_progress, 1);
    assert.equal(stats.late, 2);
    // The rating is not derived from the counts: it stays empty until a person gives it.
    assert.equal(stats.rating, null);
    assert.equal(stats.rated_by_name, null);
    assert.equal(stats.rating_history.length, 0);
    assert.equal(stats.late_tasks.length, 1);
    assert.equal(stats.late_tasks[0].id, overdueOpen.id);
    assert.ok(stats.late_tasks[0].late_by_days > 1000);
    assert.equal(stats.completed_late_tasks.length, 1);
    assert.equal(stats.completed_late_tasks[0].id, lateCompleted.id);
    assert.equal(stats.recent_completed.length, 2);

    const own = await call("GET", "/api/tasks/progress/me", progressWorker.cookie);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(JSON.parse(own.body).data.rating, null);

    // ---- the rating is given by a manager, never computed and never by the person himself ----
    const rated = await call("POST", "/api/tasks/ratings", manager.cookie, {
      employeeId: progressWorker.employeeId, score: 4, note: "منتظم لكن متأخر في مهمتين"
    });
    assert.equal(rated.statusCode, 201, rated.body);
    assert.equal(Number(JSON.parse(rated.body).data.score), 4);

    const afterRating = await call("GET", `/api/tasks/progress/employee/${progressWorker.employeeId}`, manager.cookie);
    assert.equal(afterRating.statusCode, 200, afterRating.body);
    const ratedStats = JSON.parse(afterRating.body).data;
    assert.equal(Number(ratedStats.rating), 4);
    assert.equal(ratedStats.rating_note, "منتظم لكن متأخر في مهمتين");
    assert.equal(ratedStats.rated_by_username, "taskmgr");
    assert.equal(ratedStats.rating_history.length, 1);
    // The counts are untouched by the rating.
    assert.equal(ratedStats.assigned, 4);
    assert.equal(ratedStats.late, 2);

    const ownAfterRating = await call("GET", "/api/tasks/progress/me", progressWorker.cookie);
    assert.equal(Number(JSON.parse(ownAfterRating.body).data.rating), 4);

    const selfRating = await call("POST", "/api/tasks/ratings", manager.cookie, { employeeId: manager.employeeId, score: 5 });
    assert.equal(selfRating.statusCode, 403, selfRating.body);
    assert.equal(JSON.parse(selfRating.body).error.code, "SELF_RATING_FORBIDDEN");

    const outOfRange = await call("POST", "/api/tasks/ratings", manager.cookie, { employeeId: progressWorker.employeeId, score: 7 });
    assert.equal(outOfRange.statusCode, 422, outOfRange.body);

    // A shift leader rates the people on his shift, and nobody outside it.
    const leaderRatesTeam = await call("POST", "/api/tasks/ratings", leader.cookie, { employeeId: worker.employeeId, score: 5, note: "شغل نظيف" });
    assert.equal(leaderRatesTeam.statusCode, 201, leaderRatesTeam.body);
    const leaderRatesOutsider = await call("POST", "/api/tasks/ratings", leader.cookie, { employeeId: progressWorker.employeeId, score: 2 });
    assert.equal(leaderRatesOutsider.statusCode, 403, leaderRatesOutsider.body);
    assert.equal(JSON.parse(leaderRatesOutsider.body).error.code, "RATING_FORBIDDEN");

    // A worker cannot rate at all, and cannot rate himself.
    const workerRates = await call("POST", "/api/tasks/ratings", progressWorker.cookie, { employeeId: other.employeeId, score: 1 });
    assert.equal(workerRates.statusCode, 403, workerRates.body);
    const workerRatesSelf = await call("POST", "/api/tasks/ratings", progressWorker.cookie, { employeeId: progressWorker.employeeId, score: 5 });
    assert.equal(workerRatesSelf.statusCode, 403, workerRatesSelf.body);

    // The history keeps both ratings with who gave each one.
    const workerHistory = await call("GET", `/api/tasks/ratings/employee/${worker.employeeId}`, leader.cookie);
    assert.equal(workerHistory.statusCode, 200, workerHistory.body);
    const history = JSON.parse(workerHistory.body).data;
    assert.equal(history.length, 1);
    assert.equal(history[0].rated_by_username, "taskleader");
    assert.equal(Number(history[0].score), 5);

    // A worker sees himself and nobody else; a shift leader sees his own team only.
    const forbidden = await call("GET", `/api/tasks/progress/employee/${worker.employeeId}`, progressWorker.cookie);
    assert.equal(forbidden.statusCode, 403, forbidden.body);
    const leaderTeam = await call("GET", "/api/tasks/progress/people", leader.cookie);
    assert.equal(leaderTeam.statusCode, 200, leaderTeam.body);
    const leaderRows = JSON.parse(leaderTeam.body).data;
    const leaderIds = leaderRows.map((row: { employee_id: string }) => row.employee_id);
    assert.ok(leaderIds.includes(worker.employeeId));
    assert.ok(leaderIds.includes(other.employeeId));
    assert.ok(!leaderIds.includes(progressWorker.employeeId), "someone outside his shift is not in his team");

    const managerPeople = await call("GET", "/api/tasks/progress/people", manager.cookie);
    assert.equal(managerPeople.statusCode, 200, managerPeople.body);
    assert.ok(JSON.parse(managerPeople.body).data.length >= 4);
    assert.equal(JSON.parse(managerPeople.body).scope, "ALL");

    // The progress payload never carries pay data.
    const serialized = managerPeople.body.toLowerCase();
    for (const forbiddenField of ["salary", "payroll", "net_amount", "earning"]) {
      assert.ok(!serialized.includes(forbiddenField), "progress payload must not include " + forbiddenField);
    }

    // ---- a wrong photo can be removed by whoever added it, and only by him ----
    const chatPhotoId = chatItems[0].attachments[0].id;
    // Someone who cannot see the task gets the same "not found" a missing attachment gives.
    assert.equal((await call("DELETE", `/api/tasks/attachments/${chatPhotoId}`, other.cookie)).statusCode, 404);
    assert.equal((await call("DELETE", `/api/tasks/attachments/${chatPhotoId}`, worker.cookie)).statusCode, 200);
    const afterDelete = await q("SELECT COUNT(*)::int AS count FROM task_attachments WHERE id=$1", [chatPhotoId]);
    assert.equal(afterDelete[0].count, 0);
    const dataAfterDelete = await q("SELECT COUNT(*)::int AS count FROM task_attachment_data WHERE attachment_id=$1", [chatPhotoId]);
    assert.equal(dataAfterDelete[0].count, 0);
  } finally {
    try { await app?.close(); } catch { /* the app may already be closed */ }
    try { await apiPool?.end(); } catch { /* pool may already be ended */ }
    const cleanup = new pg.Client({ connectionString: adminUrl });
    try { await cleanup.connect(); await cleanup.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await cleanup.end(); }
  }
});
