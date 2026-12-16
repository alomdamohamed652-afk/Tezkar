// Arabic display labels for audit rows. Display only: stored values are never changed.
// Each entry is [main label, small explanation].
type L = [string, string];

export const MODULE_LABELS: Record<string, string> = {
  ADMIN: "الإدارة", advances: "السلف", attendance: "الحضور", auth: "الدخول والحسابات", cash_custody: "العهدة النقدية",
  coding: "التكويد", custody: "العهد العينية", employees: "الموظفون", finance: "المالية", iam: "المستخدمون والصلاحيات",
  laser_designs: "تصميمات الليزر", machine_production: "إنتاج الماكينات", maintenance: "الصيانة", master: "البيانات الأساسية",
  master_data: "البيانات الأساسية", orders: "الطلبات", payments: "المدفوعات", payroll: "المرتبات", production: "الإنتاج",
  reverse_coding: "التكويد العكسي", system: "النظام", tasks: "المهام", warehouse: "المخزن", api: "النظام", reports: "التقارير",
  notifications: "الإشعارات", account: "حسابي", search: "البحث", deliveries: "التسليمات", settings: "الإعدادات", shifts: "الورديات",
  earnings: "المستحقات", products: "المنتجات", customer_portal: "بوابة العملاء", "shift-withdrawals": "مسحوبات الوردية", "audit-log": "سجل العمليات"
};

export const ENTITY_LABELS: Record<string, L> = {
  accounting_period: ["فترة محاسبية", "فترة مالية مقفولة أو مفتوحة"],
  advance_dues_repayment_request: ["طلب سداد سلفة من المستحقات", "خصم السلفة من مستحقات الإنتاج"],
  advance_request: ["سلفة", "طلب سلفة لموظف"],
  api_request: ["طلب تقني", "عملية تقنية في النظام"],
  attendance_day_override: ["تعديل يوم حضور", "تصحيح يدوي ليوم في الحضور"],
  attendance_import_batch: ["ملف بصمة مستورد", "دفعة استيراد من جهاز البصمة"],
  attendance_permission_request: ["إذن حضور", "إذن تأخير أو انصراف أو غياب"],
  attendance_punch: ["بصمة", "تسجيل دخول أو خروج"],
  attendance_schedule_exception: ["استثناء جدول", "تغيير جدول عمل ليوم محدد"],
  attendance_settings: ["إعدادات الحضور", "قواعد احتساب الحضور"],
  attendance_weekly_schedule_version: ["جدول أسبوعي", "جدول الدوام الأسبوعي"],
  carton: ["كرتونة", "وحدة تعبئة"],
  customer: ["عميل", "عميل مسجل في بوابة العملاء"],
  order_access_token: ["لينك طلبية", "لينك مشترك لطلبية عميل"],
  cash_custody_transaction: ["حركة عهدة نقدية", "إضافة أو صرف من العهدة"],
  cash_custody_transfer: ["تحويل عهدة", "نقل مبلغ بين عهدتين"],
  coding_template: ["قالب تكويد", "قالب لتوليد الأكواد"],
  coding_unit: ["وحدة مكودة", "كود على منتج"],
  delivery_permission: ["إذن تسليم", "إذن تسليم بضاعة"],
  delivery_permission_draft: ["مسودة إذن تسليم", "إذن تسليم لم يعتمد"],
  department: ["قسم", "قسم في الشركة"],
  employee: ["موظف", "بيانات موظف"],
  employee_adjustment: ["تسوية موظف", "إضافة أو خصم على الموظف"],
  employee_administrative_settlement: ["تسوية إدارية", "تسوية حساب موظف"],
  employee_custody: ["عهدة موظف", "عهدة عينية مع موظف"],
  employee_earnings_settlement: ["تسوية مستحقات", "تسوية مستحقات إنتاج"],
  employee_payroll_attendance_policy: ["سياسة حضور للمرتب", "طريقة احتساب الحضور في المرتب"],
  employee_production_closure: ["إقفال إنتاج موظف", "إقفال حساب إنتاج الموظف"],
  employee_salary_component: ["بند مرتب", "بدل أو خصم ثابت"],
  employee_salary_profile: ["ملف مرتب", "بيانات مرتب الموظف"],
  expense: ["مصروف", "مصروف مسجل"],
  financial_reversal: ["قيد عكسي", "عكس عملية مالية"],
  historical_production_settlement: ["تسوية إنتاج قديم", "تسوية لإنتاج سابق"],
  inventory_lot: ["دفعة مخزون", "كمية مخزنة"],
  job_title: ["مسمى وظيفي", "وظيفة"],
  laser_scrap_reason: ["سبب هالك ليزر", "سبب التالف"],
  machine_production: ["إنتاج ماكينة", "تسجيل تشغيل ماكينة"],
  maintenance_mode: ["وضع الصيانة", "قفل النظام للصيانة"],
  order_price_change: ["تعديل سعر طلبية", "تغيير السعر"],
  order_revenue_collection: ["تحصيل إيراد طلبية", "تحصيل من العميل"],
  password_reset_request: ["طلب استرجاع كلمة المرور", "طلب من مستخدم"],
  payment_request: ["طلب صرف", "طلب صرف مبلغ"],
  payroll_adjustment_line: ["بند تسوية مرتب", "سطر إضافة أو خصم في المسير"],
  payroll_item: ["مرتب موظف", "سطر موظف في المسير"],
  payroll_payment: ["صرف مرتب", "دفع مرتب لموظف"],
  payroll_period: ["مسير مرتبات", "مرتبات شهر"],
  product_category: ["تصنيف منتج", "مجموعة منتجات"],
  production_bonus_rule: ["قاعدة بونص", "قاعدة بونص تلقائي"],
  production_entry: ["سجل إنتاج", "إنتاج مسجل لعامل"],
  production_order: ["طلبية", "طلبية إنتاج"],
  production_order_line: ["بند طلبية", "منتج داخل طلبية"],
  production_scrap_record: ["هالك إنتاج", "كمية تالفة"],
  rate: ["سعر مرحلة", "أجر المرحلة"],
  registration_request: ["طلب تسجيل", "طلب إنشاء حساب"],
  revenue: ["إيراد", "إيراد مسجل"],
  role: ["دور", "دور صلاحيات"],
  shift_withdrawal: ["سحب وردية", "سحب بضاعة للوردية"],
  stock_balance: ["رصيد مخزن", "كمية في المخزن"],
  stock_count: ["جرد مخزن", "جرد كميات المخزن"],
  stock_movement: ["حركة مخزن", "إدخال أو إخراج"],
  system_backup: ["نسخة احتياطية", "نسخة من البيانات"],
  system_setting: ["إعداد نظام", "إعداد عام"],
  task: ["مهمة", "مهمة لموظف"],
  user: ["مستخدم", "حساب دخول"],
  warehouse: ["مخزن", "مخزن"],
  warehouse_location: ["موقع تخزين", "مكان داخل المخزن"],
  warehouse_receipt: ["استلام مخزن", "إيصال استلام"],
  worker_payment: ["دفعة عامل", "مبلغ مدفوع لعامل"],
  worker_payment_settlement_difference: ["فرق تسوية دفعة", "فرق في تسوية دفعة عامل"],
  worker_payout_account: ["حساب صرف عامل", "وسيلة استلام فلوس العامل"]
};

// verb = past tense sentence start, short = small explanation
export const ACTION_LABELS: Record<string, L> = {
  login: ["تسجيل دخول", "دخل على النظام"],
  logout: ["تسجيل خروج", "خرج من النظام"],
  logout_all_devices: ["تسجيل خروج من كل الأجهزة", "أنهى كل الجلسات"],
  create: ["إضافة", "سجل جديد"],
  CREATE: ["إضافة", "سجل جديد"],
  update: ["تعديل", "تغيير في البيانات"],
  edit: ["تعديل", "تغيير في البيانات"],
  delete: ["حذف", "إخفاء أو حذف سجل"],
  permanent_delete: ["حذف نهائي", "حذف لا رجعة فيه"],
  restore: ["استرجاع", "إرجاع سجل محذوف"],
  approve: ["اعتماد", "موافقة على الطلب"],
  approve_and_pay: ["اعتماد وصرف", "موافقة ثم دفع"],
  reject: ["رفض", "رفض الطلب"],
  cancel: ["إلغاء", "إلغاء العملية"],
  pay: ["صرف", "دفع مبلغ"],
  payout: ["صرف", "دفع مبلغ"],
  repay: ["سداد", "سداد مبلغ"],
  repay_from_dues: ["سداد من المستحقات", "خصم من مستحقات الإنتاج"],
  reverse: ["عكس", "قيد عكسي"],
  reopen: ["إعادة فتح", "فتح بعد الإغلاق"],
  close: ["إغلاق", "إقفال"],
  complete_first_run: ["إنهاء الإعداد الأول", "تجهيز النظام"],
  generate: ["إنشاء تلقائي", "توليد من النظام"],
  import: ["استيراد", "رفع ملف"],
  export: ["تصدير", "تحميل ملف"],
  print: ["طباعة", "طباعة مستند"],
  review: ["مراجعة", "مراجعة العملية"],
  submit_review: ["إرسال للمراجعة", "طلب مراجعة"],
  return_for_corrections: ["إرجاع للتصحيح", "طلب تعديل قبل الاعتماد"],
  ready: ["جاهز", "تجهيز"],
  release: ["إفراج", "تحرير"],
  activate: ["تفعيل", "تشغيل"],
  deactivate: ["إيقاف", "تعطيل"],
  set_salary: ["تحديد مرتب", "ضبط المرتب"],
  settle: ["تسوية", "تسوية حساب"],
  transfer: ["تحويل", "نقل بين حسابين"],
  adjust: ["تسوية كمية", "تعديل رصيد"],
  allocate_worker_payment_settlement_difference: ["توزيع فرق تسوية", "توزيع الفرق"],
  allocate_historical_worker_payment: ["توزيع دفعة قديمة", "ربط دفعة بإنتاج"],
  auto_allocate: ["توزيع تلقائي", "توزيع بواسطة النظام"],
  update_allocations: ["تعديل التوزيع", "تغيير توزيع الدفعة"],
  accounting_review_approved: ["اعتماد مراجعة محاسبية", "مراجعة المحاسب"],
  add_adjustment_line: ["إضافة بند تسوية", "إضافة أو خصم على المسير"],
  edit_adjustment_line: ["تعديل بند تسوية", "تغيير سطر التسوية"],
  void_adjustment_line: ["إلغاء بند تسوية", "إبطال سطر التسوية"],
  admin_create_approved_attendance_permission: ["إضافة إذن حضور معتمد", "إذن معتمد من الإدارة"],
  create_attendance_permission: ["إضافة إذن حضور", "طلب إذن"],
  cancel_attendance_permission: ["إلغاء إذن حضور", "إلغاء الإذن"],
  administrative_expense_from_custody: ["مصروف إداري من العهدة", "صرف من عهدة"],
  order_expense_from_custody: ["مصروف طلبية من العهدة", "صرف على طلبية"],
  administrative_settlement: ["تسوية إدارية", "تسوية حساب"],
  approve_password_reset: ["اعتماد استرجاع كلمة المرور", "موافقة"],
  reject_password_reset: ["رفض استرجاع كلمة المرور", "رفض"],
  approve_registration: ["قبول طلب تسجيل", "إنشاء حساب"],
  reject_registration: ["رفض طلب تسجيل", "رفض الحساب"],
  calculate_attendance_pay: ["حساب أجر الحضور", "احتساب"],
  carry_forward: ["ترحيل رصيد", "نقل لفترة تالية"],
  change_password: ["تغيير كلمة المرور", "غيّر كلمة السر"],
  clear_imported_data: ["مسح بيانات مستوردة", "حذف ملف مستورد"],
  confirm_cost: ["تأكيد تكلفة", "اعتماد التكلفة"],
  create_salary_component: ["إضافة بند مرتب", "بدل أو خصم ثابت"],
  update_salary_component: ["تعديل بند مرتب", "تغيير البند"],
  deactivate_salary_component: ["إيقاف بند مرتب", "تعطيل البند"],
  delete_manual_attendance_day: ["حذف تعديل يدوي لحضور", "إلغاء تعديل يوم"],
  edit_permissions: ["تعديل الصلاحيات", "تغيير صلاحيات"],
  employee_production_closure_reversed: ["عكس إقفال إنتاج", "التراجع عن الإقفال"],
  employee_production_forced_closure: ["إقفال إنتاج إجباري", "إقفال بدون سداد كامل"],
  end_today: ["إنهاء اليوم", "إنهاء تشغيل اليوم"],
  external_top_up: ["إيداع خارجي", "إضافة رصيد من الخارج"],
  payment: ["دفعة", "دفع مبلغ"],
  payout_account_create: ["إضافة حساب صرف", "وسيلة استلام"],
  "payout_account.create": ["إضافة حساب صرف", "وسيلة استلام"],
  "payout_account.update": ["تعديل حساب صرف", "تغيير وسيلة استلام"],
  "payout_account.delete": ["حذف حساب صرف", "إلغاء وسيلة استلام"],
  payroll_repayment: ["سداد سلفة من المرتب", "خصم على المرتب"],
  payroll_zero_net_advance_repayment: ["سداد سلفة بصافي صفر", "خصم كامل المرتب"],
  price_change: ["تعديل سعر", "تغيير السعر"],
  production_closure_password_changed: ["تغيير كلمة إقفال الإنتاج", "تغيير الرمز"],
  production_closure_password_created: ["إنشاء كلمة إقفال الإنتاج", "إنشاء الرمز"],
  production_earnings_repayment: ["سداد من مستحقات الإنتاج", "خصم من المستحقات"],
  reconcile_historical_worker_payment: ["مطابقة دفعة قديمة", "مطابقة"],
  release_worker_payment_settlement_difference_review: ["إنهاء مراجعة فرق تسوية", "إغلاق المراجعة"],
  request_email_verify: ["طلب تأكيد البريد", "إرسال كود"],
  request_own: ["طلب شخصي", "طلب من الموظف نفسه"],
  request_password_reset_email_otp: ["طلب استرجاع كلمة المرور", "إرسال كود"],
  reset_password: ["إعادة تعيين كلمة المرور", "كلمة جديدة"],
  reset_password_email_otp: ["إعادة تعيين كلمة المرور بالكود", "كلمة جديدة"],
  revalue: ["إعادة تقييم", "تعديل القيمة"],
  settle_production_earnings: ["تسوية مستحقات إنتاج", "تسوية"],
  settle_zero_net_payroll: ["تسوية مرتب بصافي صفر", "إقفال مرتب"],
  share_settlement_receipt: ["مشاركة إيصال تسوية", "إرسال الإيصال"],
  update_agreed_quantity: ["تعديل الكمية المتفق عليها", "تغيير كمية"],
  update_attendance_pay_policy: ["تعديل سياسة أجر الحضور", "تغيير السياسة"],
  update_contact: ["تعديل بيانات التواصل", "رقم أو بريد"],
  update_personal: ["تعديل البيانات الشخصية", "بيانات الموظف"],
  verify_account_email: ["تأكيد بريد الحساب", "تم التأكيد"],
  worker_payment_advance_repayment: ["سداد سلفة من دفعة عامل", "خصم من الدفعة"],
  zero_warehouse: ["تصفير المخزن", "جعل الرصيد صفر"],
  transfer_worker_payment_settlement_difference: ["ترحيل فرق تسوية", "نقل الفرق لدفعة أخرى"],
  reconcile: ["مطابقة", "مطابقة الأرصدة"],
  attach_order: ["ربط طلبية بعميل", "ربط يدوي من شاشة العملاء"],
  detach_order: ["فصل طلبية عن عميل", "فصل يدوي من شاشة العملاء"],
  create_order_link: ["إنشاء لينك طلبية", "لينك موقّع لطلبية عميل"],
  revoke_order_link: ["إلغاء لينك طلبية", "إبطال لينك مشترك"]
};

const METHOD_VERB: Record<string, string> = { get: "عرض", post: "إضافة أو تنفيذ", put: "تعديل", patch: "تعديل", delete: "حذف" };

const ROUTE_LABELS: Record<string, string> = {
  advances: "السلف", account: "الحساب", auth: "الدخول", sessions: "الجلسات", profile: "الملف الشخصي", employees: "الموظفين",
  attendance: "الحضور", payroll: "المرتبات", orders: "الطلبات", production: "الإنتاج", warehouse: "المخزن", custody: "العهد",
  payments: "المدفوعات", tasks: "المهام", reports: "التقارير", settings: "الإعدادات", "audit-log": "سجل العمليات",
  notifications: "الإشعارات", search: "البحث", users: "المستخدمين", roles: "الأدوار", finance: "المالية", maintenance: "الصيانة"
};

export type AuditRowLike = {
  action: string; module: string; entity_type: string;
  details?: Record<string, unknown> | null;
  employee_name?: string | null; subject_employee_name?: string | null;
};

export type AuditDescription = {
  module: string; action: [string, string]; entity: [string, string]; summary: string; summaryHint: string; technical: boolean;
};

const PAST: Record<string, string> = {
  create: "أضاف", CREATE: "أضاف", update: "عدّل", edit: "عدّل", delete: "حذف", permanent_delete: "حذف نهائيًا", restore: "استرجع",
  approve: "اعتمد", approve_and_pay: "اعتمد وصرف", reject: "رفض", cancel: "ألغى", pay: "صرف", payout: "صرف", repay: "سدّد",
  repay_from_dues: "سدّد من المستحقات", reverse: "عكس", reopen: "أعاد فتح", close: "أغلق", transfer: "حوّل", settle: "سوّى",
  import: "استورد", export: "صدّر", print: "طبع", generate: "أنشأ", activate: "فعّل", deactivate: "أوقف", review: "راجع",
  update_personal: "عدّل البيانات الشخصية لـ", update_contact: "عدّل بيانات التواصل لـ", change_password: "غيّر كلمة المرور",
  adjust: "سوّى كمية", release: "أفرج عن"
};

const s = (v: unknown) => (v === undefined || v === null || v === "" ? "" : String(v));

export function describeAudit(r: AuditRowLike): AuditDescription {
  const module = MODULE_LABELS[r.module] ?? r.module;
  const d = r.details ?? {};
  if (r.entity_type === "api_request") {
    const m = /^(\w+)\s+(\S+)/.exec(r.action);
    const verb = METHOD_VERB[m?.[1] ?? ""] ?? "طلب";
    const seg = (m?.[2] ?? "").split("/").filter(x => x && x !== "api" && !x.startsWith(":"));
    const resource = seg.map(x => ROUTE_LABELS[x]).filter(Boolean).join(" / ") || module;
    const failed = d.failed === true;
    return {
      module, action: [verb, "طلب تقني"], entity: ["طلب تقني", "عملية تقنية في النظام"],
      summary: `${verb} ${resource}${failed ? " (فشل)" : ""}`, summaryHint: "حدث تقني يتسجل تلقائيًا مع أي تعديل", technical: true
    };
  }
  const action = ACTION_LABELS[r.action] ?? [r.action, "عملية غير مترجمة"] as [string, string];
  const entity = ENTITY_LABELS[r.entity_type] ?? [r.entity_type, "نوع غير مترجم"] as [string, string];
  const code = s(d.code) || s(d.name) || s(d.full_name) || s(d.order_name) || s(d.username);
  const who = r.subject_employee_name || (r.entity_type === "employee" ? s(d.full_name) : "");
  const amount = d.amount !== undefined && d.amount !== null && d.amount !== "" && !Number.isNaN(Number(d.amount))
    ? ` بمبلغ ${Number(d.amount).toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "";
  const month = s(d.period_month) ? ` شهر ${s(d.period_month).slice(0, 7)}` : "";
  let summary: string;
  if (r.action === "login" || r.action === "logout" || r.action === "logout_all_devices") summary = r.action === "login" ? "سجّل دخول" : r.action === "logout" ? "سجّل خروج" : "سجّل خروج من كل الأجهزة";
  else {
    summary = `${PAST[r.action] ?? action[0]} ${entity[0]}${code ? " " + code : ""}${who && who !== code ? " لـ " + who : ""}${month}${amount}`;
  }
  return { module, action, entity, summary, summaryHint: s(d.reason) ? `السبب: ${s(d.reason)}` : action[1], technical: false };
}
