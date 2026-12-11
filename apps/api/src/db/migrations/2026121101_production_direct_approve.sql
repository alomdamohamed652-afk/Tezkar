-- صلاحية «اعتماد الإنتاج فور تسجيله».
-- الحساب الذي يحملها يتحول سجل الإنتاج الذي يسجّله إلى APPROVED داخل نفس معاملة
-- التسجيل، بنفس منطق الاعتماد العادي: خصم الهالك، وإعادة حساب المستحق، وقيد
-- PRODUCTION_APPROVAL في دفتر مستحقات العمال، وحركة إدخال المخزن مع دفعة التكلفة،
-- وتحديث كمية المرحلة المنجزة. بقية الحسابات تبقى على مسار PENDING المعتاد.
-- آمن لإعادة التشغيل.
--
-- هذا الملف ينشئ الصلاحية فقط ولا يمنحها لأي دور: منحها لدور «مدير» مثلًا يعني أن
-- كل سجل إنتاج يسجّله أي حساب بالدور ده يتعتمد فورًا بدون مراجعة. امنحها من شاشة
-- الصلاحيات للحساب أو الدور اللي المفروض يسجّل ويعتمد في خطوة واحدة، مثلًا:
--
--   INSERT INTO role_permissions(role_id,permission_id)
--   SELECT r.id,p.id FROM roles r JOIN permissions p ON p.code='production.direct_approve'
--   WHERE r.code='manager'
--   ON CONFLICT DO NOTHING;
INSERT INTO permissions(code,module,entity,action,scope) VALUES
('production.direct_approve','production','production_entry','direct_approve','all')
ON CONFLICT (code) DO NOTHING;
