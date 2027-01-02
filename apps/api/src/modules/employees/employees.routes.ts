import type { FastifyInstance } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { hashPassword } from "../auth/auth.service.js";

const roleCodesSchema = z.array(z.string().trim().min(2).max(60)).max(20);

const createEmployeeSchema = z.object({
  fullName: z.string().trim().min(2).max(200),
  phone: z.string().trim().max(40).optional(),
  departmentId: z.string().uuid().nullable().optional(),
  jobTitleId: z.string().uuid().nullable().optional(),
  hiredAt: z.string().date().nullable().optional(),
  // An employee account can hold more than one role. roleCodes[] is the current
  // field; roleCode stays accepted so older screens keep working.
  roleCode: z.string().trim().min(2).max(60).optional(),
  roleCodes: roleCodesSchema.optional()
});

async function assertCanAssignPrivilegedRole(
  client: import("pg").PoolClient,
  actorUserId: string,
  role: { code: string; is_system: boolean; manages_rbac: boolean }
) {
  const privileged=role.code.toLowerCase()!=="worker"||role.manages_rbac;
  if(!privileged)return;
  const admin=await client.query(
    `SELECT EXISTS(
       SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        WHERE ur.user_id=$1 AND r.code='manager' AND r.is_system=TRUE AND r.is_active=TRUE
     ) AS allowed`,
    [actorUserId]
  );
  if(!admin.rows[0]?.allowed)
    throw new AppError("RBAC_ADMIN_REQUIRED","تعيين دور إداري أو تشغيلي مميز متاح لمدير النظام فقط",403);
}

// roleCode and roleCodes merge into one de-duplicated list, so both request
// shapes produce the same set of user_roles rows.
function requestedRoleCodes(input:{roleCode?:string|undefined;roleCodes?:string[]|undefined}):string[]|undefined{
  if(input.roleCodes===undefined&&input.roleCode===undefined)return undefined;
  const codes=[...(input.roleCodes??[]),...(input.roleCode?[input.roleCode]:[])];
  return [...new Set(codes.map(code=>code.trim()).filter(Boolean))];
}

// Resolves every requested code in the caller's transaction and applies the same
// privileged-role guard to each one, so a multi-role set cannot smuggle a role in
// through the role that the single-role field used to hide.
async function resolveEmployeeRoles(
  client: import("pg").PoolClient,
  actorUserId: string,
  codes: string[]
) {
  if(!codes.length)throw new AppError("ROLE_REQUIRED","اختر دورًا واحدًا على الأقل",422);
  const result=await client.query(
    `SELECT r.id,r.code,r.is_system,
            EXISTS(SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
                    WHERE rp.role_id=r.id AND p.code IN ('rbac.manage','users.manage_roles')) AS manages_rbac
       FROM roles r WHERE r.code=ANY($1::text[]) AND r.is_active=TRUE`,
    [codes]
  );
  type RoleRow={id:string;code:string;is_system:boolean;manages_rbac:boolean};
  const byCode=new Map<string,RoleRow>(result.rows.map((row:RoleRow)=>[row.code,row]));
  const missing=codes.filter(code=>!byCode.has(code));
  if(missing.length)throw new AppError("ROLE_NOT_FOUND","دور المستخدم غير موجود أو غير نشط: "+missing.join("، "),422);
  const roles=codes.map(code=>byCode.get(code)!);
  for(const role of roles)await assertCanAssignPrivilegedRole(client,actorUserId,role);
  return roles;
}

export async function employeeRoutes(app: FastifyInstance) {
  app.get("/api/employees", {
    preHandler: [authenticateRequest, requireAnyPermission(["employees.view", "all"], ["employees.lookup", "all"])]
  }, async (request) => {
    const client = await pool.connect();
    try {
      const canViewDirectory = await hasPermission(client, request.user!.userId, "employees.view", "all");
      if (!canViewDirectory) {
        const result = await client.query(
          `SELECT e.id,e.code,e.full_name,e.is_active,COALESCE(tags.tags,'[]'::json) AS tags
             FROM employees e
             LEFT JOIN LATERAL (
               SELECT json_agg(jsonb_build_object('id',t.id,'code',t.code,'name',t.name) ORDER BY t.name) AS tags
                 FROM employee_tag_assignments a
                 JOIN employee_tags t ON t.id=a.tag_id AND t.is_active=TRUE
                WHERE a.employee_id=e.id
             ) tags ON TRUE
            WHERE e.is_active=TRUE ORDER BY e.code`
        );
        return { data: result.rows };
      }
      const result = await client.query(
        `SELECT e.id, e.code, e.full_name, e.phone,
                d.code AS department_code, d.name AS department_name,
                j.code AS job_title_code, j.name AS job_title_name,
                COALESCE(account.role_codes, ARRAY[]::text[]) AS role_codes,
                COALESCE(tags.tags, '[]'::json) AS tags,
                account.role_codes[1] AS role_code,
                e.is_active, e.hired_at
         FROM employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN job_titles j ON j.id = e.job_title_id
         -- One row per employee: an account can hold several roles, so the role
         -- set is aggregated instead of multiplying the employee row per role.
         LEFT JOIN LATERAL (
           SELECT array_agg(r.code ORDER BY r.code) AS role_codes
             FROM users u
             JOIN user_roles ur ON ur.user_id = u.id
             JOIN roles r ON r.id = ur.role_id AND r.is_active = TRUE
            WHERE u.employee_id = e.id
         ) account ON TRUE
         -- Responsibility tags are labels next to the name, never a widening of the role set.
         LEFT JOIN LATERAL (
           SELECT json_agg(jsonb_build_object('id',t.id,'code',t.code,'name',t.name) ORDER BY t.name) AS tags
             FROM employee_tag_assignments a
             JOIN employee_tags t ON t.id=a.tag_id AND t.is_active=TRUE
            WHERE a.employee_id=e.id
         ) tags ON TRUE
         ORDER BY e.code`
      );
      return { data: result.rows };
    } finally {
      client.release();
    }
  });

  app.post("/api/employees", { preHandler: [authenticateRequest, requirePermission("employees.create")] }, async (request, reply) => {
    const parsed = createEmployeeSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الموظف غير صحيحة", 422);

    const employee = await withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO employees (full_name, phone, department_id, job_title_id, hired_at)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, code, full_name, phone, department_id, job_title_id, hired_at, is_active`,
        [
          parsed.data.fullName, parsed.data.phone ?? null, parsed.data.departmentId ?? null,
          parsed.data.jobTitleId ?? null, parsed.data.hiredAt ?? null
        ]
      );
      const row = result.rows[0];
      const roleCodes = requestedRoleCodes(parsed.data) ?? ["worker"];
      const roles = await resolveEmployeeRoles(client, request.user!.userId, roleCodes);
      const generatedPassword = "Tz" + crypto.randomBytes(9).toString("base64url");
      const generatedUsername = row.code.toLowerCase();

      const userResult = await client.query(
        "INSERT INTO users(username,password_hash,employee_id) VALUES($1,$2,$3) RETURNING id,code,username",
        [generatedUsername, hashPassword(generatedPassword), row.id]
      );
      const createdUser = userResult.rows[0];

      await client.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,unnest($2::uuid[])",[createdUser.id,roles.map(role=>role.id)]);

      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "create",
        module: "employees",
        entityType: "employee",
        entityId: row.id,
        afterData: { ...row, userCode: createdUser.code, roleCodes },
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });
      return { employee: row, credentials: { username: generatedUsername, password: generatedPassword, roleCode: roleCodes[0], roleCodes } };
    });

    return reply.code(201).send({ data: employee });
  });
  app.patch("/api/employees/:id", { preHandler: [authenticateRequest, requirePermission("employees.edit")] }, async (request) => {
    const id = (request.params as { id: string }).id;
    const parsed = z.object({
      fullName: z.string().trim().min(2).max(200).optional(),
      phone: z.string().trim().max(40).nullable().optional(),
      departmentId: z.string().uuid().nullable().optional(),
      jobTitleId: z.string().uuid().nullable().optional(),
      hiredAt: z.string().date().nullable().optional(),
      roleCode: z.string().trim().min(2).max(60).optional(),
      roleCodes: roleCodesSchema.optional()
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات تعديل الموظف غير صحيحة", 422);

    const updated = await withTransaction(async (client) => {
      const before = await client.query("SELECT * FROM employees WHERE id=$1 FOR UPDATE", [id]);
      if (!before.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود", 404);

      const p = parsed.data;
      const requestedCodes = requestedRoleCodes(p);
      const sets:string[] = [];
      const params:unknown[] = [];
      const add = (sql:string, value:unknown) => { params.push(value); sets.push(sql.replace("$N", "$"+params.length)); };
      if (p.fullName !== undefined) add("full_name=$N", p.fullName);
      if (p.phone !== undefined) add("phone=$N", p.phone);
      if (p.departmentId !== undefined) add("department_id=$N", p.departmentId);
      if (p.jobTitleId !== undefined) add("job_title_id=$N", p.jobTitleId);
      if (p.hiredAt !== undefined) add("hired_at=$N", p.hiredAt);
      if (!sets.length && requestedCodes === undefined) return before.rows[0];

      let row = before.rows[0];
      if (sets.length) {
        params.push(id);
        const result = await client.query(
          "UPDATE employees SET "+sets.join(", ")+", updated_at=now() WHERE id=$"+params.length+" RETURNING *",
          params
        );
        row = result.rows[0];
      }

      // Roles are only touched when the caller actually sends a role set, and a set
      // identical to the current one is a no-op: editing a phone number never
      // rewrites (or collapses) a multi-role account, and saving other fields on an
      // account that keeps a privileged role does not demand the system admin again.
      if (requestedCodes !== undefined) {
        const user = await client.query("SELECT id FROM users WHERE employee_id=$1 FOR UPDATE", [id]);
        if (!user.rowCount) throw new AppError("EMPLOYEE_ACCOUNT_NOT_FOUND", "لا يوجد حساب دخول مرتبط بالموظف", 409);
        const current = await client.query(
          `SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id
            WHERE ur.user_id=$1 AND r.is_active=TRUE ORDER BY r.code`,
          [user.rows[0].id]
        );
        const currentCodes = current.rows.map((role:{code:string})=>role.code).sort();
        const nextCodes = [...requestedCodes].sort();
        if (currentCodes.join("|") !== nextCodes.join("|")) {
          const roles = await resolveEmployeeRoles(client, request.user!.userId, nextCodes);
          await client.query("DELETE FROM user_roles WHERE user_id=$1", [user.rows[0].id]);
          await client.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,unnest($2::uuid[])", [user.rows[0].id, roles.map(role=>role.id)]);
        }
      }

      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "update",
        module: "employees",
        entityType: "employee",
        entityId: id,
        beforeData: before.rows[0],
        afterData: row,
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });
      return row;
    });

    return { data: updated };
  });

  app.post("/api/employees/:id/reset-password",{preHandler:[authenticateRequest,requirePermission("users.edit")]},async(request)=>{
    const id=(request.params as {id:string}).id;
    const result=await withTransaction(async client=>{
      const admin=await client.query(
        `SELECT EXISTS(
          SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
          WHERE ur.user_id=$1 AND r.code='manager' AND r.is_system=TRUE AND r.is_active=TRUE
        ) AS allowed`,
        [request.user!.userId]
      );
      if(!admin.rows[0]?.allowed)throw new AppError("RBAC_ADMIN_REQUIRED","إعادة تعيين كلمات المرور متاحة لمدير النظام فقط",403);
      const employee=await client.query("SELECT id,code,full_name,is_active FROM employees WHERE id=$1 FOR UPDATE",[id]);
      if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
      if(!employee.rows[0].is_active)throw new AppError("EMPLOYEE_INACTIVE","لا يمكن إعادة تعيين كلمة مرور موظف غير نشط",409);
      const user=await client.query("SELECT id,username,is_active,is_bootstrap FROM users WHERE employee_id=$1 FOR UPDATE",[id]);
      if(!user.rowCount)throw new AppError("EMPLOYEE_ACCOUNT_NOT_FOUND","لا يوجد حساب دخول مرتبط بالموظف",409);
      if(user.rows[0].is_bootstrap)throw new AppError("BOOTSTRAP_LOCKED","لا يمكن إعادة تعيين كلمة مرور حساب الإعداد الأساسي من هنا",409);
      if(!user.rows[0].is_active)throw new AppError("USER_INACTIVE","حساب الموظف غير نشط؛ فعّل الحساب أولًا",409);
      const temporaryPassword="Tz!"+crypto.randomBytes(15).toString("base64url");
      await client.query("UPDATE users SET password_hash=$1,must_change_password=TRUE,updated_at=now() WHERE id=$2",[hashPassword(temporaryPassword),user.rows[0].id]);
      await client.query("UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",[user.rows[0].id]);
      await client.query("INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id) VALUES($1,'PASSWORD_RESET','تمت إعادة تعيين كلمة مرور حسابك','قام مدير النظام بإعادة تعيين كلمة المرور. استخدم كلمة المرور المؤقتة التي سلّمها لك المدير، ثم غيّرها من صفحة حسابي.','user',$2)",[user.rows[0].id,user.rows[0].id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"reset_password",module:"employees",entityType:"employee",entityId:id,metadata:{employeeCode:employee.rows[0].code,targetUsername:user.rows[0].username,sessionsRevoked:true},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {username:user.rows[0].username,temporaryPassword};
    });
    return {data:result};
  });

  app.post("/api/employees/:id/activate",{preHandler:[authenticateRequest,requirePermission("employees.edit")]},async(request)=>{
    const id=(request.params as {id:string}).id;
    const r=await withTransaction(async client=>{
      const before=await client.query("SELECT id,code,full_name,is_active FROM employees WHERE id=$1 FOR UPDATE",[id]);
      if(!before.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
      const user=await client.query(
        `SELECT u.id,u.is_active,r.code,r.is_system,
                EXISTS(SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
                        WHERE rp.role_id=r.id AND p.code IN ('rbac.manage','users.manage_roles')) AS manages_rbac
           FROM users u LEFT JOIN user_roles ur ON ur.user_id=u.id LEFT JOIN roles r ON r.id=ur.role_id
          WHERE u.employee_id=$1 ORDER BY u.id FOR UPDATE OF u`,
        [id]
      );
      for(const account of user.rows){
        if(!account.is_active)await client.query("UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",[account.id]);
        if(account.code)await assertCanAssignPrivilegedRole(client,request.user!.userId,account);
      }
      if(!before.rows[0].is_active)await client.query("UPDATE user_sessions SET revoked_at=now() WHERE user_id IN (SELECT id FROM users WHERE employee_id=$1) AND revoked_at IS NULL",[id]);
      if(!user.rowCount)throw new AppError("EMPLOYEE_ACCOUNT_NOT_FOUND","لا يوجد حساب دخول مرتبط بالموظف؛ راجع بيانات الحساب قبل التفعيل",409);
      const employee=await client.query("UPDATE employees SET is_active=TRUE,updated_at=now() WHERE id=$1 RETURNING id,code,full_name,is_active",[id]);
      await client.query("UPDATE users SET is_active=TRUE,updated_at=now() WHERE employee_id=$1",[id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"activate",module:"employees",entityType:"employee",entityId:id,beforeData:before.rows[0],afterData:employee.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return employee.rows[0];
    });
    return {data:r};
  });

  app.delete("/api/employees/:id",{preHandler:[authenticateRequest,requirePermission("employees.delete")]},async(request)=>{
    const id=(request.params as {id:string}).id;
    const r=await withTransaction(async client=>{
      const e=await client.query("UPDATE employees SET is_active=FALSE,updated_at=now() WHERE id=$1 RETURNING id,code,full_name,is_active",[id]);
      if(!e.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
      await client.query("UPDATE users SET is_active=FALSE,updated_at=now() WHERE employee_id=$1",[id]);
       await client.query("UPDATE user_sessions SET revoked_at=now() WHERE user_id IN (SELECT id FROM users WHERE employee_id=$1) AND revoked_at IS NULL",[id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"deactivate",module:"employees",entityType:"employee",entityId:id,afterData:e.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return e.rows[0];
    });
    return {data:r};
  });

  // ---------- responsibility tags ----------
  // A tag is a label ("الجودة", "الحسابات", "المخزن") that sits next to the name and can also be
  // used as a notification audience. It never changes what a person is allowed to do.
  app.get("/api/employee-tags", {
    preHandler: [authenticateRequest, requireAnyPermission(["employees.view", "all"], ["employees.lookup", "all"])]
  }, async () => {
    const result = await pool.query(
      `SELECT t.id, t.code, t.name, t.is_active, t.created_at,
              COALESCE(c.employee_count, 0)::int AS employee_count
         FROM employee_tags t
         LEFT JOIN (
           SELECT a.tag_id, COUNT(*)::int AS employee_count
             FROM employee_tag_assignments a
             JOIN employees e ON e.id = a.employee_id AND e.is_active = TRUE
            GROUP BY a.tag_id
         ) c ON c.tag_id = t.id
        ORDER BY t.is_active DESC, t.name`
    );
    return { data: result.rows };
  });

  app.post("/api/employee-tags", { preHandler: [authenticateRequest, requirePermission("employees.tags.manage")] }, async (request, reply) => {
    const parsed = z.object({ name: z.string().trim().min(2).max(60) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اسم التاج لازم يكون من حرفين لـ٦٠ حرف", 422);
    const name = parsed.data.name;
    const created = await withTransaction(async (client) => {
      const exists = await client.query("SELECT id, is_active FROM employee_tags WHERE lower(name)=lower($1)", [name]);
      if (exists.rowCount) {
        const row = exists.rows[0];
        if (row.is_active) throw new AppError("TAG_EXISTS", "في تاج بنفس الاسم بالفعل", 409);
        const revived = await client.query(
          "UPDATE employee_tags SET is_active=TRUE, name=$2, updated_at=now() WHERE id=$1 RETURNING id, code, name, is_active",
          [row.id, name]
        );
        return revived.rows[0];
      }
      const code = "TAG-" + crypto.randomBytes(3).toString("hex").toUpperCase();
      const inserted = await client.query(
        "INSERT INTO employee_tags (code, name, created_by) VALUES ($1,$2,$3) RETURNING id, code, name, is_active",
        [code, name, request.user!.userId]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "employee_tag.create",
        module: "employees",
        entityType: "employee_tag",
        entityId: inserted.rows[0].id,
        metadata: { name }
      });
      return inserted.rows[0];
    });
    return reply.code(201).send({ data: created });
  });

  app.patch("/api/employee-tags/:id", { preHandler: [authenticateRequest, requirePermission("employees.tags.manage")] }, async (request) => {
    const id = (request.params as { id: string }).id;
    const parsed = z.object({
      name: z.string().trim().min(2).max(60).optional(),
      isActive: z.boolean().optional()
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات التاج غير صحيحة", 422);
    if (parsed.data.name === undefined && parsed.data.isActive === undefined) {
      throw new AppError("VALIDATION_ERROR", "مفيش أي تغيير في التاج", 422);
    }
    const updated = await withTransaction(async (client) => {
      const current = await client.query("SELECT id, name FROM employee_tags WHERE id=$1 FOR UPDATE", [id]);
      if (!current.rowCount) throw new AppError("TAG_NOT_FOUND", "التاج غير موجود", 404);
      if (parsed.data.name !== undefined) {
        const clash = await client.query("SELECT 1 FROM employee_tags WHERE lower(name)=lower($1) AND id<>$2", [parsed.data.name, id]);
        if (clash.rowCount) throw new AppError("TAG_EXISTS", "في تاج بنفس الاسم بالفعل", 409);
      }
      const result = await client.query(
        `UPDATE employee_tags
            SET name=COALESCE($2,name), is_active=COALESCE($3,is_active), updated_at=now()
          WHERE id=$1
          RETURNING id, code, name, is_active`,
        [id, parsed.data.name ?? null, parsed.data.isActive ?? null]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: parsed.data.isActive === false ? "employee_tag.deactivate" : "employee_tag.update",
        module: "employees",
        entityType: "employee_tag",
        entityId: id,
        metadata: { name: parsed.data.name ?? null, isActive: parsed.data.isActive ?? null }
      });
      return result.rows[0];
    });
    return { data: updated };
  });

  app.delete("/api/employee-tags/:id", { preHandler: [authenticateRequest, requirePermission("employees.tags.manage")] }, async (request) => {
    const id = (request.params as { id: string }).id;
    const removed = await withTransaction(async (client) => {
      const result = await client.query(
        "UPDATE employee_tags SET is_active=FALSE, updated_at=now() WHERE id=$1 AND is_active=TRUE RETURNING id, name",
        [id]
      );
      if (!result.rowCount) throw new AppError("TAG_NOT_FOUND", "التاج غير موجود أو معطل بالفعل", 404);
      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "employee_tag.deactivate",
        module: "employees",
        entityType: "employee_tag",
        entityId: id,
        metadata: { name: result.rows[0].name }
      });
      return result.rows[0];
    });
    return { data: { id: removed.id, is_active: false } };
  });

  // Replace the whole tag set of one employee: the screen sends what is ticked, so a removed
  // tick disappears here instead of needing a second call.
  app.put("/api/employees/:id/tags", { preHandler: [authenticateRequest, requirePermission("employees.tags.manage")] }, async (request) => {
    const employeeId = (request.params as { id: string }).id;
    const parsed = z.object({ tagIds: z.array(z.string().uuid()).max(30) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات تاجات الموظف غير صحيحة", 422);
    const tagIds = Array.from(new Set(parsed.data.tagIds));
    const saved = await withTransaction(async (client) => {
      const employee = await client.query("SELECT id, full_name FROM employees WHERE id=$1", [employeeId]);
      if (!employee.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود", 404);
      if (tagIds.length) {
        const active = await client.query(
          "SELECT id FROM employee_tags WHERE id = ANY($1::uuid[]) AND is_active=TRUE",
          [tagIds]
        );
        if (active.rowCount !== tagIds.length) throw new AppError("TAG_NOT_FOUND", "في تاج غير موجود أو معطل", 422);
      }
      await client.query("DELETE FROM employee_tag_assignments WHERE employee_id=$1", [employeeId]);
      if (tagIds.length) {
        await client.query(
          `INSERT INTO employee_tag_assignments (employee_id, tag_id, assigned_by)
           SELECT $1, unnest($2::uuid[]), $3`,
          [employeeId, tagIds, request.user!.userId]
        );
      }
      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "employee_tag.assign",
        module: "employees",
        entityType: "employee",
        entityId: employeeId,
        metadata: { tagIds }
      });
      const rows = await client.query(
        `SELECT t.id, t.code, t.name
           FROM employee_tag_assignments a JOIN employee_tags t ON t.id=a.tag_id AND t.is_active=TRUE
          WHERE a.employee_id=$1 ORDER BY t.name`,
        [employeeId]
      );
      return rows.rows;
    });
    return { data: saved };
  });

}
