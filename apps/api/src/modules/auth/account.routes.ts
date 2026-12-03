import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticate, hashPassword } from "../auth/auth.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { writeAudit } from "../audit/audit.service.js";

export async function accountRoutes(app: FastifyInstance) {
  app.post("/api/account/change-password", { preHandler: [authenticateRequest] }, async (request) => {
    const parsed=z.object({
      currentPassword:z.string().min(1).max(200),
      newPassword:z.string().min(12).max(200),
      confirmPassword:z.string().min(12).max(200)
    }).safeParse(request.body);
    if(!parsed.success || parsed.data.newPassword!==parsed.data.confirmPassword)
      throw new AppError("VALIDATION_ERROR","بيانات كلمة المرور الجديدة غير صحيحة",422);

    await withTransaction(async client=>{
      const user=await authenticate(client, request.user!.username, parsed.data.currentPassword);
      if(user.userId!==request.user!.userId) throw new AppError("PASSWORD_INVALID","كلمة المرور الحالية غير صحيحة",401);
      await client.query("UPDATE users SET password_hash=$1,must_change_password=FALSE,updated_at=now() WHERE id=$2",[hashPassword(parsed.data.newPassword),request.user!.userId]);
      await client.query("UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",[request.user!.userId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"change_password",module:"auth",entityType:"user",entityId:request.user!.userId,ipAddress:request.ip,userAgent:request.headers["user-agent"] ?? null});
    });
    return {data:{success:true}};
  });

  app.get("/api/account/profile", { preHandler: [authenticateRequest] }, async (request) => {
    const r=await pool.query(
      `SELECT u.username,u.code,u.must_change_password,u.email,u.email_verified_at,u.phone,e.full_name,e.code AS employee_code,
              COALESCE(array_agg(DISTINCT r.name) FILTER (WHERE r.name IS NOT NULL),'{}') AS roles
         FROM users u
         LEFT JOIN employees e ON e.id=u.employee_id
         LEFT JOIN user_roles ur ON ur.user_id=u.id
         LEFT JOIN roles r ON r.id=ur.role_id
        WHERE u.id=$1
        GROUP BY u.id,e.full_name,e.code`,[request.user!.userId]);
    return {data:r.rows[0]};
  });
  // Manual contact details (no confirmation yet). Email saved here stays UNVERIFIED,
  // so it is never used for password reset; only the OTP flow verifies it.
  app.patch("/api/account/contact", { preHandler: [authenticateRequest] }, async (request) => {
    const parsed=z.object({
      email:z.string().trim().email().max(320).nullable().optional(),
      phone:z.string().trim().max(30).regex(/^[+()\d\s.-]*$/).nullable().optional()
    }).safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","تأكد من كتابة البريد أو رقم الموبايل بشكل صحيح",422);
    const userId=request.user!.userId;
    const {email,phone}=parsed.data;
    if(email===undefined&&phone===undefined) throw new AppError("VALIDATION_ERROR","لا توجد بيانات للحفظ",422);
    let digits:string|null=null;
    if(phone!==undefined&&phone!==null&&phone!==""){
      digits=phone.replace(/\D/g,"");
      if(digits.length<10) throw new AppError("VALIDATION_ERROR","رقم الموبايل لازم يكون 10 أرقام على الأقل",422);
    }
    await withTransaction(async client=>{
      if(email){
        const taken=await client.query("SELECT 1 FROM users WHERE lower(email)=lower($1) AND id<>$2 LIMIT 1",[email,userId]);
        if(taken.rowCount) throw new AppError("EMAIL_TAKEN","هذا البريد مسجل على حساب آخر",409);
        await client.query("UPDATE users SET email_verified_at=CASE WHEN lower(email)=lower($1) THEN email_verified_at ELSE NULL END, email=$1, updated_at=now() WHERE id=$2",[email,userId]);
      } else if(email===null){
        await client.query("UPDATE users SET email=NULL, email_verified_at=NULL, updated_at=now() WHERE id=$1",[userId]);
      }
      if(phone!==undefined){
        if(digits){
          const dup=await client.query("SELECT 1 FROM users WHERE id<>$1 AND length(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'))>=10 AND RIGHT(regexp_replace(phone,'[^0-9]','','g'),10)=$2",[userId,digits.slice(-10)]);
          if(dup.rowCount) throw new AppError("PHONE_EXISTS","رقم الموبايل مرتبط بحساب مستخدم آخر",409);
        }
        await client.query("UPDATE users SET phone=$1, updated_at=now() WHERE id=$2",[digits?phone:null,userId]);
      }
      await writeAudit(client,{actorUserId:userId,actorEmployeeId:request.user!.employeeId,action:"update_contact",module:"auth",entityType:"user",entityId:userId,ipAddress:request.ip,userAgent:request.headers["user-agent"] ?? null});
    });
    return {data:{success:true}};
  });
  app.get("/api/account/preferences/:key", { preHandler: [authenticateRequest] }, async (request) => {
    const key=(request.params as {key:string}).key;
    const r=await pool.query("SELECT preference_value FROM user_preferences WHERE user_id=$1 AND preference_key=$2",[request.user!.userId,key]);
    return {data:r.rows[0]?.preference_value ?? {}};
  });

  app.put("/api/account/preferences/:key", { preHandler: [authenticateRequest] }, async (request) => {
    const key=(request.params as {key:string}).key;
    const parsed=z.record(z.string(),z.unknown()).safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات التفضيلات غير صحيحة",422);
    await pool.query("INSERT INTO user_preferences(user_id,preference_key,preference_value,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(user_id,preference_key) DO UPDATE SET preference_value=EXCLUDED.preference_value,updated_at=now()",[request.user!.userId,key,parsed.data]);
    return {data:parsed.data};
  });

}
